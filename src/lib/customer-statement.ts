import { money } from "@/lib/utils"
import { CREDIT_PAYOUT_PREFIX } from "@/lib/credit-payout"

/**
 * A customer's account in a few figures: where the balance came from, line by
 * line kind, so a buyer who disputes it can be walked through it from the
 * first day. Apart from the database so it can be checked.
 *
 * Every line moves the balance by its amount, except a refund paid out in
 * money, which hands back what they paid and does not change what they owe.
 * Credit paid out on the account (CPO-) is different: it settles what we owed
 * them, so it does move the balance, back towards nought.
 * Old return lines were written as "Refund" even when nothing was paid back;
 * those did clear debt, so they count with the returns.
 */

type Line = { type: string; amount: unknown; balance: unknown; reference: string | null }

/**
 * Credit a line made: how far it took the balance below nought. Read from
 * the line alone (its balance before was its balance after less its amount),
 * so the order lines come in does not matter.
 */
function creditMade(line: Line) {
  const after = money(line.balance)
  const before = after - money(line.amount)
  return Math.max(0, Math.max(0, -after) - Math.max(0, -before))
}

export type AccountSummary = {
  opening: number
  bought: number
  paid: number
  contra: number
  returns: number
  creditNotes: number
  discounts: number
  other: number
  /** Credit we owed them, paid to them in money (CPO- lines). Moves the balance. */
  paidOut: number
  /** Money handed back to them (cash or bank). Information only. */
  refunded: number
  /** Part of what they bought paid from their credit, not money. */
  creditUsed: number
  /** Credit made by paying ahead: down payments, overpayments, contras. */
  paidAhead: number
  /** Credit from an opening balance we owed them. */
  openingCredit: number
  /** What the lines add up to, from the start figure. */
  explained: number
  /** End balance the lines do not account for. Should be nought. */
  gap: number
}

export function summariseAccount(args: {
  lines: Line[]
  /** Balance before the first line: nought from the start, or brought forward. */
  start: number
  /** The balance the summary must reach: the account now, or the period end. */
  end: number
  /** Return references a refund was really paid out on. */
  paidBack: Set<string | null>
  sales: Array<{ creditNoteUsed: unknown; status: string }>
}): AccountSummary {
  const sum = { opening: 0, bought: 0, paid: 0, contra: 0, returns: 0, creditNotes: 0, discounts: 0, other: 0, paidOut: 0, refunded: 0 }
  let paidAhead = 0
  let openingCredit = 0
  for (const line of args.lines) {
    const amount = money(line.amount)
    const ref = line.reference ?? ""
    if (line.type === "PAYMENT" || ref.startsWith("CTR-")) paidAhead += creditMade(line)
    else if (line.type === "ADJUSTMENT" && ref.startsWith("OBAL")) openingCredit += creditMade(line)
    if (line.type === "REFUND") {
      if (ref.startsWith("RTN-") && !args.paidBack.has(ref)) sum.returns += amount
      else sum.refunded += -amount
    } else if (ref.startsWith(CREDIT_PAYOUT_PREFIX)) sum.paidOut += amount
    else if (ref.startsWith("CTR-")) sum.contra += amount
    else if (line.type === "ADJUSTMENT" && ref.startsWith("OBAL")) sum.opening += amount
    else if (line.type === "SALE") sum.bought += amount
    else if (line.type === "PAYMENT") sum.paid += amount
    else if (line.type === "CREDIT_NOTE") sum.creditNotes += amount
    else if (line.type === "ADJUSTMENT" && ref.startsWith("RTN-")) sum.returns += amount
    else if (line.type === "DISCOUNT") sum.discounts += amount
    else sum.other += amount
  }
  const rounded = Object.fromEntries(Object.entries(sum).map(([key, value]) => [key, money(value)])) as typeof sum
  const explained = money(
    args.start +
      rounded.opening +
      rounded.bought +
      rounded.paid +
      rounded.contra +
      rounded.returns +
      rounded.creditNotes +
      rounded.discounts +
      rounded.other +
      rounded.paidOut
  )
  const creditUsed = money(
    args.sales.filter((sale) => sale.status !== "CANCELLED").reduce((total, sale) => total + money(sale.creditNoteUsed), 0)
  )
  return {
    ...rounded,
    creditUsed,
    paidAhead: money(paidAhead),
    openingCredit: money(openingCredit),
    explained,
    gap: money(args.end - explained),
  }
}
