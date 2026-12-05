"use client"

import { useMemo, useState } from "react"
import { formatCurrency, formatDate } from "@/lib/utils"
import type { ReportReturnLine } from "@/app/actions/finance"
import type { ReportsPack } from "@/lib/reports-pack"
import { Figure, ReturnList, returnGroups, sumValue } from "./shop-sales-detail"
import { PickFigure } from "./received-breakdown"

/*
  The client: a return taken today on a sale from three days ago "should not
  affect today's sales ... it should go back and reduce that earlier day's
  sales. And the same thing should replicate itself ... in a summarized
  version under the report. And if I need to see what sums up to that report,
  that is when I will have to click it." The Returns figure is the refunds and
  credit notes on the period's own invoices, whenever they were taken back.
  This opens the returns behind it, and, apart, the returns taken back in the
  period on older invoices, which lowered those older days instead.
*/

type View = "counted" | "elsewhere"

const monthKey = (iso: string) => iso.slice(0, 7)

/** A return lowers sales, so it shows with a minus, except nothing at all. */
export const less = (value: number) => (value > 0.005 ? `−${formatCurrency(value)}` : formatCurrency(0))

function monthLabel(key: string) {
  const [year, month] = key.split("-").map(Number)
  return new Date(Date.UTC(year, month - 1, 15)).toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })
}

/** Returns on older invoices, by the month the invoice was made, newest first. */
function byInvoiceMonth(rows: ReportReturnLine[]) {
  const months = new Map<string, { key: string; label: string; rows: ReportReturnLine[] }>()
  for (const row of rows) {
    const key = row.saleDate ? monthKey(row.saleDate) : "none"
    const entry = months.get(key) ?? { key, label: row.saleDate ? `Invoices from ${monthLabel(key)}` : "On no invoice", rows: [] }
    entry.rows.push(row)
    months.set(key, entry)
  }
  return [...months.values()].sort((a, b) => (a.key === "none" ? 1 : b.key === "none" ? -1 : b.key.localeCompare(a.key)))
}

export function returnsRows(pack: ReportsPack, lines: ReportReturnLine[]): Array<Array<string | number>> {
  const counted = lines.filter((row) => row.counted)
  const elsewhere = lines.filter((row) => !row.counted)
  const header = ["Return", "Taken back", "Invoice", "Invoice date", "Customer", "Item", "IMEI / serial", "Refund or credit note", "Value"]
  const row = (line: ReportReturnLine) => [
    line.returnNumber,
    formatDate(line.completedAt),
    line.invoice ?? "Not linked to a sale",
    line.saleDate ? formatDate(line.saleDate) : "",
    line.customer,
    line.items > 1 ? `${line.item} x ${line.items}` : line.item,
    line.unit,
    line.outcome === "CREDIT_NOTE" ? "Credit note" : "Refund",
    line.value,
  ]
  return [
    ["Sales returns", pack.periodLabel],
    [pack.scope],
    [],
    ["Returns on this period's invoices (in this period's figure)", pack.totals.salesReturns],
    ...returnGroups(counted).map((group) => [`   ${group.label}`, sumValue(group.rows)]),
    ["Taken back in this period on older invoices (lowers those days, not this period)", sumValue(elsewhere)],
    ...byInvoiceMonth(elsewhere).map((month) => [`   ${month.label}`, sumValue(month.rows)]),
    [],
    ["Returns on this period's invoices"],
    header,
    ...counted.map(row),
    ["Subtotal", "", "", "", "", "", "", "", sumValue(counted)],
    [],
    ["Taken back in this period on older invoices"],
    header,
    ...elsewhere.map(row),
    ["Subtotal", "", "", "", "", "", "", "", sumValue(elsewhere)],
  ]
}

export function ReturnsBreakdown({ pack, lines }: { pack: ReportsPack; lines: ReportReturnLine[] }) {
  const [view, setView] = useState<View>("counted")
  const counted = useMemo(() => lines.filter((row) => row.counted), [lines])
  const elsewhere = useMemo(() => lines.filter((row) => !row.counted), [lines])
  const groups = useMemo(() => (view === "counted" ? returnGroups(counted) : byInvoiceMonth(elsewhere)), [view, counted, elsewhere])
  const shown = view === "counted" ? counted : elsewhere
  const all = pack.byShop.length > 1
  const n = (count: number) => `${count} return${count === 1 ? "" : "s"}`

  return (
    <div className="space-y-4 p-4">
      <div className="grid gap-2 sm:grid-cols-3">
        <PickFigure
          active={view === "counted"}
          onClick={() => setView("counted")}
          label="Returns on this period's invoices"
          value={less(pack.totals.salesReturns)}
          hint={`${n(counted.length)} · lowers this period's sales, whenever it was taken back`}
        />
        <PickFigure
          active={view === "elsewhere"}
          onClick={() => setView("elsewhere")}
          label="Taken back now on older invoices"
          value={formatCurrency(sumValue(elsewhere))}
          hint={`${n(elsewhere.length)} · lowers the day each invoice was made, not this period`}
        />
        <dl>
          <Figure
            label="Actual sales"
            value={formatCurrency(pack.totals.revenue - pack.totals.salesReturns)}
            hint={`Total sales ${formatCurrency(pack.totals.revenue)} less ${formatCurrency(pack.totals.salesReturns)} returns`}
          />
        </dl>
      </div>

      <p className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        A return counts on the day its invoice was made, the same as Sales. One taken back today on a sale from an earlier day lowers that
        earlier day&apos;s sales, not today&apos;s.
      </p>

      <section className="overflow-hidden rounded-lg border border-border" aria-labelledby="returns-breakdown-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2">
          <h3 id="returns-breakdown-heading" className="text-sm font-semibold">
            {view === "counted" ? `The returns behind ${less(pack.totals.salesReturns)}` : "Taken back in this period on older invoices"}
          </h3>
          <span className="text-xs text-muted-foreground">{n(shown.length)}</span>
        </div>
        {groups.length ? (
          <dl className="divide-y divide-border text-sm">
            {groups.map((group) => (
              <div key={group.key} className="flex items-baseline justify-between gap-3 px-3 py-2">
                <dt>
                  {group.label}
                  <span className="ml-1.5 text-xs text-muted-foreground">{n(group.rows.length)}</span>
                </dt>
                <dd className={`font-semibold tabular-nums ${view === "counted" ? "text-warning" : "text-muted-foreground"}`}>
                  −{formatCurrency(sumValue(group.rows))}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="px-3 py-4 text-sm text-muted-foreground">
            {view === "counted" ? "No refund or credit note on this period's invoices." : "No return on an older invoice was taken back in this period."}
          </p>
        )}
        {shown.length ? <ReturnList rows={shown} all={all} byShop={pack.byShop} /> : null}
      </section>
    </div>
  )
}
