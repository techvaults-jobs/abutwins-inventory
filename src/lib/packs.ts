/**
 * Packs: a named number of an item's pieces ("Carton of 12"). Stock and every
 * price stay in pieces. A pack is only a shortcut for counting: a delivery of
 * 20 cartons is 240 pieces, and a carton at the till is 12 pieces at the piece
 * price, checked by the same floors, cost and approval rules as any line.
 */

export type Pack = { name: string; units: number }

/** The most pieces one pack may hold. Far above any real carton or pallet. */
export const PACK_MAX_UNITS = 10_000

/** Check a pack typed on an item. Trims the name; units must be 2 or more. */
export function readPack(rawName: unknown, rawUnits: unknown): Pack | { error: string } {
  const name = String(rawName ?? "").trim().replace(/\s+/g, " ")
  const units = Number(rawUnits)
  if (!name) return { error: "Type what the pack is called, for example Carton of 12." }
  if (name.length > 40) return { error: "Keep the pack name under 40 characters." }
  if (!Number.isInteger(units) || units < 2) return { error: "A pack holds 2 or more pieces. Type a whole number." }
  if (units > PACK_MAX_UNITS) return { error: `A pack can hold at most ${PACK_MAX_UNITS.toLocaleString("en-NG")} pieces.` }
  return { name, units }
}

/** "2 cartons of 12 = 24 pieces" style wording for a count made in packs. */
export function packPieces(pack: Pack, count: number) {
  return pack.units * Math.max(0, Math.floor(count))
}

/** Biggest pack first, so the larger shortcut is the first one offered. */
export function sortPacks<T extends Pack>(packs: T[]) {
  return [...packs].sort((a, b) => b.units - a.units || a.name.localeCompare(b.name))
}
