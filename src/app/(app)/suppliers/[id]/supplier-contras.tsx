import Link from "next/link"
import type { ContraRow } from "@/app/actions/contra"
import { formatCurrency, formatDate } from "@/lib/utils"

/**
 * Contras on the supplier's page: bills of theirs paid with what they owed us
 * as a customer. Made, and undone, on the customer's page.
 */
export function SupplierContras({ rows }: { rows: ContraRow[] }) {
  if (!rows.length) return null
  return (
    <div className="surface-card mt-4 p-5">
      <h3 className="font-semibold">Paid by contra</h3>
      <p className="mb-3 text-sm text-muted-foreground">
        Bills paid with what this person owed us as a customer. No money left the till or the bank for these.
      </p>
      <ul className="space-y-3 text-sm">
        {rows.map((row) => (
          <li key={row.id} className={row.undoneAt ? "text-muted-foreground line-through decoration-1" : undefined}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span>
                <span className="font-mono text-xs">{row.reference}</span> · {formatDate(row.at)} · customer{" "}
                <Link href={`/customers/${row.customerId}`} className="text-primary hover:underline">
                  {row.customerName}
                </Link>{" "}
                · {row.bills.join(", ")}
              </span>
              <span className="font-semibold tabular-nums">{formatCurrency(row.amount)}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              {row.shop} · by {row.by}
              {row.undoneAt ? ` · undone ${formatDate(row.undoneAt)}: ${row.undoReason}` : ""}
            </p>
          </li>
        ))}
      </ul>
    </div>
  )
}
