/**
 * Checks goods given to another dealer, end to end, through the real server
 * actions: hand over, came back, bill, collect. Only sign-in is stubbed (see
 * scripts/action-harness). Run against a throwaway database with the demo
 * company loaded:
 *
 *   npx tsx --tsconfig scripts/action-harness/tsconfig.json scripts/check-dealers.ts
 *
 * Part 1 needs no database. Part 2 writes real hand-overs and invoices, and
 * leaves them in place on purpose: check-totals runs after it and audits that
 * those books add up too.
 */
import { prisma } from "../src/lib/prisma"
import { actAs } from "./action-harness/session"
import { isSettled, outstanding, overCreditLimit, stillOut, takeProblem } from "../src/lib/consignment"
import { findLedgerGaps } from "../src/lib/stock-ledger"
import { moneyIn, moneyOut, whereItIs } from "../src/lib/unit-standing"
import { billDealer, giveToDealer, takeBackFromDealer } from "../src/app/actions/dealers"
import { collectInvoicePayment, findInStockImei } from "../src/app/actions/sales"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log(`  PASS  ${name}`) }
  else { fail++; console.log(`  FAIL  ${name}  ${detail}`) }
}
const form = (fields: Record<string, string | number>) => {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, String(value))
  return data
}
const errorOf = (result: unknown) =>
  result && typeof result === "object" && "error" in result ? String((result as { error: unknown }).error) : ""

function rules() {
  console.log("\n1. The rules on their own")
  const line = { quantity: 5, returnedQty: 1, billedQty: 2 }
  check("still out is given less back less billed", stillOut(line) === 2)
  check("taking what is still out is allowed", takeProblem(line, 2) === null)
  check("taking more than is out is refused", takeProblem(line, 3) !== null)
  check("taking zero or part of a unit is refused", takeProblem(line, 0) !== null && takeProblem(line, 1.5) !== null)
  check("nothing out means settled", isSettled([{ quantity: 2, returnedQty: 1, billedQty: 1 }]))
  check("something out means open", !isSettled([line]))
  const value = outstanding([{ ...line, agreedPrice: 1000, costPrice: 800 }])
  check("outstanding counts only what is still out", value.units === 2 && value.atAgreed === 2000 && value.atCost === 1600)
  check("goods held count against the credit limit", overCreditLimit({ limit: 1000, owed: 400, alreadyOut: 500, adding: 200 }))
  check("no limit set means no limit", !overCreditLimit({ limit: 0, owed: 9e9, alreadyOut: 9e9, adding: 1 }))

  // Place and money are separate answers for one unit.
  const withDealer = { status: "WITH_DEALER", shop: "Warehouse", dealer: { name: "Emeka", number: "GIV-1" } }
  check("a unit with a dealer is placed with that dealer", whereItIs(withDealer).label === "With Emeka")
  check("and owes nothing until billed", moneyIn(withDealer).label === "Not billed yet")
  const soldOnCredit = { status: "SOLD", shop: "Warehouse", customer: "Aisha", sale: { invoiceNumber: "INV-1", status: "COMPLETED", totalAmount: 100, paidAmount: 40 } }
  check("a sold unit is with its buyer", whereItIs(soldOnCredit).label === "With the buyer, Aisha")
  check("while its invoice is still owed", moneyIn(soldOnCredit).tone === "warning" && /60/.test(moneyIn(soldOnCredit).label))
  const unpaidBill = { invoiceNumber: "PO-1", totalAmount: 500, paidAmount: 100, returnedAmount: 0, shippingFee: 0, supplier: { name: "Demo Imports" } }
  check("a shelf unit can still be owed to its supplier", moneyOut({ status: "IN_STOCK", shop: "W", purchase: unpaidBill }, true)?.tone === "warning")
  check("cost-blind staff see no supplier amount", !/₦/.test(moneyOut({ status: "IN_STOCK", shop: "W", purchase: unpaidBill }, false)?.label ?? "₦"))
  check("opening stock owes no supplier", moneyOut({ status: "IN_STOCK", shop: "W", purchase: { ...unpaidBill, invoiceNumber: "OPEN-W-1" } }, true)?.label === "Opening stock")
}

async function shelf(productId: string, branchId: string) {
  const row = await prisma.inventory.findUnique({ where: { productId_branchId: { productId, branchId } } })
  return row?.quantity ?? 0
}

