/**
 * Checks that pieces on a shop-to-shop transfer still waiting for an answer
 * stay promised: the sending shop cannot sell them, give them to a dealer, or
 * put them on a second transfer. Through the real server actions; only sign-in
 * is stubbed (scripts/action-harness).
 *
 *   npx tsx --tsconfig scripts/action-harness/tsconfig.json scripts/check-transfer-reserve.ts
 *
 * The transfer it opens is rejected at the end, so nothing is left waiting.
 */
import { prisma } from "../src/lib/prisma"
import { actAs } from "./action-harness/session"
import { createTransfer, rejectTransfer } from "../src/app/actions/ops"
import { checkoutSale } from "../src/app/actions/sales"
import { giveToDealer } from "../src/app/actions/dealers"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log(`  PASS  ${name}`) }
  else { fail++; console.log(`  FAIL  ${name}  ${detail}`) }
}
const errorOf = (result: unknown) =>
  result && typeof result === "object" && "error" in result && (result as { error?: unknown }).error
    ? String((result as { error: unknown }).error)
    : ""

async function main() {
  console.log("\nPieces on a waiting transfer stay promised")
  const main = await prisma.branch.findUniqueOrThrow({ where: { code: "MAIN" } })
  const to = await prisma.branch.findUniqueOrThrow({ where: { code: "CVL" } })
  const cable = await prisma.product.findUniqueOrThrow({ where: { sku: "DEMO-USBC-1M" } })
  const shelf = (await prisma.inventory.findUniqueOrThrow({
    where: { productId_branchId: { productId: cable.id, branchId: main.id } },
  })).quantity
  if (shelf < 4) throw new Error("Needs at least 4 cables at MAIN. Load the demo company first.")
  const sending = shelf - 2
  const price = Number(cable.sellingPrice)

  await actAs("manager@stockvaults.test")
  const transfer = (quantity: number) => {
    const data = new FormData()
    data.set("fromBranchId", main.id)
    data.set("toBranchId", to.id)
    data.set("accessoryLines", JSON.stringify([{ productId: cable.id, quantity }]))
    return createTransfer(data)
  }
  const sent = await transfer(sending)
  check(`${sending} of ${shelf} cables go on a transfer`, !errorOf(sent), errorOf(sent))
  const pending = await prisma.stockTransfer.findFirstOrThrow({
    where: { fromBranchId: main.id, status: "PENDING", items: { some: { productId: cable.id } } },
    orderBy: { createdAt: "desc" },
  })

  const second = await transfer(3)
  check("a second transfer cannot promise the same cables", /already on a transfer/.test(errorOf(second)), errorOf(second))

  await actAs("cashier@stockvaults.test")
  const sell = (quantity: number) =>
    checkoutSale({
      branchId: main.id,
      paymentMethod: "CASH",
      paidAmount: price * quantity,
      items: [{ productId: cable.id, quantity, unitPrice: price }],
    })
  const tooMany = await sell(3)
  check("the till will not sell cables promised to the transfer", /waiting for an answer/.test(errorOf(tooMany)), errorOf(tooMany))
  const free = await sell(1)
  check("the till still sells the free ones", !errorOf(free), errorOf(free))

  await actAs("manager@stockvaults.test")
  const dealer = await giveToDealer({
    newDealerName: "Reserve Test Dealer",
    newDealerPhone: `0806${String(Date.now()).slice(-7)}`,
    lines: [{ productId: cable.id, quantity: 2, agreedPrice: price }],
  })
  check("nor can they go to a dealer", /waiting for an answer/.test(errorOf(dealer)), errorOf(dealer))

  const data = new FormData()
  data.set("id", pending.id)
  data.set("reason", "Check finished")
  await actAs("ceo@stockvaults.test")
  const rejected = await rejectTransfer(data)
  check("the waiting transfer is turned down to tidy up", !errorOf(rejected), errorOf(rejected))
  const again = await sell(2)
  check("once it is turned down, the cables are free to sell", !errorOf(again), errorOf(again))

  console.log(`\n${pass} passed, ${fail} failed`)
  await prisma.$disconnect()
  process.exit(fail ? 1 : 0)
}

main().catch(async (error) => {
  console.error(error)
  await prisma.$disconnect()
  process.exit(1)
})
