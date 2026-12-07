/**
 * Receive a replacement: the money rules, kept apart so they can be checked
 * without a database.
 *
 * When a unit went back to the supplier (Send back to supplier, RTV-…, or a
 * customer return sent on, RTN-…), its cost already came off what we owe:
 * off its bill ("bill"), or as credit with the supplier ("house-credit"). The
 * goods that replace it therefore come in on their own bill (RPL-…) worth
 * what was returned plus any extra the supplier charges. Across the supplier's
 * account that nets out to exactly the extra charge:
 *
 *   before the return            we owe X
 *   after the return             we owe X − returned
 *   after the replacement bill   we owe X − returned + (returned + extra) = X + extra
 *
 * A returned unit whose send-back moved no money (opening stock, no cost on
 * record) is not owed again either: that part of the replacement bill is
 * marked as settled by the goods sent back (the bill's returnedAmount), so it
 * is in the stock value but never in what we owe.
 */

/** Send-back outcomes that took the unit's cost off what we owe the supplier. */
export const CREDITED_EFFECTS = ["bill", "house-credit"] as const

export function returnWasCredited(moneyEffect: string) {
  return (CREDITED_EFFECTS as readonly string[]).includes(moneyEffect)
}

export type ReturnedForReplacement = { cost: number; moneyEffect: string }
export type ReplacementLine = { quantity: number; listCost: number }

const kobo = (naira: number) => Math.round(naira * 100)
const naira = (k: number) => k / 100

/**
 * The replacement bill's figures.
 *
 * - billTotal       what the new goods are worth: returned value + extra
 * - settledByReturn the part already settled by goods whose send-back moved no money
 * - owedOnBill      what this bill adds to what we owe the supplier
 * - lineTotals      billTotal shared over the new lines (see shareOut)
 */
export function replacementBillPlan(input: {
  returned: ReturnedForReplacement[]
  lines: ReplacementLine[]
  extraCharge: number
}) {
  const extra = Math.max(0, kobo(input.extraCharge))
  const returnedValue = input.returned.reduce((sum, row) => sum + Math.max(0, kobo(row.cost)), 0)
  const credited = input.returned
    .filter((row) => returnWasCredited(row.moneyEffect))
    .reduce((sum, row) => sum + Math.max(0, kobo(row.cost)), 0)
  const billTotal = returnedValue + extra
  const settledByReturn = returnedValue - credited
  const lineTotals = shareOut(billTotal, input.lines)
  return {
    returnedValue: naira(returnedValue),
    credited: naira(credited),
    extraCharge: naira(extra),
    billTotal: naira(billTotal),
    settledByReturn: naira(settledByReturn),
    owedOnBill: naira(billTotal - settledByReturn),
    lineTotals: lineTotals.map(naira),
    unitCosts: lineTotals.map((total, index) => {
      const quantity = Math.max(1, input.lines[index]?.quantity ?? 1)
      return Math.round(total / quantity) / 100
    }),
  }
}

/**
 * Share a total (in kobo) over the new lines, in proportion to what each line
 * is worth on the price list, so a charger that comes in beside a phone does
 * not carry half the phone's value. With no list cost anywhere, every unit
 * carries the same share. The kobo left over by rounding go on the largest
 * line, so the lines always add up to the total exactly.
 */
export function shareOut(totalKobo: number, lines: ReplacementLine[]): number[] {
  if (!lines.length) return []
  const weights = lines.map((line) => Math.max(0, line.listCost) * Math.max(0, line.quantity))
  const weightSum = weights.reduce((sum, w) => sum + w, 0)
  const basis = weightSum > 0 ? weights : lines.map((line) => Math.max(0, line.quantity))
  const basisSum = basis.reduce((sum, w) => sum + w, 0) || 1
  const shares = basis.map((w) => Math.floor((totalKobo * w) / basisSum))
  const left = totalKobo - shares.reduce((sum, s) => sum + s, 0)
  let largest = 0
  basis.forEach((w, index) => {
    if (w > basis[largest]) largest = index
  })
  shares[largest] += left
  return shares
}

/**
 * Split pasted or scanned numbers into one code each. A scanner ends each
 * number with a new line; a pasted list may use commas, semicolons or tabs.
 * Spaces and dashes inside one number (an IMEI typed in groups) are dropped.
 */
export function readUnitCodes(raw: string) {
  return raw
    .split(/[\n\r,;\t]+/)
    .map((part) => part.replace(/[\s-]/g, "").trim())
    .filter(Boolean)
}

/** Purchase.source of a bill written by Receive a replacement. */
export const REPLACEMENT_SOURCE = "SUPPLIER_REPLACEMENT"
