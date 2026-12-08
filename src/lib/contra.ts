import { partyNameKey } from "@/lib/party-key"

/**
 * Contra (offset): the rules, apart from the database so they can be checked.
 *
 * Some customers also sell to us. When we owe such a person as a supplier and
 * they buy from us as a customer, what we owe them pays for what they bought:
 * their supplier bills are marked paid and their customer balance comes down
 * by the same amount. No money changes hands.
 */

/** Reference prefix of a contra, on both statements and in Who did what. */
export const CONTRA_PREFIX = "CTR-"

/** Description start of a contra line on the customer's statement. */
export const CONTRA_NOTE = "Contra: paid with what we owe them as supplier"

export function isContraReference(reference?: string | null) {
  return Boolean(reference && reference.startsWith(CONTRA_PREFIX))
}

/**
 * Spread a contra over the supplier's unpaid bills, oldest first, each bill
 * filled before the next, the order Pay supplier on the account uses. Bills
 * come in already sorted oldest first. Works in kobo so the slices add up to
 * the amount exactly.
 */
export function spreadOverBills<T extends { owed: number }>(amount: number, bills: T[]) {
  let left = Math.round(amount * 100)
  const slices: Array<{ bill: T; amount: number }> = []
  for (const bill of bills) {
    if (left <= 0) break
    const room = Math.round(bill.owed * 100)
    if (room <= 0) continue
    const take = Math.min(room, left)
    slices.push({ bill, amount: take / 100 })
    left -= take
  }
  return { slices, unplaced: left / 100 }
}

const lastDigits = (phone?: string | null) => (phone ?? "").replace(/\D/g, "").slice(-10)

/**
 * Is this supplier likely the same person as the customer? Same phone (last
 * ten digits, so 0803… and +234803… agree), or the same name once spacing and
 * case are set aside. Only a hint for the list order: staff still pick.
 */
export function sameParty(
  customer: { name: string; phone?: string | null },
  supplier: { name: string; phone?: string | null }
): "phone" | "name" | null {
  const phone = lastDigits(customer.phone)
  if (phone.length >= 7 && phone === lastDigits(supplier.phone)) return "phone"
  const a = partyNameKey(customer.name)
  const b = partyNameKey(supplier.name)
  if (a && a === b) return "name"
  return null
}

/** What the customer's balance does: debt cleared, and any credit left for the till. */
export function contraOutcome(customerOwes: number, amount: number) {
  const owes = Math.max(0, customerOwes)
  const clears = Math.min(owes, amount)
  return { clears, credit: Math.max(0, Math.round((amount - clears) * 100) / 100) }
}
