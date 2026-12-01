/**
 * Checks Reduce stock through the real server action: losses are written off
 * as their own kind of move, a count correction keeps its own word, and two
 * people reducing the same shelf at once cannot push it wrong. Only sign-in
 * is stubbed (scripts/action-harness).
 *
 *   npx tsx --tsconfig scripts/action-harness/tsconfig.json scripts/check-write-off.ts
 */
import { prisma } from "../src/lib/prisma"
import { actAs } from "./action-harness/session"
import { reduceInventoryStock } from "../src/app/actions/catalog"
import { findLedgerGaps } from "../src/lib/stock-ledger"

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
  result && typeof result === "object" && "error" in result && (result as { error?: unknown }).error
    ? String((result as { error: unknown }).error)
    : ""

async function main() {
  console.log("\nReduce stock")
  const shop = await prisma.branch.findUniqueOrThrow({ where: { code: "ALB" } })
  const charger = await prisma.product.findUniqueOrThrow({ where: { sku: "DEMO-ORM-20W" } })
  const shelf = async () =>
    (await prisma.inventory.findUniqueOrThrow({ where: { productId_branchId: { productId: charger.id, branchId: shop.id } } })).quantity
  const start = await shelf()
  if (start < 4) throw new Error("Needs at least 4 chargers at ALB. Load the demo company first.")

  await actAs("ceo@stockvaults.test")
  const damaged = await reduceInventoryStock(form({ productId: charger.id, branchId: shop.id, what: "DAMAGED", reason: "Crushed in transit", reduceBy: 2 }))
  check("two damaged chargers are written off", !errorOf(damaged), errorOf(damaged))
  const loss = await prisma.stockMovement.findFirstOrThrow({ where: { productId: charger.id, branchId: shop.id }, orderBy: { createdAt: "desc" } })
  check("the move reads as a write-off, not a correction", loss.kind === "WRITE_OFF" && loss.quantity === -2 && /Damaged/.test(loss.reference ?? ""))

  const counted = await reduceInventoryStock(form({ productId: charger.id, branchId: shop.id, what: "COUNT", reason: "Counted one less", reduceBy: 1 }))
  check("a count correction goes through", !errorOf(counted), errorOf(counted))
  const fix = await prisma.stockMovement.findFirstOrThrow({ where: { productId: charger.id, branchId: shop.id }, orderBy: { createdAt: "desc" } })
  check("and keeps its own word", fix.kind === "HAND_CORRECTION")

  // Two people take the whole shelf off at the same moment. Before, both read
  // the same figure and both "won": two ledger lines for one shelf's worth.
  const left = await shelf()
  const [a, b] = await Promise.all([
    reduceInventoryStock(form({ productId: charger.id, branchId: shop.id, what: "LOST", reason: "Missing", reduceBy: left })),
    reduceInventoryStock(form({ productId: charger.id, branchId: shop.id, what: "LOST", reason: "Missing", reduceBy: left })),
  ])
  const wins = [a, b].filter((r) => !errorOf(r)).length
  check("two at once take the shelf down once", wins === 1 && (await shelf()) === 0, `${wins} landed, shelf ${await shelf()}`)

  const phone = await prisma.imeiRecord.findFirst({ where: { branchId: shop.id, status: "SOLD" } })
    ?? await prisma.imeiRecord.findFirst({ where: { status: "SOLD" } })
  if (phone) {
    const sold = await reduceInventoryStock(form({ productId: phone.productId, branchId: phone.branchId, what: "DAMAGED", reason: "Test", imeis: phone.imei1 }))
    check("a sold phone cannot be written off", errorOf(sold).length > 0)
  }
  const unit = await prisma.imeiRecord.findFirstOrThrow({ where: { branchId: shop.id, status: "IN_STOCK" } })
  const offPhone = await reduceInventoryStock(form({ productId: unit.productId, branchId: shop.id, what: "LOST", reason: "Stolen from display", imeis: unit.imei1 }))
  check("a phone In shop is written off by its number", !errorOf(offPhone), errorOf(offPhone))
  const gone = await prisma.imeiRecord.findUniqueOrThrow({ where: { id: unit.id } })
  check("it reads Written off", gone.status === "DISPOSED")

  await actAs("cashier@stockvaults.test")
  const notAllowed = await reduceInventoryStock(form({ productId: charger.id, branchId: shop.id, what: "LOST", reason: "x", reduceBy: 1 }))
  check("a cashier cannot reduce stock", errorOf(notAllowed).length > 0)

  const gaps = await findLedgerGaps(prisma)
  check("every shelf still equals the sum of its stock moves", gaps.unexplained.length === 0, JSON.stringify(gaps.unexplained.slice(0, 2)))

  console.log(`\n${pass} passed, ${fail} failed`)
  await prisma.$disconnect()
  process.exit(fail ? 1 : 0)
}

main().catch(async (error) => {
  console.error(error)
  await prisma.$disconnect()
  process.exit(1)
})
