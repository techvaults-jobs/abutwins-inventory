import type { PrismaClient } from "@prisma/client"

/**
 * Does the stock ledger explain every shelf?
 *
 * A shelf figure is only trustworthy if the movements behind it add up to it:
 * opening + received − sold ± transfers ± returns … = what the shelf says. When
 * they do not, stock changed without anyone saying why, which is exactly the
 * question a count or an audit has to be able to answer.
 *
 * Shelves that held stock before the ledger was switched on cannot be fully
 * explained, because their starting figure was never written down. Those are
 * "carried in": shown, never treated as a fault. A shelf row created after the
 * first ledger line was born under the ledger, so any gap on it is real.
 */

export type ShelfRow = { productId: string; branchId: string; quantity: number; createdAt: Date }
export type MoveSum = { productId: string; branchId: string; sum: number }

export type LedgerGap = {
  productId: string
  branchId: string
  shelf: number
  ledger: number
  /** shelf − ledger. Positive: more on the shelf than the moves explain. */
  gap: number
}

const key = (row: { productId: string; branchId: string }) => `${row.productId}:${row.branchId}`

export function ledgerGaps(shelves: ShelfRow[], sums: MoveSum[], ledgerStart: Date | null) {
  const byKey = new Map(sums.map((row) => [key(row), row.sum]))
  const unexplained: LedgerGap[] = []
  const carriedIn: LedgerGap[] = []
  for (const shelf of shelves) {
    const ledger = byKey.get(key(shelf)) ?? 0
    const gap = shelf.quantity - ledger
    if (gap === 0) continue
    const row = { productId: shelf.productId, branchId: shelf.branchId, shelf: shelf.quantity, ledger, gap }
    const bornUnderLedger = ledgerStart !== null && shelf.createdAt >= ledgerStart
    if (bornUnderLedger) unexplained.push(row)
    else carriedIn.push(row)
  }
  const bySize = (a: LedgerGap, b: LedgerGap) => Math.abs(b.gap) - Math.abs(a.gap)
  return { unexplained: unexplained.sort(bySize), carriedIn: carriedIn.sort(bySize) }
}

type LedgerDb = Pick<PrismaClient, "inventory" | "stockMovement">

/** Read the shelves and movement totals for these shops and compare them. */
export async function findLedgerGaps(db: LedgerDb, branchIds?: string[]) {
  const where = branchIds ? { branchId: { in: branchIds } } : {}
  const [shelves, sums, first] = await Promise.all([
    db.inventory.findMany({
      where,
      select: { productId: true, branchId: true, quantity: true, createdAt: true },
    }),
    db.stockMovement.groupBy({ by: ["productId", "branchId"], where, _sum: { quantity: true } }),
    db.stockMovement.findFirst({ orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
  ])
  return ledgerGaps(
    shelves,
    sums.map((row) => ({ productId: row.productId, branchId: row.branchId, sum: row._sum.quantity ?? 0 })),
    first?.createdAt ?? null
  )
}
