import type { Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { money } from "@/lib/utils"
import { CREDIT_PAYOUT_PREFIX } from "@/lib/credit-payout"

/**
 * Money paid out to customers: refunds on returns (RTN- numbers), Swap Deal
 * pay-outs and credit paid out on the account (CPO- numbers), from the till
 * or a bank. Money in & out already takes these off the bank; Check the books
 * left them out of Total expenditure, so its money out read short by every
 * refund in the period.
 */
export const customerPayOutWhere: Prisma.FinanceEntryWhereInput = {
  type: "EXPENSE",
  account: { in: ["CASH", "BANK"] },
  OR: [
    { reference: { startsWith: "RTN-" } },
    { reference: { startsWith: CREDIT_PAYOUT_PREFIX } },
    { description: { startsWith: "Swap payable" } },
  ],
}

/** What a customer pay-out line is called on Money in & out and a bank's ledger. */
export function customerPayOutCategory(entry: { reference: string | null; description: string | null }) {
  if (entry.reference?.startsWith(CREDIT_PAYOUT_PREFIX)) return "Credit paid out to a customer"
  if (entry.description?.startsWith("Swap payable")) return "Swap Deal pay-out"
  return "Refund on a return"
}

/** Refunds and swap pay-outs in a window, by the day the money left. */
export async function customerPayOutsInWindow(args: { branchId?: string | null; start: Date; end: Date }) {
  const total = await prisma.financeEntry.aggregate({
    where: {
      ...(args.branchId ? { branchId: args.branchId } : {}),
      createdAt: { gte: args.start, lt: args.end },
      ...customerPayOutWhere,
    },
    _sum: { amount: true },
  })
  return money(total._sum.amount)
}
