import { prisma } from "@/lib/prisma"
import { ON_ACCOUNT_NOTE, offInvoiceMoneyInWhere } from "@/lib/shop-cash"
import { money } from "@/lib/utils"

/**
 * One piece of money behind Payments received, for the list that opens from
 * it. `forPeriod` money paid on an invoice made in the window (or today's
 * dealing with no invoice); `earlier` money paid in the window on an invoice
 * made before it, or collected on an account balance: a late payment.
 */
export type ReceiptLine = {
  id: string
  bucket: "forPeriod" | "earlier"
  /** ISO time the money came in. */
  paidAt: string
  amount: number
  method: "CASH" | "TRANSFER" | "POS"
  saleId: string | null
  invoice: string | null
  /** ISO time of the invoice it was paid on; null when it sat on no invoice. */
  saleDate: string | null
  customer: string
  shop: string
  /** What it was, when it sat on no invoice. */
  note: string | null
}

/**
 * Money actually received in a window, by the day it came in.
 *
 * Home, Reports and Check the books used to add up what was paid on the sales
 * MADE in the window. That missed debts paid today on earlier invoices (Iwo
 * Road collected ₦800,000 on 26 September invoices on the 28th, so those
 * screens read ₦2,696,000 while the till, rightly, read ₦3,496,000), and it
 * counted a later payment on the day of the sale. Balance the till always
 * worked by the day money arrived; this makes the other screens agree.
 *
 * Sales saved before payment rows existed carry their money on the sale
 * itself, so those count on the day of the sale, as they always did.
 */
export async function receiptsInWindow(args: {
  branchId?: string | null
  start: Date
  end: Date
  /**
   * Only the money this person took: payments they received, or, on older
   * payments with no receiver, on sales they posted. Money with no sale
   * behind it carries no name, so it is left out.
   */
  userId?: string
  /** Also return each payment behind the total (see ReceiptLine). */
  withLines?: boolean
}) {
  const shop = args.branchId ? { branchId: args.branchId } : {}
  const takenBy = args.userId ? { OR: [{ receivedByUserId: args.userId }, { receivedByUserId: null, sale: { userId: args.userId } }] } : {}
  const [payments, legacy, offInvoice] = await Promise.all([
    prisma.payment.findMany({
      where: { paidAt: { gte: args.start, lt: args.end }, sale: { status: "COMPLETED", ...shop }, ...takenBy },
      select: {
        id: true,
        amount: true,
        method: true,
        paidAt: true,
        sale: {
          select: {
            id: true,
            saleDate: true,
            invoiceNumber: true,
            customer: { select: { name: true } },
            branch: { select: { code: true } },
          },
        },
      },
    }),
    prisma.sale.findMany({
      where: {
        status: "COMPLETED",
        ...shop,
        ...(args.userId ? { userId: args.userId } : {}),
        saleDate: { gte: args.start, lt: args.end },
        paidAmount: { gt: 0 },
        payments: { none: {} },
      },
      select: {
        id: true,
        paidAmount: true,
        creditNoteUsed: true,
        paymentMethod: true,
        saleDate: true,
        invoiceNumber: true,
        customer: { select: { name: true } },
        branch: { select: { code: true } },
      },
    }),
    // Customer money with no sale payment behind it (see offInvoiceMoneyInWhere).
    args.userId
      ? Promise.resolve(
          [] as Array<{
            id: string
            amount: unknown
            account: string
            description: string | null
            reference: string | null
            createdAt: Date
            branch: { code: string }
          }>
        )
      : prisma.financeEntry.findMany({
          where: { ...shop, account: { in: ["CASH", "BANK"] }, createdAt: { gte: args.start, lt: args.end }, ...offInvoiceMoneyInWhere },
          select: {
            id: true,
            amount: true,
            account: true,
            description: true,
            reference: true,
            createdAt: true,
            branch: { select: { code: true } },
          },
        }),
  ])

  let onPeriodSales = 0
  let debtsCollected = 0
  let cash = 0
  let transfer = 0
  let pos = 0
  const lines: ReceiptLine[] = []
  const add = (method: string, amount: number) => {
    if (method === "CASH") cash += amount
    else if (method === "POS") pos += amount
    else transfer += amount
  }
  const tender = (method: string): ReceiptLine["method"] => (method === "CASH" ? "CASH" : method === "POS" ? "POS" : "TRANSFER")
  for (const row of payments) {
    const amount = money(row.amount)
    const earlier = row.sale.saleDate < args.start
    if (earlier) debtsCollected += amount
    else onPeriodSales += amount
    add(row.method, amount)
    if (args.withLines) {
      const sale = row.sale
      lines.push({
        id: row.id,
        bucket: earlier ? "earlier" : "forPeriod",
        paidAt: row.paidAt.toISOString(),
        amount,
        method: tender(row.method),
        saleId: sale.id,
        invoice: sale.invoiceNumber,
        saleDate: sale.saleDate.toISOString(),
        customer: sale.customer?.name ?? "Walk-in",
        shop: sale.branch.code,
        note: null,
      })
    }
  }
  for (const row of legacy) {
    // A credit note settles part of a sale with no money coming in.
    const amount = money(row.paidAmount) - money(row.creditNoteUsed)
    if (amount <= 0.005) continue
    onPeriodSales += amount
    add(row.paymentMethod, amount)
    if (args.withLines) {
      lines.push({
        id: `sale-${row.id}`,
        bucket: "forPeriod",
        paidAt: row.saleDate.toISOString(),
        amount,
        method: tender(row.paymentMethod),
        saleId: row.id,
        invoice: row.invoiceNumber,
        saleDate: row.saleDate.toISOString(),
        customer: row.customer?.name ?? "Walk-in",
        shop: row.branch.code,
        note: null,
      })
    }
  }
  for (const row of offInvoice) {
    const amount = money(row.amount)
    // Collected on account is an old debt paid; the extra on a replacement is
    // today's dealing, like a sale.
    const onAccount = Boolean(row.description?.startsWith(ON_ACCOUNT_NOTE))
    if (onAccount) debtsCollected += amount
    else onPeriodSales += amount
    add(row.account === "CASH" ? "CASH" : "TRANSFER", amount)
    if (args.withLines) {
      lines.push({
        id: `entry-${row.id}`,
        bucket: onAccount ? "earlier" : "forPeriod",
        paidAt: row.createdAt.toISOString(),
        amount,
        method: row.account === "CASH" ? "CASH" : "TRANSFER",
        saleId: null,
        invoice: null,
        saleDate: null,
        customer: onAccount ? row.description!.slice(ON_ACCOUNT_NOTE.length).split(" · ")[0].trim() || "Customer" : "Customer",
        shop: row.branch.code,
        note: onAccount ? "Paid on the account, on no invoice" : `Extra paid on a replacement${row.reference ? ` (${row.reference})` : ""}`,
      })
    }
  }
  lines.sort((a, b) => (a.paidAt < b.paidAt ? 1 : -1))
  return { total: onPeriodSales + debtsCollected, onPeriodSales, debtsCollected, cash, transfer, pos, bank: transfer + pos, lines }
}
