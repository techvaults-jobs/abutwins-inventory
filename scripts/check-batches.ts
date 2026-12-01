/**
 * Checks batch and expiry tracking: earliest expiry is sold first, a sale never
 * takes an expired pack, other moves can, stock with no batch is kept apart,
 * and an item that does not track expiry is untouched. Run against a local
 * database only:
 *
 *   npx tsx scripts/check-batches.ts
 *
 * It makes its own shop and item and deletes them before it exits.
 */
import { PrismaClient } from "@prisma/client"
import { ConflictError, drawStock, returnStock, setStock } from "../src/lib/concurrency"
import { batchShelf, cleanDay, readBatchSplits } from "../src/lib/batches"

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.log("Skipped: check-batches only runs against a database on this computer.")
  process.exit(0)
}

const prisma = new PrismaClient()
let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log(`  PASS  ${name}`) }
  else { fail++; console.log(`  FAIL  ${name}  ${detail}`) }
}

const tag = `CHKB${Date.now().toString(36).toUpperCase()}`

async function main() {
  const branch = await prisma.branch.create({ data: { name: `${tag} shop`, code: tag, address: "Check" } })
  const brand = await prisma.brand.create({ data: { name: `${tag} brand` } })
  const category = await prisma.category.create({ data: { name: `${tag} category` } })
  const make = (tracksExpiry: boolean, suffix: string) =>
    prisma.product.create({
      data: {
        sku: `${tag}-${suffix}`,
        name: `${tag} ${suffix}`,
        brandId: brand.id,
        categoryId: category.id,
        condition: "STANDARD",
        costPrice: "1",
        minimumPrice: "1",
        sellingPrice: "2",
        tracking: "NONE",
        tracksExpiry,
      },
    })
  const syrup = await make(true, "SYRUP")
  const cable = await make(false, "CABLE")
  const at = { productId: syrup.id, branchId: branch.id }
  const shelf = () => prisma.$transaction((tx) => batchShelf(tx, syrup.id, branch.id))
  const qtyOf = async (batchNo: string) =>
    (await prisma.stockBatch.findUnique({ where: { productId_branchId_batchNo: { ...at, batchNo } } }))?.quantity
  const refused = async (run: () => Promise<unknown>) => {
    try { await run(); return null } catch (error) { return error instanceof ConflictError ? error.message : String(error) }
  }

  try {
    console.log("\n1. Typed batches are checked")
    check("a real day is kept", cleanDay("2027-03-31") === "2027-03-31")
    check("30 February is refused", cleanDay("2027-02-30") === null)
    check("a day in the wrong shape is refused", cleanDay("31/03/2027") === null)
    const short = readBatchSplits([{ batchNo: "A1", expiresOn: "2027-01-01", quantity: 2 }], 5, "Syrup")
    check("batches that do not add up to the count are refused", "error" in short)
    const twice = readBatchSplits(
      [{ batchNo: "a1", expiresOn: "2027-01-01", quantity: 2 }, { batchNo: "A1", expiresOn: "2027-01-01", quantity: 3 }],
      5,
      "Syrup"
    )
    check("the same batch twice is refused", "error" in twice)
    const good = readBatchSplits([{ batchNo: " b7 ", expiresOn: "2027-01-01", quantity: 5 }], 5, "Syrup")
    check("batch numbers are trimmed and upper-cased", "batches" in good && good.batches[0].batchNo === "B7")

    console.log("\n2. Receiving puts packs into their batches")
    await prisma.$transaction((tx) =>
      returnStock(tx, {
        ...at,
        quantity: 8,
        move: {
          kind: "RECEIVED",
          reference: `${tag}-LOT1`,
          batches: [
            { batchNo: "LATE", expiresOn: "2099-06-30", quantity: 5 },
            { batchNo: "SOON", expiresOn: "2098-01-31", quantity: 3 },
          ],
        },
      })
    )
    let now = await shelf()
    check("shelf is 8", now.quantity === 8, `${now.quantity}`)
    check("two batches, soonest first", now.batches.map((b) => b.batchNo).join() === "SOON,LATE")
    check("nothing without a batch", now.unbatched === 0, `${now.unbatched}`)

    const clash = await refused(() =>
      prisma.$transaction((tx) =>
        returnStock(tx, {
          ...at,
          quantity: 1,
          move: { kind: "RECEIVED", reference: `${tag}-LOT2`, batches: [{ batchNo: "SOON", expiresOn: "2098-02-28", quantity: 1 }] },
        })
      )
    )
    check("a known batch with a different expiry is refused", Boolean(clash && clash.includes("SOON")), clash ?? "")
    check("and the shelf is untouched", (await shelf()).quantity === 8)

    console.log("\n3. A sale takes the soonest expiry first")
    await prisma.$transaction((tx) =>
      drawStock(tx, { ...at, quantity: 4, label: syrup.name, move: { kind: "SALE", reference: `${tag}-INV1` } })
    )
    check("SOON emptied first", (await qtyOf("SOON")) === 0)
    check("then one from LATE", (await qtyOf("LATE")) === 4)
    const recall = await prisma.stockBatchMove.findMany({ where: { reference: `${tag}-INV1` }, include: { batch: true } })
    check(
      "the invoice is on both batches, for a recall",
      recall.map((m) => `${m.batch.batchNo}:${m.quantity}`).sort().join() === "LATE:-1,SOON:-3",
      recall.map((m) => `${m.batch.batchNo}:${m.quantity}`).join()
    )

    console.log("\n4. A sale never takes an expired pack")
    await prisma.$transaction((tx) =>
      returnStock(tx, {
        ...at,
        quantity: 2,
        move: { kind: "RECEIVED", reference: `${tag}-LOT3`, batches: [{ batchNo: "OLD", expiresOn: "2020-01-31", quantity: 2 }] },
      })
    )
    const tooMany = await refused(() =>
      prisma.$transaction((tx) =>
        drawStock(tx, { ...at, quantity: 5, label: syrup.name, move: { kind: "SALE", reference: `${tag}-INV2` } })
      )
    )
    check("selling 5 when only 4 are in date is refused", Boolean(tooMany && tooMany.includes("OLD")), tooMany ?? "")
    now = await shelf()
    check("and nothing moved", now.quantity === 6 && (await qtyOf("LATE")) === 4 && (await qtyOf("OLD")) === 2)
    await prisma.$transaction((tx) =>
      drawStock(tx, { ...at, quantity: 4, label: syrup.name, move: { kind: "SALE", reference: `${tag}-INV3` } })
    )
    check("selling the 4 in date skips the expired batch", (await qtyOf("LATE")) === 0 && (await qtyOf("OLD")) === 2)

    console.log("\n5. Sending back takes the oldest, expired included")
    await prisma.$transaction((tx) =>
      drawStock(tx, { ...at, quantity: 2, label: syrup.name, move: { kind: "RETURN_TO_SUPPLIER", reference: `${tag}-SB1` } })
    )
    check("the expired batch went back", (await qtyOf("OLD")) === 0)

    console.log("\n6. Stock with no batch is kept apart, not guessed")
    await prisma.$transaction((tx) => returnStock(tx, { ...at, quantity: 3, move: { kind: "RETURN_IN", reference: `${tag}-RET1` } }))
    now = await shelf()
    check("a return with no batch shows as 3 with no batch", now.quantity === 3 && now.unbatched === 3, `${now.quantity}/${now.unbatched}`)
    await prisma.$transaction((tx) =>
      drawStock(tx, { ...at, quantity: 2, label: syrup.name, move: { kind: "SALE", reference: `${tag}-INV4` } })
    )
    check("a sale can still take stock with no batch", (await shelf()).unbatched === 1)

    console.log("\n7. A count lowers the oldest batch first")
    await prisma.$transaction((tx) =>
      returnStock(tx, {
        ...at,
        quantity: 4,
        move: { kind: "RECEIVED", reference: `${tag}-LOT4`, batches: [{ batchNo: "NEXT", expiresOn: "2097-05-31", quantity: 4 }] },
      })
    )
    await prisma.$transaction((tx) => setStock(tx, { ...at, quantity: 2, move: { kind: "COUNT_ADJUST", reference: `${tag}-CNT1` } }))
    now = await shelf()
    check("shelf counted down to 2", now.quantity === 2)
    // 1 with no batch + 4 of NEXT, counted to 2: the 3 gone come off NEXT.
    check("the 3 counted out came off batch NEXT", (await qtyOf("NEXT")) === 1, `${await qtyOf("NEXT")}`)
    check("the pack with no batch is still there", now.unbatched === 1, `${now.unbatched}`)

    console.log("\n8. Two tills cannot both sell the last packs of a batch")
    await prisma.$transaction((tx) => setStock(tx, { ...at, quantity: 0, move: { kind: "COUNT_ADJUST", reference: `${tag}-CNT2` } }))
    await prisma.$transaction((tx) =>
      returnStock(tx, {
        ...at,
        quantity: 2,
        move: { kind: "RECEIVED", reference: `${tag}-LOT5`, batches: [{ batchNo: "LAST", expiresOn: "2096-01-31", quantity: 2 }] },
      })
    )
    const sell = (ref: string) =>
      refused(() => prisma.$transaction((tx) => drawStock(tx, { ...at, quantity: 2, label: syrup.name, move: { kind: "SALE", reference: ref } })))
    const results = await Promise.all([sell(`${tag}-RACE1`), sell(`${tag}-RACE2`)])
    check("exactly one of two sales of the same 2 packs wins", results.filter((r) => r === null).length === 1, JSON.stringify(results))
    now = await shelf()
    check("shelf and batch both 0 after the race", now.quantity === 0 && (await qtyOf("LAST")) === 0)

    console.log("\n9. A transfer keeps its batches")
    await prisma.$transaction((tx) =>
      returnStock(tx, {
        ...at,
        quantity: 5,
        move: {
          kind: "RECEIVED",
          reference: `${tag}-LOT7`,
          batches: [
            { batchNo: "T-EARLY", expiresOn: "2095-01-31", quantity: 3 },
            { batchNo: "T-LATE", expiresOn: "2095-12-31", quantity: 2 },
          ],
        },
      })
    )
    const other = await prisma.branch.create({ data: { name: `${tag} second shop`, code: `${tag}2`, address: "Check" } })
    const there = { productId: syrup.id, branchId: other.id }
    const qtyThere = async (batchNo: string) =>
      (await prisma.stockBatch.findUnique({ where: { productId_branchId_batchNo: { ...there, batchNo } } }))?.quantity
    // Sent 4, as receiveTransfer posts it: out of the sender, into the receiver, same paper.
    await prisma.$transaction(async (tx) => {
      await drawStock(tx, { ...at, quantity: 4, label: syrup.name, move: { kind: "TRANSFER_OUT", reference: `${tag}-TRF1` } })
      await returnStock(tx, { ...there, quantity: 3, move: { kind: "TRANSFER_IN", reference: `${tag}-TRF1` } })
      // One not received goes back to the sender on the same paper.
      await returnStock(tx, { ...at, quantity: 1, move: { kind: "TRANSFER_IN", reference: `${tag}-TRF1` } })
    })
    check("the receiver got the 3 soonest-expiry packs in their batches", (await qtyThere("T-EARLY")) === 3 && (await qtyThere("T-LATE")) === undefined, `${await qtyThere("T-EARLY")}/${await qtyThere("T-LATE")}`)
    check("the one not received went back into its batch at the sender", (await qtyOf("T-LATE")) === 2 - 1 + 1 && (await qtyOf("T-EARLY")) === 0, `${await qtyOf("T-EARLY")}/${await qtyOf("T-LATE")}`)
    const thereShelf = await prisma.$transaction((tx) => batchShelf(tx, syrup.id, other.id))
    check("nothing arrived with no batch", thereShelf.unbatched === 0, `${thereShelf.unbatched}`)

    console.log("\n10. A customer return goes back into the batch it was sold from")
    const seller = await prisma.user.create({ data: { email: `${tag.toLowerCase()}@check.test`, password: "x", name: "Check", role: "CASHIER", branchId: branch.id } })
    const buyer = await prisma.customer.create({ data: { name: "Check buyer", phone: `0${Date.now()}`.slice(0, 11), branchId: branch.id } })
    const sale = await prisma.sale.create({
      data: { invoiceNumber: `${tag}-INV9`, branchId: branch.id, userId: seller.id, subtotal: "4", totalAmount: "4", paymentMethod: "CASH" },
    })
    await prisma.$transaction((tx) =>
      drawStock(tx, { ...at, quantity: 2, label: syrup.name, move: { kind: "SALE", reference: sale.invoiceNumber } })
    )
    const soldFrom = await prisma.stockBatchMove.findMany({ where: { reference: sale.invoiceNumber }, include: { batch: true } })
    const claim = (n: number) =>
      prisma.stockReturn.create({
        data: { returnNumber: `${tag}-RET${n}`, saleId: sale.id, customerId: buyer.id, branchId: branch.id, userId: seller.id, reason: "FAULTY", outcome: "REPAIR" },
      })
    await claim(1)
    await prisma.$transaction((tx) => returnStock(tx, { ...at, quantity: 1, move: { kind: "RETURN_IN", reference: `${tag}-RET1` } }))
    const back1 = await prisma.stockBatchMove.findMany({ where: { reference: `${tag}-RET1` }, include: { batch: true } })
    check(
      "the returned pack went into the batch the sale took it from",
      back1.length === 1 && back1[0].quantity === 1 && soldFrom.some((m) => m.batch.batchNo === back1[0].batch.batchNo),
      back1.map((m) => `${m.batch.batchNo}:${m.quantity}`).join()
    )
    await claim(2)
    await prisma.$transaction((tx) => returnStock(tx, { ...at, quantity: 2, move: { kind: "RETURN_IN", reference: `${tag}-RET2` } }))
    const back2 = await prisma.stockBatchMove.findMany({ where: { reference: `${tag}-RET2` } })
    check(
      "a second return on the same sale only puts back what is still out (1 of 2)",
      back2.reduce((sum, m) => sum + m.quantity, 0) === 1,
      back2.map((m) => m.quantity).join()
    )
    check("the extra pack is shown as having no batch, not guessed", (await shelf()).unbatched === 1, `${(await shelf()).unbatched}`)
    await prisma.stockReturn.deleteMany({ where: { saleId: sale.id } })
    await prisma.sale.delete({ where: { id: sale.id } })
    await prisma.customer.delete({ where: { id: buyer.id } })
    await prisma.user.delete({ where: { id: seller.id } })
    await prisma.stockMovement.deleteMany({ where: { branchId: other.id } })
    await prisma.inventory.deleteMany({ where: { branchId: other.id } })
    await prisma.stockBatch.deleteMany({ where: { branchId: other.id } })
    await prisma.branch.delete({ where: { id: other.id } })

    console.log("\n11. An item that does not track expiry is untouched")
    await prisma.$transaction((tx) =>
      returnStock(tx, {
        productId: cable.id,
        branchId: branch.id,
        quantity: 3,
        move: { kind: "RECEIVED", reference: `${tag}-LOT6`, batches: [{ batchNo: "X", expiresOn: "2030-01-01", quantity: 3 }] },
      })
    )
    check("no batch rows for it", (await prisma.stockBatch.count({ where: { productId: cable.id } })) === 0)
  } finally {
    await prisma.stockMovement.deleteMany({ where: { branchId: branch.id } })
    await prisma.inventory.deleteMany({ where: { branchId: branch.id } })
    await prisma.product.deleteMany({ where: { id: { in: [syrup.id, cable.id] } } })
    await prisma.category.delete({ where: { id: category.id } })
    await prisma.brand.delete({ where: { id: brand.id } })
    await prisma.branch.delete({ where: { id: branch.id } })
    await prisma.$disconnect()
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main().catch(async (error) => {
  console.error(error)
  await prisma.$disconnect()
  process.exit(1)
})
