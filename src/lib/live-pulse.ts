import { prisma } from "@/lib/prisma"

/**
 * A short fingerprint of the shop's records. It changes the moment anything
 * that a screen shows is saved anywhere: a sale at another till, a payment, a
 * return or exchange applied, a swap settled, stock moved, a customer's
 * balance changed, an expense, a transfer.
 *
 * Every open screen hears it every few seconds (on the alerts poll it already
 * makes) and redraws only when it changes, so figures follow the shop in
 * seconds without re-drawing busy screens when nothing happened.
 *
 * Left out on purpose: records written just by looking at the app (Who did
 * what, alerts, sign-ins, the offline tills' heartbeats). Counting them would
 * make every screen redraw itself because someone opened a page.
 *
 * Each table adds its newest change time and its row count; the count catches
 * a record removed. These tables are a few thousand rows each, so this is one
 * quick query.
 */
const WATCHED: Array<{ table: string; stamp: string }> = [
  { table: "Sale", stamp: "updatedAt" },
  { table: "Payment", stamp: "paidAt" },
  { table: "StockReturn", stamp: "updatedAt" },
  { table: "Swap", stamp: "updatedAt" },
  { table: "Repair", stamp: "updatedAt" },
  { table: "Customer", stamp: "updatedAt" },
  { table: "LedgerEntry", stamp: "createdAt" },
  { table: "FinanceEntry", stamp: "createdAt" },
  { table: "Expense", stamp: "updatedAt" },
  { table: "CashDeposit", stamp: "createdAt" },
  { table: "ImeiRecord", stamp: "updatedAt" },
  { table: "Inventory", stamp: "updatedAt" },
  { table: "StockMovement", stamp: "createdAt" },
  { table: "StockTransfer", stamp: "updatedAt" },
  { table: "Purchase", stamp: "updatedAt" },
  { table: "Product", stamp: "updatedAt" },
  { table: "Supplier", stamp: "updatedAt" },
  { table: "Approval", stamp: "requestedAt" },
  { table: "PriceRequest", stamp: "updatedAt" },
  { table: "DayClose", stamp: "createdAt" },
  { table: "IncomingLot", stamp: "updatedAt" },
  { table: "BankAccount", stamp: "updatedAt" },
  { table: "Setting", stamp: "updatedAt" },
]

// Table and column names are fixed above, never from a request, so building
// the statement from them is safe.
const PULSE_SQL = `select concat_ws('|', ${WATCHED.map(
  ({ table, stamp }) =>
    `(select concat(coalesce(extract(epoch from max("${stamp}"))::text, '0'), ':', count(*)) from "${table}")`
).join(", ")}) as pulse`

let warned = false

export async function dataPulse(): Promise<string> {
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ pulse: string }>>(PULSE_SQL)
    return shortHash(rows[0]?.pulse ?? "")
  } catch (error) {
    // A table without the column (an older database) must not stop alerts.
    // Fall back to the core tables only.
    if (!warned) {
      warned = true
      console.warn("Live pulse fell back to core tables:", error)
    }
    const rows = await prisma.$queryRawUnsafe<Array<{ pulse: string }>>(
      `select concat_ws('|',
        (select concat(coalesce(extract(epoch from max("updatedAt"))::text,'0'), ':', count(*)) from "Sale"),
        (select concat(coalesce(extract(epoch from max("updatedAt"))::text,'0'), ':', count(*)) from "StockReturn"),
        (select concat(coalesce(extract(epoch from max("updatedAt"))::text,'0'), ':', count(*)) from "Customer"),
        (select concat(coalesce(extract(epoch from max("createdAt"))::text,'0'), ':', count(*)) from "FinanceEntry")
      ) as pulse`
    )
    return shortHash(rows[0]?.pulse ?? "")
  }
}

/** FNV-1a: a short, stable label for the fingerprint. Not for security. */
function shortHash(text: string) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}
