import type { Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { ConflictError } from "@/lib/concurrency"

type Tx = Prisma.TransactionClient

/** Written once per cancelled dealer invoice, so its lines are never moved twice. */
const MARK = "DealerBillCancelled"

/**
 * A dealer's invoice was cancelled. Cancelling puts its goods back on our
 * shelf, so on the hand-over they read as come back, not billed. Before this
 * the hand-over kept them as billed and the Dealers page went on showing the
 * cancelled invoice as owed.
 */
export async function undoDealerBill(
  tx: Tx,
  sale: { id: string; invoiceNumber: string; consignmentId: string | null; branchId: string },
  userId: string | null
) {
  if (!sale.consignmentId) return
  const done = await tx.auditLog.findFirst({ where: { entityType: MARK, entityId: sale.invoiceNumber }, select: { id: true } })
  if (done) return
  const [items, lines] = await Promise.all([
    tx.saleItem.findMany({ where: { saleId: sale.id }, select: { productId: true, imeiId: true, quantity: true } }),
    tx.consignmentLine.findMany({
      where: { consignmentId: sale.consignmentId },
      select: { id: true, productId: true, imeiId: true, returnedQty: true, billedQty: true },
      orderBy: { createdAt: "asc" },
    }),
  ])
  const moved: Array<{ lineId: string; quantity: number }> = []
  for (const item of items) {
    let left = item.imeiId ? 1 : item.quantity
    const matches = lines.filter((line) =>
      item.imeiId ? line.imeiId === item.imeiId : !line.imeiId && line.productId === item.productId
    )
    for (const line of matches) {
      if (left <= 0) break
      const take = Math.min(left, line.billedQty)
      if (take <= 0) continue
      const { count } = await tx.consignmentLine.updateMany({
        where: { id: line.id, returnedQty: line.returnedQty, billedQty: line.billedQty },
        data: { billedQty: line.billedQty - take, returnedQty: line.returnedQty + take },
      })
      if (count !== 1) throw new ConflictError("Someone else just updated this hand-over. Try again.")
      line.billedQty -= take
      line.returnedQty += take
      left -= take
      moved.push({ lineId: line.id, quantity: take })
    }
  }
  await tx.auditLog.create({
    data: {
      userId,
      action: "UPDATE",
      entityType: MARK,
      entityId: sale.invoiceNumber,
      newValue: JSON.stringify({ note: `${sale.invoiceNumber} was cancelled: its goods read as back with us on the hand-over.`, moved }),
      branchId: sale.branchId,
    },
  })
}

/** Put right hand-overs whose dealer invoice was cancelled before the above. */
export async function healCancelledDealerBills() {
  const cancelled = await prisma.sale.findMany({
    where: { consignmentId: { not: null }, status: "CANCELLED" },
    select: { id: true, invoiceNumber: true, consignmentId: true, branchId: true },
  })
  if (!cancelled.length) return
  const marked = new Set(
    (
      await prisma.auditLog.findMany({
        where: { entityType: MARK, entityId: { in: cancelled.map((sale) => sale.invoiceNumber) } },
        select: { entityId: true },
      })
    ).map((row) => row.entityId)
  )
  for (const sale of cancelled) {
    if (marked.has(sale.invoiceNumber)) continue
    await prisma.$transaction((tx) => undoDealerBill(tx, sale, null))
  }
}
