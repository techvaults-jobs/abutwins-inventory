import { prisma } from "@/lib/prisma"
import { formatCurrency, money } from "@/lib/utils"

/** Account lines that mean money really changed hands. These keep a customer on the system. */
const MONEY_LINES = new Set(["PAYMENT", "REFUND", "CREDIT_NOTE"])

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`

const listed = (numbers: string[]) =>
  numbers.length > 3 ? `${numbers.slice(0, 3).join(", ")} and ${numbers.length - 3} more` : numbers.join(", ")

export type RemovalCheck = { blockers: string[] }

/**
 * Whether a customer added by mistake can be removed, and if not, why.
 *
 * A customer whose only account lines are a sale and the move that put it on
 * the right buyer (lines that add up to nothing) is still one added by
 * mistake. Those used to count as history, so the CEO could not remove a
 * customer created for a sale that was then moved (client, 21 Dec 2026).
 * Money received or paid out, and anything still on the customer, keeps them.
 */
export async function customerRemoval(id: string) {
  const customer = await prisma.customer.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      address: true,
      branchId: true,
      currentBalance: true,
      sales: { select: { invoiceNumber: true } },
      ledgerEntries: {
        select: { type: true, amount: true, reference: true, description: true, createdAt: true },
        orderBy: { createdAt: "asc" },
      },
      _count: { select: { returns: true, swaps: true, repairs: true, imeiRecords: true, consignments: true, accountOffsets: true } },
    },
  })
  if (!customer) return null

  const blockers: string[] = []
  const counts = customer._count
  if (customer.sales.length) {
    blockers.push(
      `${plural(customer.sales.length, "invoice")} on them (${listed(customer.sales.map((sale) => sale.invoiceNumber))}). If it was put on the wrong buyer, open it and use Wrong buyer, then remove.`
    )
  }
  const balance = money(customer.currentBalance)
  if (Math.abs(balance) > 0.005) {
    blockers.push(balance > 0 ? `They owe ${formatCurrency(balance)}.` : `We owe them ${formatCurrency(Math.abs(balance))}.`)
  }
  const moneyLines = customer.ledgerEntries.filter((line) => MONEY_LINES.has(line.type))
  if (moneyLines.length) {
    blockers.push(`Money was received or paid on their account (${plural(moneyLines.length, "line")}). That stays on record.`)
  }
  const net = customer.ledgerEntries.reduce((sum, line) => sum + money(line.amount), 0)
  if (!moneyLines.length && Math.abs(net) > 0.005) blockers.push("Their account lines do not add up to nothing.")
  if (counts.returns) blockers.push(`${plural(counts.returns, "return")} logged for them.`)
  if (counts.swaps) blockers.push(`${plural(counts.swaps, "swap")} on record.`)
  if (counts.repairs) blockers.push(`${plural(counts.repairs, "repair job")} on record.`)
  if (counts.imeiRecords) blockers.push(`${plural(counts.imeiRecords, "phone")} still marked as theirs.`)
  if (counts.consignments) blockers.push(`${plural(counts.consignments, "dealer hand-over")} on record.`)
  if (counts.accountOffsets) blockers.push(`${plural(counts.accountOffsets, "contra")} against a supplier on record.`)

  return { customer, blockers }
}

/** Whether a supplier added by mistake can be removed, and if not, why. */
export async function supplierRemoval(id: string) {
  const supplier = await prisma.supplier.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      city: true,
      creditBalance: true,
      purchases: { select: { invoiceNumber: true } },
      _count: { select: { imeiRecords: true, incomingLots: true, stockReturns: true, supplierReturnLines: true, accountOffsets: true } },
    },
  })
  if (!supplier) return null

  const blockers: string[] = []
  const counts = supplier._count
  if (supplier.purchases.length) {
    blockers.push(
      `${plural(supplier.purchases.length, "bill")} from them (${listed(supplier.purchases.map((bill) => bill.invoiceNumber))}), cancelled ones included.`
    )
  }
  const balance = money(supplier.creditBalance)
  if (Math.abs(balance) > 0.005) blockers.push(`Money is still open with them (${formatCurrency(Math.abs(balance))}).`)
  if (counts.imeiRecords) blockers.push(`${plural(counts.imeiRecords, "phone")} bought from them.`)
  if (counts.incomingLots) blockers.push(`${plural(counts.incomingLots, "incoming delivery", "incoming deliveries")} from them.`)
  if (counts.stockReturns || counts.supplierReturnLines) blockers.push("Goods sent back to them are on record.")
  if (counts.accountOffsets) blockers.push(`${plural(counts.accountOffsets, "contra")} against a customer on record.`)

  return { supplier, blockers }
}
