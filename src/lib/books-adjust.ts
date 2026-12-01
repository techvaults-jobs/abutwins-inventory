import type { Prisma } from "@prisma/client"

/**
 * Adjusting entries: the conventional way an accountant puts the books right
 * when money moved, or an error sat, with no record behind it. Only the
 * System Administrator posts them, each one with a date and a reason, and a
 * posted entry is never edited: a wrong one is reversed and posted again, so
 * Who did what keeps the whole story.
 *
 *   OWNER_IN    The owner put their own money into a till or a bank (capital
 *               introduced). Cash or bank goes up, and so does owner's equity.
 *   OWNER_OUT   The owner took money out of a till or a bank (drawings). Cash
 *               or bank goes down, and so does owner's equity.
 *   CORRECTION  A prior-period correction: no money moves. It names part of
 *               the "not explained yet" figure on the balance sheet, after the
 *               records were checked and nothing else could be fixed at its
 *               source. Positive adds to equity, negative takes from it.
 *
 * The entries are kept as Setting rows (like the month-end closes), so no new
 * table is needed. Owner money also writes one line on the money ledger, so
 * every till and bank figure in the app moves with it.
 */

export const ADJUST_PREFIX = "accounts.adjust."
export const OWNER_IN_NOTE = "Owner's money put in: "
export const OWNER_OUT_NOTE = "Owner's money taken out: "
export const ADJUST_REF_PREFIX = "ADJ-"

export type AdjustKind = "OWNER_IN" | "OWNER_OUT" | "CORRECTION"

export const ADJUST_LABELS: Record<AdjustKind, string> = {
  OWNER_IN: "Owner's money put in (capital introduced)",
  OWNER_OUT: "Owner's money taken out (drawings)",
  CORRECTION: "Correction to the books (prior-period adjustment)",
}

export type BooksAdjustment = {
  key: string
  kind: AdjustKind
  /** The business day it belongs to, YYYY-MM-DD in West Africa Time. */
  businessDate: string
  /** Always positive for owner money. A correction is signed: + adds to equity. */
  amount: number
  /** Owner money only: where it went in or came out. */
  account?: "CASH" | "BANK"
  bankAccountId?: string | null
  branchId: string | null
  /** The money-ledger line written for owner money, so a reversal can undo it. */
  financeEntryId?: string | null
  reason: string
  postedBy: { id: string; name: string; role: string }
  postedAt: string
  reversed?: { id: string; name: string; at: string; reason: string }
}

/** Signed effect on owner's equity. */
export function equityEffect(row: Pick<BooksAdjustment, "kind" | "amount" | "reversed">) {
  if (row.reversed) return 0
  if (row.kind === "OWNER_IN") return row.amount
  if (row.kind === "OWNER_OUT") return -row.amount
  return row.amount
}

export function parseAdjustment(key: string, value: string): BooksAdjustment | null {
  try {
    const row = JSON.parse(value) as Omit<BooksAdjustment, "key">
    if (!row || !row.kind || !row.businessDate) return null
    return { ...row, key }
  } catch {
    return null
  }
}

/** Owner money put in, on the money ledger. Counted in every till and bank figure. */
export const ownerMoneyInWhere: Prisma.FinanceEntryWhereInput = {
  type: "INCOME",
  description: { startsWith: OWNER_IN_NOTE },
}

/** Owner money taken out of a bank. (Cash taken out is already a cash pay-out.) */
export const ownerMoneyOutWhere: Prisma.FinanceEntryWhereInput = {
  type: "EXPENSE",
  description: { startsWith: OWNER_OUT_NOTE },
}