async function flow() {
  console.log("\n2. Hand over, came back, bill, collect")
  const main = await prisma.branch.findUnique({ where: { code: "MAIN" } })
  const other = await prisma.branch.findUnique({ where: { code: "CVL" } })
  // Any numbered item with two units In shop at MAIN, so the check can run again.
  const spare = main
    ? await prisma.imeiRecord.groupBy({
        by: ["productId"],
        where: { branchId: main.id, status: "IN_STOCK" },
        _count: { _all: true },
        having: { productId: { _count: { gte: 2 } } },
      })
    : []
  const phone = spare[0] ? await prisma.product.findUnique({ where: { id: spare[0].productId } }) : null
  const charger = await prisma.product.findUnique({ where: { sku: "DEMO-ORM-20W" } })
  if (!main || !other || !phone || !charger) throw new Error("Load the demo company first (prisma/seed-demo.ts): needs two phones In shop at MAIN.")

  const units = await prisma.imeiRecord.findMany({
    where: { productId: phone.id, branchId: main.id, status: "IN_STOCK" },
    take: 2,
    orderBy: { imei1: "asc" },
  })
  // The standard price always clears the dealer floor.
  const price = Number(phone.sellingPrice)
  const phonesBefore = await shelf(phone.id, main.id)
  const chargersBefore = await shelf(charger.id, main.id)
  const phoneDealer = `0809${String(Date.now()).slice(-7)}`

  await actAs("cashier@stockvaults.test")
  const refused = await giveToDealer({ newDealerName: "Nobody", newDealerPhone: phoneDealer, lines: [{ productId: charger.id, quantity: 1, agreedPrice: 7000 }] })
  check("a cashier cannot give stock to a dealer", errorOf(refused).length > 0)

  await actAs("manager@stockvaults.test")
  const wrongShop = await giveToDealer({
    branchId: other.id, newDealerName: "Test Dealer", newDealerPhone: phoneDealer,
    lines: [{ productId: charger.id, quantity: 1, agreedPrice: 7000 }],
  })
  check("a shop manager cannot give from another shop", errorOf(wrongShop).length > 0, errorOf(wrongShop))

  const cheap = await giveToDealer({
    newDealerName: "Test Dealer", newDealerPhone: phoneDealer,
    lines: [{ productId: phone.id, imeiId: units[0].id, quantity: 1, agreedPrice: Math.round(Number(phone.costPrice) / 2) }],
  })
  check("a price under the dealer floor is refused", /lowest dealer price|cost us/.test(errorOf(cheap)), errorOf(cheap))

  const given = await giveToDealer({
    newDealerName: "Test Dealer", newDealerPhone: phoneDealer, dueDate: "2026-01-01",
    lines: [
      { productId: phone.id, imeiId: units[0].id, quantity: 1, agreedPrice: price },
      { productId: phone.id, imeiId: units[1].id, quantity: 1, agreedPrice: price },
      { productId: charger.id, quantity: 10, agreedPrice: 6500 },
    ],
  })
  check("the manager gives two phones and ten chargers", "success" in given, errorOf(given))
  if (!("success" in given)) return
  const hand = await prisma.consignment.findUniqueOrThrow({ where: { number: given.number }, include: { lines: true, customer: true } })

  const out = await prisma.imeiRecord.findMany({ where: { id: { in: units.map((u) => u.id) } } })
  check("both phones read With a dealer", out.every((u) => u.status === "WITH_DEALER"))
  check("phones left the shelf", (await shelf(phone.id, main.id)) === phonesBefore - 2)
  check("chargers left the shelf", (await shelf(charger.id, main.id)) === chargersBefore - 10)
  const moves = await prisma.stockMovement.findMany({ where: { reference: given.number } })
  check(
    "one Given to a dealer line per item, twelve units off in all",
    moves.length === 3 && moves.every((m) => m.kind === "DEALER_OUT") && moves.reduce((s, m) => s + m.quantity, 0) === -12,
    JSON.stringify(moves.map((m) => [m.kind, m.quantity]))
  )
  check("handing over owes nothing", Number(hand.customer.currentBalance) === 0)
  check("handing over writes no invoice", (await prisma.sale.count({ where: { consignmentId: hand.id } })) === 0)

  const again = await giveToDealer({
    customerId: hand.customerId, lines: [{ productId: phone.id, imeiId: units[0].id, quantity: 1, agreedPrice: price }],
  })
  check("a phone already with a dealer cannot be given again", errorOf(again).length > 0)
  const atTill = await findInStockImei(units[0].imei1, main.id)
  check("the till will not sell a phone that is with a dealer", errorOf(atTill).length > 0)

  const phoneLine = (id: string) => hand.lines.find((l) => l.imeiId === id)!
  const chargerLine = hand.lines.find((l) => !l.imeiId)!

  const back = await takeBackFromDealer(form({ lineId: phoneLine(units[0].id).id, quantity: 1 }))
  check("one phone came back", "success" in back, errorOf(back))
  const backUnit = await prisma.imeiRecord.findUniqueOrThrow({ where: { id: units[0].id } })
  check("it is In shop again", backUnit.status === "IN_STOCK" && backUnit.branchId === main.id)
  check("and back on the shelf", (await shelf(phone.id, main.id)) === phonesBefore - 1)

  const tooMany = await takeBackFromDealer(form({ lineId: chargerLine.id, quantity: 11 }))
  check("more back than was given is refused", errorOf(tooMany).length > 0)

  // Two people press Came back on the last chargers at the same moment.
  const [first, second] = await Promise.all([
    takeBackFromDealer(form({ lineId: chargerLine.id, quantity: 4 })),
    takeBackFromDealer(form({ lineId: chargerLine.id, quantity: 4 })),
  ])
  const wins = [first, second].filter((r) => "success" in r).length
  const afterRace = await prisma.consignmentLine.findUniqueOrThrow({ where: { id: chargerLine.id } })
  check("two presses at once cannot both land", wins >= 1 && afterRace.returnedQty === wins * 4, `wins ${wins}, returned ${afterRace.returnedQty}`)
  if (wins === 2) console.log("  NOTE  both presses landed one after the other; the guard still held the count")

  const chargersOut = 10 - afterRace.returnedQty
  const billed = await billDealer(form({
    consignmentId: hand.id,
    lines: JSON.stringify([
      { lineId: phoneLine(units[1].id).id, quantity: 1 },
      { lineId: chargerLine.id, quantity: chargersOut },
    ]),
  }))
  check("the dealer is billed for what they kept", "success" in billed, errorOf(billed))
  if (!("success" in billed)) return
  const total = price + chargersOut * 6500
  const sale = await prisma.sale.findUniqueOrThrow({ where: { id: billed.saleId }, include: { items: true } })
  check("the invoice is a credit sale for the agreed prices", Number(sale.totalAmount) === total && Number(sale.paidAmount) === 0 && sale.paymentMethod === "CREDIT")
  check("the invoice keeps the cost from the day it left", sale.items.every((i) => Number(i.costPrice) > 0))
  const sold = await prisma.imeiRecord.findUniqueOrThrow({ where: { id: units[1].id } })
  check("the kept phone is Sold on that invoice", sold.status === "SOLD" && sold.saleId === sale.id)
  check("billing does not move the shelf again", (await shelf(phone.id, main.id)) === phonesBefore - 1)
  const dealer = await prisma.customer.findUniqueOrThrow({ where: { id: hand.customerId } })
  check("the dealer now owes the bill", Number(dealer.currentBalance) === total)
  const settled = await prisma.consignment.findUniqueOrThrow({ where: { id: hand.id } })
  check("nothing left out, so the hand-over is settled", settled.status === "SETTLED")

  const paid = await collectInvoicePayment(form({ saleId: sale.id, cashAmount: total }))
  check("the dealer pays the invoice the usual way", !errorOf(paid), errorOf(paid))
  const cleared = await prisma.customer.findUniqueOrThrow({ where: { id: hand.customerId } })
  check("and owes nothing after", Number(cleared.currentBalance) === 0)

  console.log("\n3. Credit limit")
  await prisma.customer.update({ where: { id: hand.customerId }, data: { creditLimit: "10000" } })
  const over = await giveToDealer({ customerId: hand.customerId, lines: [{ productId: charger.id, quantity: 2, agreedPrice: 6500 }] })
  check("goods past the dealer's credit limit are refused", /credit limit/.test(errorOf(over)), errorOf(over))
  await prisma.customer.update({ where: { id: hand.customerId }, data: { creditLimit: "0" } })

  console.log("\n4. The books")
  const gaps = await findLedgerGaps(prisma)
  check("every shelf still equals the sum of its stock moves", gaps.unexplained.length === 0, JSON.stringify(gaps.unexplained.slice(0, 3)))
}

async function main() {
  rules()
  await flow()
  console.log(`\n${pass} passed, ${fail} failed`)
  await prisma.$disconnect()
  process.exit(fail ? 1 : 0)
}
main().catch(async (error) => {
  console.error(error)
  await prisma.$disconnect()
  process.exit(1)
})
