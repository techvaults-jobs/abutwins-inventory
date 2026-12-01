import type { StockMoveKind } from "@prisma/client"
import { watDayKey } from "@/lib/lagos-day"
import { ConflictError, type Tx } from "@/lib/concurrency"

/**
 * Batch and expiry for counted items that carry them on the pack: medicines,
 * food, anything with a use-by date.
 *
 * The shelf figure stays in Inventory.quantity, exactly as for every other item.
 * StockBatch rows split that figure by batch. Every shelf move already goes
 * through recordMovement, which calls applyBatchMove here, so no screen can move
 * an expiry item without the batches following.
 *
 * Out of stock: the batch that expires soonest goes first. A sale never takes
 * an expired batch; if expired packs are all that is left, the sale is refused.
 * Other moves out (back to the supplier, a count, a transfer) take the oldest
 * first, expired included, because that is usually why they are moving.
 *
 * Onto the shelf: into the batches the move names. A move that names none
 * follows its paper back (a transfer in, a customer return, an undone send-
 * back) to the batches that left under it. A count up, or stock whose paper
 * has no batch history, adds stock with no batch, shown as such on Batches &
 * expiry instead of being guessed onto one.
 */

export type BatchSplit = { batchNo: string; expiresOn: string; quantity: number }

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** A real calendar day as YYYY-MM-DD, or null. */
export function cleanDay(value: unknown): string | null {
  const text = String(value ?? "").trim()
  if (!DAY.test(text)) return null
  const date = new Date(`${text}T00:00:00Z`)
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text ? null : text
}

/** True when the pack is past its date on the shop's business day. */
export function isExpired(expiresOn: string, today = watDayKey()) {
  return expiresOn < today
}

