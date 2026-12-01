import type { Prisma, PrismaClient } from "@prisma/client"
import { prisma as defaultDb } from "@/lib/prisma"
import { dueAfterReturns, returnedValueBySale } from "@/lib/returned-value"
import { money } from "@/lib/utils"

type Db = PrismaClient | Prisma.TransactionClient

/**
 * What is really still owed on each invoice, read against the customer's own
 * account.
 *
 * An invoice only knows the money paid on it and the refunds and credit notes
 * taken off it. A customer's account knows more: an opening balance set in
 * their favour, a credit note kept for later, the difference on an exchange
 * left on account, money paid "on the account". Those clear what the customer
 * owes, but none of them is written on an invoice. So the customer page said
 * "owes nothing" while Sales still showed the invoice as owing, and a cashier
 * could collect the same money twice. Yemorade's ₦685,000 invoice, cleared by
 * an opening balance on 27 Oct, kept showing ₦685,000 due; so did invoices
 * whose exchange left the customer in credit.
 *
 * The customer's balance is the truth: it is what their statement ends on and
 * what Home, Reports and Check the books count. When the open invoices add up
 * to more than the balance, the difference has been settled on the account,
 * and it clears the OLDEST invoices first, the same order a payment on the
 * account is spread in. Nothing is written: the figure is worked out each time
 * it is read, so the moment anything changes the balance (a payment, a return,
 * an exchange, an opening balance) every invoice follows by itself.
 */
export type InvoiceDue = {
  /** Owed on the invoice itself: total − paid − refunds and credit notes. */
  onInvoice: number
  /** Part of that already cleared on the customer's account. */
  onAccount: number
  /** Still owed: onInvoice − onAccount. Never below zero. */
  due: number
}

const NOTHING: InvoiceDue = { onInvoice: 0, onAccount: 0, due: 0 }

type SaleLike = {
  id: string
  customerId: string | null
  status: string
  totalAmount: unknown
  paidAmount: unknown
}

/**
 * Account-aware dues for these sales. Every finished invoice of the same
 * customers is read too (not only the ones asked about), because what the
 * account cleared is spread over all of them, oldest first.
 */
export async function invoiceDues(sales: SaleLike[], db: Db = defaultDb): Promise<Map<string, InvoiceDue>> {
  const out = new Map<string, InvoiceDue>()
  if (sales.length === 0) return out

  // Walk-in sales have no account: their invoice is the whole story.
  const walkIns = sales.filter((sale) => !sale.customerId)
  const customerIds = [...new Set(sales.map((sale) => sale.customerId).filter((id): id is string => Boolean(id)))]

  const [customers, theirSales] = await Promise.all([
    customerIds.length
      ? db.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true, currentBalance: true } })
      : Promise.resolve([]),
    customerIds.length
      ? db.sale.findMany({
          where: { customerId: { in: customerIds }, status: "COMPLETED" },
          select: { id: true, customerId: true, status: true, totalAmount: true, paidAmount: true, saleDate: true, createdAt: true },
          orderBy: [{ saleDate: "asc" }, { createdAt: "asc" }],
        })
      : Promise.resolve([]),
  ])

  const returned = await returnedValueBySale(db, [
    ...new Set([...walkIns.map((sale) => sale.id), ...theirSales.map((sale) => sale.id)]),
  ])

  for (const sale of walkIns) {
    const onInvoice = sale.status === "COMPLETED" ? dueAfterReturns(sale, returned.get(sale.id) ?? 0) : 0
    out.set(sale.id, { onInvoice, onAccount: 0, due: onInvoice })
  }

  const balanceOf = new Map(customers.map((row) => [row.id, money(row.currentBalance)]))
  const byCustomer = new Map<string, typeof theirSales>()
  for (const sale of theirSales) {
    const list = byCustomer.get(sale.customerId!) ?? []
    list.push(sale)
    byCustomer.set(sale.customerId!, list)
  }

  for (const [customerId, list] of byCustomer) {
    const rows = list.map((sale) => ({ id: sale.id, onInvoice: dueAfterReturns(sale, returned.get(sale.id) ?? 0) }))
    const onInvoices = rows.reduce((sum, row) => sum + row.onInvoice, 0)
    const owes = Math.max(0, balanceOf.get(customerId) ?? 0)
    // More on the invoices than the account says is owed: the rest was
    // settled on the account. Clear it from the oldest invoice forward.
    let cleared = Math.max(0, round(onInvoices - owes))
    for (const row of rows) {
      const onAccount = Math.min(row.onInvoice, cleared)
      cleared = round(cleared - onAccount)
      out.set(row.id, { onInvoice: row.onInvoice, onAccount, due: round(row.onInvoice - onAccount) })
    }
  }

  // Cancelled or not-yet-finished sales of named customers owe nothing.
  for (const sale of sales) if (!out.has(sale.id)) out.set(sale.id, NOTHING)
  return out
}

/** One sale's account-aware due. */
export async function invoiceDue(sale: SaleLike, db: Db = defaultDb): Promise<InvoiceDue> {
  return (await invoiceDues([sale], db)).get(sale.id) ?? NOTHING
}

function round(value: number) {
  return Math.round(value * 100) / 100
}
