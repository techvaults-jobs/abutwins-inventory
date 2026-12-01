import type { Prisma, PrismaClient } from "@prisma/client"
import { money } from "@/lib/utils"

type Db = PrismaClient | Prisma.TransactionClient

/** A finished return or exchange on a sale, as Sales and the invoice show it. */
export type SaleComeback = {
  number: string
  /** exchange: swapped for another unit · refund · credit: a credit note · restock: back on the shelf, nothing given back */
  kind: "exchange" | "refund" | "credit" | "restock" | "other"
  when: string
  item: string
  imei: string | null
  /** What the item that came back was worth. */
  value: number
  /** On an exchange: what was given out instead. */
  replacement: string | null
  replacementValue: number | null
  /** On an exchange: given out − came back. Positive: the buyer pays the difference; negative: we owe them. */
  difference: number | null
}

/**
 * Finished returns and exchanges on these sales, oldest first. An exchange
 * keeps the original invoice, so without this the invoice gave no sign that
 * the phone on it had been swapped, or what the swap left to pay.
 */
export async function saleComebacks(db: Db, saleIds: string[]) {
  const out = new Map<string, SaleComeback[]>()
  if (saleIds.length === 0) return out
  const rows = await db.stockReturn.findMany({
    where: { saleId: { in: saleIds }, status: "COMPLETED" },
    select: {
      saleId: true,
      returnNumber: true,
      outcome: true,
      notes: true,
      returnValue: true,
      refundAmount: true,
      replacementValue: true,
      balanceAmount: true,
      completedAt: true,
      createdAt: true,
      imei: { select: { imei1: true, product: { select: { name: true } } } },
      saleItem: { select: { product: { select: { name: true } } } },
      replacementImei: { select: { imei1: true, product: { select: { name: true } } } },
    },
    orderBy: { createdAt: "asc" },
  })
  for (const row of rows) {
    if (!row.saleId) continue
    const list = out.get(row.saleId) ?? []
    list.push({
      number: row.returnNumber,
      kind:
        row.outcome === "REPLACEMENT"
          ? "exchange"
          : row.outcome === "CREDIT_NOTE" && row.notes?.startsWith("Put back on the shelf")
            ? "restock"
            : row.outcome === "REFUND"
              ? "refund"
              : row.outcome === "CREDIT_NOTE"
                ? "credit"
                : "other",
      when: (row.completedAt ?? row.createdAt).toISOString(),
      item: row.imei?.product.name ?? row.saleItem?.product.name ?? "Item",
      imei: row.imei?.imei1 ?? null,
      value: money(row.returnValue) || money(row.refundAmount),
      replacement: row.replacementImei ? `${row.replacementImei.product.name} · ${row.replacementImei.imei1}` : null,
      replacementValue: row.replacementValue != null ? money(row.replacementValue) : null,
      difference: row.balanceAmount != null ? money(row.balanceAmount) : null,
    })
    out.set(row.saleId, list)
  }
  return out
}
