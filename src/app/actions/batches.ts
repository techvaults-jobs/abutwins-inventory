"use server"

import { prisma } from "@/lib/prisma"
import { can } from "@/lib/permissions"
import { scopedBranchId } from "@/lib/rbac"
import { requireUser } from "@/lib/session"
import { daysToExpiry } from "@/lib/batches"
import { watDayKey } from "@/lib/lagos-day"

export type BatchRow = {
  id: string
  batchNo: string
  expiresOn: string
  days: number
  quantity: number
  product: { id: string; name: string; sku: string }
  branch: { id: string; name: string }
}

export type UnbatchedRow = {
  product: { id: string; name: string; sku: string }
  branch: { id: string; name: string }
  quantity: number
}

/** Who may look, and which shop they are held to (undefined = every shop). */
async function batchViewer(user: Awaited<ReturnType<typeof requireUser>>) {
  if (!(await can(user.role, "view.inventory"))) return null
  return { user, branchId: await scopedBranchId(user.role, user.branchId) }
}

/**
 * Every batch still on a shelf, soonest expiry first, and the stock of
 * expiry-tracked items that has no batch recorded. The gap is shown as it is,
 * never spread over batches by guesswork.
 */
export async function getBatchOverview() {
  const viewer = await batchViewer(await requireUser())
  if (!viewer) return { error: "You are not allowed to see shop stock." as const }
  const where = viewer.branchId ? { branchId: viewer.branchId } : {}

  const [batches, shelves] = await Promise.all([
    prisma.stockBatch.findMany({
      where: { ...where, quantity: { gt: 0 } },
      orderBy: [{ expiresOn: "asc" }, { batchNo: "asc" }],
      include: {
        product: { select: { id: true, name: true, sku: true } },
        branch: { select: { id: true, name: true } },
      },
    }),
    prisma.inventory.findMany({
      where: { ...where, quantity: { gt: 0 }, product: { tracksExpiry: true } },
      include: {
        product: { select: { id: true, name: true, sku: true } },
        branch: { select: { id: true, name: true } },
      },
    }),
  ])

  const today = watDayKey()
  const rows: BatchRow[] = batches.map((batch) => ({
    id: batch.id,
    batchNo: batch.batchNo,
    expiresOn: batch.expiresOn,
    days: daysToExpiry(batch.expiresOn, today),
    quantity: batch.quantity,
    product: batch.product,
    branch: batch.branch,
  }))

  const inBatches = new Map<string, number>()
  for (const batch of batches) {
    const key = `${batch.productId}:${batch.branchId}`
    inBatches.set(key, (inBatches.get(key) ?? 0) + batch.quantity)
  }
  const unbatched: UnbatchedRow[] = shelves
    .map((shelf) => ({
      product: shelf.product,
      branch: shelf.branch,
      quantity: shelf.quantity - (inBatches.get(`${shelf.productId}:${shelf.branchId}`) ?? 0),
    }))
    .filter((row) => row.quantity !== 0)

  const tracked = await prisma.product.count({ where: { tracksExpiry: true } })
  return { rows, unbatched, tracked, today }
}

/**
 * A recall: every shop holding a batch now, and every sale, return or move it
 * went out on. Matches the batch number as printed, any case.
 */
export async function findBatch(batchNo: string) {
  const viewer = await batchViewer(await requireUser())
  if (!viewer) return { error: "You are not allowed to see shop stock." as const }
  const wanted = batchNo.trim().toUpperCase()
  if (!wanted) return { batches: [] }

  const batches = await prisma.stockBatch.findMany({
    where: { batchNo: wanted, ...(viewer.branchId ? { branchId: viewer.branchId } : {}) },
    orderBy: [{ branch: { name: "asc" } }],
    include: {
      product: { select: { id: true, name: true, sku: true } },
      branch: { select: { id: true, name: true } },
      moves: { orderBy: { createdAt: "desc" }, take: 200 },
    },
  })
  return {
    batches: batches.map((batch) => ({
      id: batch.id,
      batchNo: batch.batchNo,
      expiresOn: batch.expiresOn,
      quantity: batch.quantity,
      product: batch.product,
      branch: batch.branch,
      moves: batch.moves.map((move) => ({
        id: move.id,
        kind: move.kind,
        quantity: move.quantity,
        reference: move.reference,
        at: move.createdAt.toISOString(),
      })),
    })),
  }
}
