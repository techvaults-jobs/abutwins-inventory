/**
 * The arithmetic of goods given to another dealer, kept apart from the database
 * so the rules can be checked on their own (scripts/check-consignments.ts).
 *
 * Every unit on a line is in exactly one place: still with the dealer, back on
 * our shelf, or billed to the dealer. Billed is the only state that owes money.
 */

export type LineCounts = { quantity: number; returnedQty: number; billedQty: number }

/** Units on this line the dealer is still holding. */
export function stillOut(line: LineCounts) {
  return Math.max(0, line.quantity - line.returnedQty - line.billedQty)
}

/**
 * Can `take` units leave the dealer's hands on this line? Refuses zero, parts
 * of a unit, and more than the dealer still holds. A message is shop wording.
 */
export function takeProblem(line: LineCounts, take: number): string | null {
  if (!Number.isInteger(take) || take < 1) return "Say how many, a whole number from 1."
  const open = stillOut(line)
  if (open === 0) return "Nothing on this line is still with the dealer."
  if (take > open) return `Only ${open} ${open === 1 ? "is" : "are"} still with the dealer on this line.`
  return null
}

export type ValuedLine = LineCounts & { agreedPrice: number; costPrice: number }

/** What is still out, and what it is worth to us and to the dealer. */
export function outstanding(lines: ValuedLine[]) {
  let units = 0
  let atAgreed = 0
  let atCost = 0
  for (const line of lines) {
    const open = stillOut(line)
    units += open
    atAgreed += open * line.agreedPrice
    atCost += open * line.costPrice
  }
  return { units, atAgreed: round(atAgreed), atCost: round(atCost) }
}

/**
 * A hand-over the dealer's credit limit cannot carry. Goods with a dealer are
 * not debt yet, but they are money at risk, so they count against the limit
 * the same as an unpaid invoice. A limit of 0 means no limit is set.
 */
export function overCreditLimit(input: { limit: number; owed: number; alreadyOut: number; adding: number }) {
  if (!(input.limit > 0)) return false
  return input.owed + input.alreadyOut + input.adding > input.limit + 0.005
}

/** Settled once nothing is still with the dealer. */
export function isSettled(lines: LineCounts[]) {
  return lines.length > 0 && lines.every((line) => stillOut(line) === 0)
}

function round(value: number) {
  return Math.round(value * 100) / 100
}