/** Days from the shop's business day to expiry. Negative once expired. */
export function daysToExpiry(expiresOn: string, today = watDayKey()) {
  return Math.round((Date.parse(`${expiresOn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)
}

/**
 * Check the batches typed for one line. They must cover the whole quantity,
 * so every expiry pack on the shelf has a batch from the day it arrives.
 */
export function readBatchSplits(raw: unknown, quantity: number, label: string): { batches: BatchSplit[] } | { error: string } {
  const rows = Array.isArray(raw) ? raw : []
  const batches: BatchSplit[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const value = (row ?? {}) as Record<string, unknown>
    const batchNo = String(value.batchNo ?? "").trim().toUpperCase()
    const expiresOn = cleanDay(value.expiresOn)
    const count = Math.trunc(Number(value.quantity))
    if (!batchNo && !value.expiresOn && !count) continue
    if (!batchNo || batchNo.length > 40) return { error: `Type the batch number printed on the pack for ${label}.` }
    if (!expiresOn) return { error: `Pick the expiry date on the pack for batch ${batchNo} of ${label}.` }
    if (!Number.isFinite(count) || count <= 0) return { error: `Type how many of batch ${batchNo} of ${label} arrived.` }
    if (seen.has(batchNo)) return { error: `Batch ${batchNo} of ${label} is listed twice. Put it on one line.` }
    seen.add(batchNo)
    batches.push({ batchNo, expiresOn, quantity: count })
  }
  const total = batches.reduce((sum, row) => sum + row.quantity, 0)
  if (quantity > 0 && total !== quantity) {
    return {
      error: `${label} tracks expiry: the batches add up to ${total}, but ${quantity} arrived. List every batch in the carton.`,
    }
  }
  return { batches }
}

/** Parse batches staged as JSON on an incoming line. Bad JSON reads as none. */
export function parseStagedBatches(json: string | null | undefined): BatchSplit[] {
  if (!json) return []
  try {
    const rows = JSON.parse(json)
    return Array.isArray(rows) ? (rows as BatchSplit[]) : []
  } catch {
    return []
  }
}

type BatchMoveInput = {
  productId: string
  branchId: string
  /** Signed: positive onto the shelf, negative off it. */
  quantity: number
  kind: StockMoveKind
  reference?: string | null
  userId?: string | null
  batches?: BatchSplit[]
}

/**
 * Split one shelf move across batches. Called by recordMovement after the
 * shelf itself has moved, inside the same transaction. Does nothing for an
 * item that does not track expiry.
 */
export async function applyBatchMove(tx: Tx, input: BatchMoveInput) {
  if (!input.quantity) return
  const product = await tx.product.findUnique({
    where: { id: input.productId },
    select: { tracksExpiry: true, name: true },
  })
  if (!product?.tracksExpiry) return

  const log = (batchId: string, quantity: number) =>
    tx.stockBatchMove.create({
      data: { batchId, quantity, kind: input.kind, reference: input.reference ?? null, userId: input.userId ?? null },
    })

  if (input.quantity > 0) {
    let left = input.quantity
    const splits = input.batches?.length ? input.batches : await batchesFromPaper(tx, input)
    for (const split of splits) {
      const quantity = Math.min(split.quantity, left)
      if (quantity <= 0) break
      const existing = await tx.stockBatch.findUnique({
        where: {
          productId_branchId_batchNo: { productId: input.productId, branchId: input.branchId, batchNo: split.batchNo },
        },
        select: { id: true, expiresOn: true },
      })
      if (existing && existing.expiresOn !== split.expiresOn) {
        throw new ConflictError(
          `Batch ${split.batchNo} of ${product.name} is already in this shop with expiry ${existing.expiresOn}, not ${split.expiresOn}. Check the pack.`
        )
      }
      const batch = existing
        ? await tx.stockBatch.update({ where: { id: existing.id }, data: { quantity: { increment: quantity } } })
        : await tx.stockBatch.create({
            data: {
              productId: input.productId,
              branchId: input.branchId,
              batchNo: split.batchNo,
              expiresOn: split.expiresOn,
              quantity,
            },
          })
      await log(batch.id, quantity)
      left -= quantity
    }
    // Whatever is left has no batch named: it stays as stock with no batch.
    return
  }

  let need = -input.quantity
  const today = watDayKey()
  const batches = await tx.stockBatch.findMany({
    where: { productId: input.productId, branchId: input.branchId, quantity: { gt: 0 } },
    orderBy: [{ expiresOn: "asc" }, { batchNo: "asc" }],
    select: { id: true, batchNo: true, expiresOn: true, quantity: true },
  })
  const selling = input.kind === "SALE"
  const usable = selling ? batches.filter((batch) => !isExpired(batch.expiresOn, today)) : batches

  // The shelf has already moved, so it held this much more a moment ago.
  const shelf = await tx.inventory.findUnique({
    where: { productId_branchId: { productId: input.productId, branchId: input.branchId } },
    select: { quantity: true },
  })
  const heldBefore = (shelf?.quantity ?? 0) + need
  const inBatches = batches.reduce((sum, batch) => sum + batch.quantity, 0)
  const unbatched = Math.max(0, heldBefore - inBatches)

  if (selling) {
    const sellable = usable.reduce((sum, batch) => sum + batch.quantity, 0) + unbatched
    if (sellable < need) {
      const expired = batches.filter((batch) => isExpired(batch.expiresOn, today))
      throw new ConflictError(
        `Only ${sellable} of ${product.name} can be sold here: ${expired
          .map((batch) => `batch ${batch.batchNo} expired on ${batch.expiresOn}`)
          .join(", ")}. Take the expired packs off the shelf and send them back or count them out.`
      )
    }
  }

  for (const batch of usable) {
    if (need <= 0) break
    const take = Math.min(batch.quantity, need)
    // Guarded like drawStock: two tills cannot both empty the same batch.
    const { count } = await tx.stockBatch.updateMany({
      where: { id: batch.id, quantity: { gte: take } },
      data: { quantity: { decrement: take } },
    })
    if (count !== 1) {
      throw new ConflictError(`Batch ${batch.batchNo} of ${product.name} was just sold or moved by someone else. Try again.`)
    }
    await log(batch.id, -take)
    need -= take
  }
  // Anything still owed came off the stock with no batch.
}

/**
 * For stock coming back with no batch named, the batches it left in. Follows
 * the paper: a transfer comes back under its own transfer number, a send-back
 * to the supplier is undone under its own reference, and a customer return
 * leads to the invoice its sale was made on. From what left under that paper,
 * whatever has already come back under it is taken off, so the same packs can
 * never be put back twice. Soonest expiry first, the order the till drew them.
 *
 * Nothing found (stock that left before batches were kept, or a paper with no
 * batch history) means no batches, and the stock stays as having none.
 */
async function batchesFromPaper(tx: Tx, input: BatchMoveInput): Promise<BatchSplit[]> {
  if (!input.reference) return []
  let outRefs = [input.reference]
  let backRefs = [input.reference]
  if (input.kind === "RETURN_IN") {
    const claim = await tx.stockReturn.findUnique({ where: { returnNumber: input.reference }, select: { saleId: true } })
    if (claim?.saleId) {
      const [sale, claims] = await Promise.all([
        tx.sale.findUnique({ where: { id: claim.saleId }, select: { invoiceNumber: true } }),
        tx.stockReturn.findMany({ where: { saleId: claim.saleId }, select: { returnNumber: true } }),
      ])
      if (sale) {
        outRefs = [sale.invoiceNumber]
        // Every return on that sale, this one included: what came back on any
        // of them is no longer out.
        backRefs = claims.map((row) => row.returnNumber)
      }
    }
  }

  const moves = await tx.stockBatchMove.findMany({
    where: {
      reference: { in: [...new Set([...outRefs, ...backRefs])] },
      batch: { productId: input.productId },
    },
    select: { quantity: true, reference: true, batch: { select: { batchNo: true, expiresOn: true } } },
  })
  const open = new Map<string, BatchSplit>()
  for (const move of moves) {
    const key = move.batch.batchNo
    const row = open.get(key) ?? { batchNo: key, expiresOn: move.batch.expiresOn, quantity: 0 }
    if (move.quantity < 0 && outRefs.includes(move.reference ?? "")) row.quantity += -move.quantity
    if (move.quantity > 0 && backRefs.includes(move.reference ?? "")) row.quantity -= move.quantity
    open.set(key, row)
  }
  return [...open.values()]
    .filter((row) => row.quantity > 0)
    .sort((a, b) => a.expiresOn.localeCompare(b.expiresOn) || a.batchNo.localeCompare(b.batchNo))
}

/** How an item's shelf in one shop splits by batch, with what has no batch. */
export async function batchShelf(tx: Tx, productId: string, branchId: string) {
  const [shelf, batches] = await Promise.all([
    tx.inventory.findUnique({ where: { productId_branchId: { productId, branchId } }, select: { quantity: true } }),
    tx.stockBatch.findMany({
      where: { productId, branchId, quantity: { gt: 0 } },
      orderBy: [{ expiresOn: "asc" }, { batchNo: "asc" }],
    }),
  ])
  const quantity = shelf?.quantity ?? 0
  const inBatches = batches.reduce((sum, batch) => sum + batch.quantity, 0)
  return { quantity, batches, unbatched: quantity - inBatches }
}
