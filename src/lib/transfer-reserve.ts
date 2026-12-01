import type { PrismaClient } from "@prisma/client"

/**
 * Pieces (items with no number) already promised to another shop on a
 * transfer that is still waiting for an answer.
 *
 * A transfer leaves its stock on the sending shelf until the other shop
 * accepts, so the shelf figure still counts them. Selling or handing them out
 * meanwhile used to go through, and the accept then failed for want of stock.
 * Phones are held back by their numbers (reservedTransferImeiSet); this is the
 * same promise for pieces, so what may leave a shelf is its figure less this.
 */
export async function reservedPiecesOnTransfer(
  db: Pick<PrismaClient, "transferItem">,
  fromBranchId: string,
  productIds: string[]
) {
  if (!productIds.length) return new Map<string, number>()
  const rows = await db.transferItem.groupBy({
    by: ["productId"],
    where: {
      productId: { in: productIds },
      product: { tracking: "NONE" },
      transfer: { fromBranchId, status: "PENDING" },
    },
    _sum: { quantity: true },
  })
  return new Map(rows.map((row) => [row.productId, row._sum.quantity ?? 0]))
}
