import { prisma } from "@/lib/prisma"
import { payablePurchaseWhere } from "@/lib/purchase-money"
import { formatCurrency, money } from "@/lib/utils"
import { ADJUST_PREFIX, parseAdjustment, type BooksAdjustment } from "@/lib/books-adjust"

/**
 * Reads behind the books' correction tools. Kept out of the server-action
 * files so they are only ever called by code that has checked who is asking.
 */

/** Every adjusting entry for the shop in view (all shops: every entry). */
export async function listAdjustments(branchId: string | null) {
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: ADJUST_PREFIX } } })
  return rows
    .map((row) => parseAdjustment(row.key, row.value))
    .filter((row): row is BooksAdjustment => Boolean(row))
    .filter((row) => !branchId || row.branchId === branchId)
    .sort((a, b) => (a.businessDate === b.businessDate ? (a.postedAt < b.postedAt ? 1 : -1) : a.businessDate < b.businessDate ? 1 : -1))
}

export type BookError = {
  key: string
  kind: "billCost" | "overpaid" | "saleCost" | "count"
  title: string
  detail: string
  /** Roughly how much the balance sheet moves once this is put right. */
  amount: number
  href: string
  fix: string
}

function median(values: number[]) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * The usual typing errors behind books that do not balance, found by looking
 * at the records rather than waiting for someone to notice:
 *
 *  - a supplier bill line whose unit cost is far from what the same item
 *    costs everywhere else (an extra or a missing zero),
 *  - a bill paid well past what it comes to,
 *  - a sale whose cost is several times what it sold for,
 *  - the biggest stock count differences.
 */
export async function findBookErrors(branchId: string | null): Promise<BookError[]> {
  const shop = branchId ? { branchId } : {}
  const [lines, bills, saleLines, counts] = await Promise.all([
    prisma.purchaseItem.findMany({
      where: { purchase: { ...shop, ...payablePurchaseWhere } },
      select: {
        id: true,
        productId: true,
        quantity: true,
        costPrice: true,
        purchase: { select: { id: true, invoiceNumber: true, supplier: { select: { name: true } } } },
        product: { select: { name: true, storage: true, costPrice: true } },
      },
    }),
    prisma.purchase.findMany({
      where: { ...shop, ...payablePurchaseWhere },
      select: { id: true, invoiceNumber: true, totalAmount: true, paidAmount: true, returnedAmount: true, supplier: { select: { name: true } } },
    }),
    prisma.saleItem.findMany({
      where: { sale: { ...shop, status: "COMPLETED" }, costPrice: { gt: 0 } },
      select: {
        id: true,
        quantity: true,
        costPrice: true,
        totalPrice: true,
        product: { select: { name: true, costPrice: true } },
        sale: { select: { id: true, invoiceNumber: true } },
      },
    }),
    prisma.reconciliationItem.findMany({
      where: { variance: { not: 0 }, reconciliation: { status: "APPROVED", ...shop } },
      select: {
        id: true,
        variance: true,
        product: { select: { name: true, costPrice: true } },
        reconciliation: { select: { id: true, completedAt: true, branch: { select: { name: true } } } },
      },
    }),
  ])

  const found: BookError[] = []

  // What each item usually costs: the price list, and the middle of every
  // OTHER bill line for it (a line is never its own yardstick). A line 4x off
  // the price list, and off the other lines when there are any, is almost
  // always a slipped digit.
  const costsByProduct = new Map<string, Array<{ id: string; cost: number }>>()
  for (const line of lines) {
    const list = costsByProduct.get(line.productId) ?? []
    list.push({ id: line.id, cost: money(line.costPrice) })
    costsByProduct.set(line.productId, list)
  }
  for (const line of lines) {
    const cost = money(line.costPrice)
    const listCost = money(line.product.costPrice)
    const others = (costsByProduct.get(line.productId) ?? []).filter((row) => row.id !== line.id).map((row) => row.cost)
    const usual = median(others)
    const reference = listCost > 0 ? listCost : usual
    if (cost <= 0 || reference <= 0) continue
    const ratio = cost / reference
    const usualRatio = usual > 0 ? cost / usual : ratio
    const off = (ratio >= 4 && usualRatio >= 4) || (ratio <= 0.25 && usualRatio <= 0.25)
    const impact = (cost - reference) * line.quantity
    if (!off || Math.abs(impact) < 50_000) continue
    const name = [line.product.name, line.product.storage].filter(Boolean).join(" ")
    found.push({
      key: `bill-${line.id}`,
      kind: "billCost",
      title: `${line.purchase.invoiceNumber} (${line.purchase.supplier.name}): ${name} at ${formatCurrency(cost)} each`,
      detail: `${line.quantity} × ${formatCurrency(cost)}, but this item costs ${formatCurrency(reference)} on the price list. Probably ${
        ratio >= 4 ? "an extra zero" : "a missing zero"
      }: the bill reads ${formatCurrency(Math.abs(impact))} ${impact > 0 ? "too high" : "too low"}.`,
      amount: impact,
      href: `/purchases/${line.purchase.id}`,
      fix: "Open the bill and use Correct cost on this line. If the wrong total was also paid, check the bank statement for what really left, then use Undo payment and pay the right figure.",
    })
  }

  for (const bill of bills) {
    const due = money(bill.totalAmount) - money(bill.returnedAmount)
    const over = money(bill.paidAmount) - due
    if (over < 100_000) continue
    found.push({
      key: `over-${bill.id}`,
      kind: "overpaid",
      title: `${bill.invoiceNumber} (${bill.supplier.name}) is paid ${formatCurrency(over)} more than it comes to`,
      detail: `Paid ${formatCurrency(money(bill.paidAmount))} on a bill of ${formatCurrency(due)}. The supplier now owes the business ${formatCurrency(over)}, unless the payment was typed wrong.`,
      amount: over,
      href: `/purchases/${bill.id}`,
      fix: "If the supplier really was paid that much, leave it: it shows as Suppliers owe us. If not, check the bank statement, Undo payment, and pay the right figure.",
    })
  }

  for (const line of saleLines) {
    const cost = money(line.costPrice) * line.quantity
    const sold = money(line.totalPrice)
    if (sold <= 0 || cost < sold * 3 || cost - sold < 100_000) continue
    found.push({
      key: `sale-${line.id}`,
      kind: "saleCost",
      title: `${line.sale.invoiceNumber}: ${line.product.name} cost ${formatCurrency(cost)} but sold for ${formatCurrency(sold)}`,
      detail: "The cost kept on this sale is several times the price. Profit reads too low by the difference until the cost is put right on the supplier bill it came from.",
      amount: cost - sold,
      href: `/sales/${line.sale.id}`,
      fix: "Correct the cost on the supplier bill the item came from (Correct cost fixes the sale too).",
    })
  }

  const countRows = counts
    .map((row) => ({ row, value: row.variance * money(row.product.costPrice) }))
    .filter((entry) => Math.abs(entry.value) >= 300_000)
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    .slice(0, 10)
  for (const { row, value } of countRows) {
    found.push({
      key: `count-${row.id}`,
      kind: "count",
      title: `Stock count at ${row.reconciliation.branch.name}: ${row.product.name} ${row.variance > 0 ? "+" : ""}${row.variance}`,
      detail: `${row.variance > 0 ? "Found" : "Missing"} ${Math.abs(row.variance)} worth ${formatCurrency(Math.abs(value))} at cost. Counts move profit, so a miscount shows up in the books.`,
      amount: value,
      href: "/accounts/corrections#counts",
      fix: "If the count was wrong, correct the counted figure on Corrections. The shelf and the books move with it.",
    })
  }

  return found.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))
}

