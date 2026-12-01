/**
 * Checks "Buyer collects later" through the real server actions: the sale
 * takes the goods off the shelf and the money as usual, and the hand-over is
 * its own step that happens once. Only sign-in is stubbed (scripts/action-harness).
 *
 *   npx tsx --tsconfig scripts/action-harness/tsconfig.json scripts/check-pickup.ts
 *
 * Writes real sales on purpose; check-totals runs after it and audits them.
 */
import { prisma } from "../src/lib/prisma"
import { actAs } from "./action-harness/session"
import { checkoutSale, getAwaitingPickup, handOverSale } from "../src/app/actions/sales"
import { whereItIs } from "../src/lib/unit-standing"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log(`  PASS  ${name}`) }
  else { fail++; console.log(`  FAIL  ${name}  ${detail}`) }
}
const form = (fields: Record<string, string>) => {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}
const errorOf = (result: unknown) =>
  result && typeof result === "object" && "error" in result && (result as { error?: unknown }).error
    ? String((result as { error: unknown }).error)
    : ""

async function main() {
  console.log("\nBuyer collects later")
  const main = await prisma.branch.findUniqueOrThrow({ where: { code: "MAIN" } })
  const unit = await prisma.imeiRecord.findFirst({
    where: { branchId: main.id, status: "IN_STOCK" },
    include: { product: true },
    orderBy: { imei1: "desc" },
  })
  if (!unit) throw new Error("Needs a phone In shop at MAIN. Load the demo company first.")
  const price = Number(unit.product.sellingPrice)
  const buyer = await prisma.customer.create({
    data: { name: "Pickup Buyer (test)", phone: `0807${String(Date.now()).slice(-7)}`, branchId: main.id },
  })
  const shelfBefore = (await prisma.inventory.findUniqueOrThrow({
    where: { productId_branchId: { productId: unit.productId, branchId: main.id } },
  })).quantity
  const sale = (customerId?: string) =>
    checkoutSale({
      customerId,
      branchId: main.id,
      paymentMethod: "CASH",
      paidAmount: price,
      collectLater: true,
      items: [{ productId: unit.productId, imeiId: unit.id, quantity: 1, unitPrice: price }],
    })

  await actAs("cashier@stockvaults.test")
  const nameless = await sale()
  check("collect later needs the buyer's name", /buyer's name/.test(errorOf(nameless)), errorOf(nameless))

  const sold = await sale(buyer.id)
  check("the sale goes through, paid in full", !errorOf(sold), errorOf(sold))
  const row = await prisma.sale.findFirstOrThrow({ where: { customerId: buyer.id }, include: { imeis: true } })
  check("it is marked to collect later, not handed over", row.collectLater && row.handedOverAt === null)
  check("money is taken as on any sale", Number(row.paidAmount) === price)
  const shelfAfter = (await prisma.inventory.findUniqueOrThrow({
    where: { productId_branchId: { productId: unit.productId, branchId: main.id } },
  })).quantity
  check("the phone is off the shelf: it is the buyer's now", shelfAfter === shelfBefore - 1)
  const soldUnit = await prisma.imeiRecord.findUniqueOrThrow({ where: { id: unit.id } })
  check("and no one can sell it again", soldUnit.status === "SOLD")
  const place = whereItIs({ status: "SOLD", shop: main.name, customer: buyer.name, sale: row })
  check("its page says it is waiting in our shop for the buyer", /waiting for Pickup Buyer/.test(place.label), place.label)

  const waiting = await getAwaitingPickup()
  check("it shows on Waiting for pickup", waiting.some((w) => w.id === row.id))

  const [first, second] = await Promise.all([
    handOverSale(form({ saleId: row.id, collectedBy: "Rider Musa" })),
    handOverSale(form({ saleId: row.id })),
  ])
  const wins = [first, second].filter((r) => !errorOf(r)).length
  check("two presses at once hand it over once", wins === 1, `${wins} landed`)
  const done = await prisma.sale.findUniqueOrThrow({ where: { id: row.id } })
  check("the hand-over is stamped with who took it", done.handedOverAt !== null && Boolean(done.handedOverTo))
  check("and it leaves Waiting for pickup", !(await getAwaitingPickup()).some((w) => w.id === row.id))
  const after = whereItIs({ status: "SOLD", shop: main.name, customer: buyer.name, sale: done })
  check("now it is with the buyer", /With the buyer/.test(after.label), after.label)

  const ordinary = await prisma.sale.findFirstOrThrow({ where: { collectLater: false, status: "COMPLETED" } })
  await actAs("ceo@stockvaults.test")
  const notPickup = await handOverSale(form({ saleId: ordinary.id }))
  check("a sale handed over at the till cannot be handed over again", errorOf(notPickup).length > 0)

  console.log(`\n${pass} passed, ${fail} failed`)
  await prisma.$disconnect()
  process.exit(fail ? 1 : 0)
}

main().catch(async (error) => {
  console.error(error)
  await prisma.$disconnect()
  process.exit(1)
})
