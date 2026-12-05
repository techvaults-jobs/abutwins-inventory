"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ShopTag, TableEmpty } from "@/components/shared"
import { TablePager, usePagedRows } from "@/components/table-pager"
import { formatCurrency, formatDate } from "@/lib/utils"
import type { ReceiptLine } from "@/lib/receipts"
import type { ReportsPack } from "@/lib/reports-pack"
import { Figure } from "./shop-sales-detail"

/*
  The client: "I want to see the payment received for the purpose of that
  period, and I also want to see the payment received during this period but
  was not made for that particular invoice ... they came in late for a
  particular invoice." Payments received is money by the day it came in; this
  splits it into money for the period's own invoices and late payments on
  invoices from before it, and says which month each late payment's invoice
  was from.
*/

type Bucket = ReceiptLine["bucket"]

const METHOD: Record<ReceiptLine["method"], string> = { CASH: "Cash", TRANSFER: "Transfer", POS: "POS" }

const monthKey = (iso: string) => iso.slice(0, 7)

function monthLabel(key: string) {
  const [year, month] = key.split("-").map(Number)
  return new Date(Date.UTC(year, month - 1, 15)).toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })
}

/** Late payments grouped by the month their invoice was made, newest month first. */
export function lateByMonth(lines: ReceiptLine[]) {
  const months = new Map<string, { key: string; label: string; count: number; amount: number }>()
  for (const line of lines) {
    if (line.bucket !== "earlier") continue
    const key = line.saleDate ? monthKey(line.saleDate) : "none"
    const entry = months.get(key) ?? {
      key,
      label: line.saleDate ? `Invoices from ${monthLabel(key)}` : "Paid on the account, on no invoice",
      count: 0,
      amount: 0,
    }
    entry.count += 1
    entry.amount += line.amount
    months.set(key, entry)
  }
  return [...months.values()].sort((a, b) => (a.key === "none" ? 1 : b.key === "none" ? -1 : b.key.localeCompare(a.key)))
}

export function receivedRows(pack: ReportsPack, lines: ReceiptLine[]): Array<Array<string | number>> {
  const header = ["Paid on", "Invoice", "Invoice date", "Customer", "Shop", "Method", "Amount"]
  const row = (line: ReceiptLine) => [
    formatDate(line.paidAt),
    line.invoice ?? line.note ?? "",
    line.saleDate ? formatDate(line.saleDate) : "",
    line.customer,
    line.shop,
    METHOD[line.method],
    line.amount,
  ]
  const forPeriod = lines.filter((line) => line.bucket === "forPeriod")
  const earlier = lines.filter((line) => line.bucket === "earlier")
  const paidAfter = pack.receipts.paidAfter
  return [
    ["Payments received", pack.periodLabel],
    [pack.scope],
    [],
    ["For this period's invoices", pack.receipts.onPeriodSales],
    ["Late payments on earlier invoices", pack.receipts.debtsCollected],
    ...lateByMonth(lines).map((month) => [`   ${month.label}`, month.amount]),
    ["Total payments received", pack.totals.collected],
    ...(paidAfter && paidAfter.amount > 0
      ? [["Paid after this period ended, on this period's invoices (not in this total)", paidAfter.amount]]
      : []),
    [],
    ["For this period's invoices"],
    header,
    ...forPeriod.map(row),
    ["Subtotal", "", "", "", "", "", pack.receipts.onPeriodSales],
    [],
    ["Late payments on earlier invoices"],
    header,
    ...earlier.map(row),
    ["Subtotal", "", "", "", "", "", pack.receipts.debtsCollected],
  ]
}

export function ReceivedBreakdown({ pack, lines }: { pack: ReportsPack; lines: ReceiptLine[] }) {
  const [bucket, setBucket] = useState<Bucket>("forPeriod")
  const forPeriod = useMemo(() => lines.filter((line) => line.bucket === "forPeriod"), [lines])
  const earlier = useMemo(() => lines.filter((line) => line.bucket === "earlier"), [lines])
  const months = useMemo(() => lateByMonth(lines), [lines])
  const shown = bucket === "forPeriod" ? forPeriod : earlier
  const pager = usePagedRows(shown, bucket)
  const paidAfter = pack.receipts.paidAfter

  return (
    <div className="space-y-4 p-4">
      <div className="grid gap-2 sm:grid-cols-3">
        <PickFigure
          active={bucket === "forPeriod"}
          onClick={() => setBucket("forPeriod")}
          label="For this period's invoices"
          value={formatCurrency(pack.receipts.onPeriodSales)}
          hint={`${forPeriod.length} payment${forPeriod.length === 1 ? "" : "s"} on invoices made in this period`}
        />
        <PickFigure
          active={bucket === "earlier"}
          onClick={() => setBucket("earlier")}
          label="Late payments on earlier invoices"
          value={formatCurrency(pack.receipts.debtsCollected)}
          hint={`${earlier.length} payment${earlier.length === 1 ? "" : "s"} that came in now for invoices made before this period`}
        />
        <dl>
          <Figure
            label="Total payments received"
            value={formatCurrency(pack.totals.collected)}
            hint="All money that came in during this period"
          />
        </dl>
      </div>

      {paidAfter && paidAfter.amount > 0 ? (
        <p className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          A further <span className="font-semibold text-foreground">{formatCurrency(paidAfter.amount)}</span> was paid on this period&apos;s
          invoices after the period ended ({paidAfter.count} payment{paidAfter.count === 1 ? "" : "s"}). It counts in the period the money
          came in, as a late payment there, so it is not in this total.
        </p>
      ) : null}

      {bucket === "earlier" && months.length ? (
        <section className="overflow-hidden rounded-lg border border-border" aria-labelledby="late-months-heading">
          <h3 id="late-months-heading" className="border-b border-border bg-muted/40 px-3 py-2 text-sm font-semibold">
            Which invoices the late payments were for
          </h3>
          <dl className="divide-y divide-border text-sm">
            {months.map((month) => (
              <div key={month.key} className="flex items-baseline justify-between gap-3 px-3 py-2">
                <dt>
                  {month.label}
                  <span className="ml-1.5 text-xs text-muted-foreground">
                    {month.count} payment{month.count === 1 ? "" : "s"}
                  </span>
                </dt>
                <dd className="font-semibold tabular-nums text-success">{formatCurrency(month.amount)}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="data-table">
          <caption className="border-b border-border px-3 py-2 text-left text-sm font-semibold">
            {bucket === "forPeriod" ? "Money for this period's invoices" : "Late payments on earlier invoices"}
          </caption>
          <thead>
            <tr>
              <th>Paid on</th>
              <th>Invoice</th>
              <th>Invoice date</th>
              <th>Customer</th>
              <th>Shop</th>
              <th>Method</th>
              <th className="text-right">Amount</th>
            </tr>
          </thead>
          <tbody>
            {pager.pageRows.map((line) => (
              <tr key={line.id}>
                <td className="whitespace-nowrap text-muted-foreground">{formatDate(line.paidAt)}</td>
                <td>
                  {line.saleId && line.invoice ? (
                    <Link href={`/sales/${line.saleId}`} className="font-medium text-primary hover:underline">
                      {line.invoice}
                    </Link>
                  ) : (
                    <span className="text-xs text-muted-foreground">{line.note}</span>
                  )}
                </td>
                <td className="whitespace-nowrap text-muted-foreground">{line.saleDate ? formatDate(line.saleDate) : "—"}</td>
                <td>{line.customer}</td>
                <td>
                  <ShopTag>{line.shop}</ShopTag>
                </td>
                <td className="text-muted-foreground">{METHOD[line.method]}</td>
                <td className="text-right num font-semibold text-success">{formatCurrency(line.amount)}</td>
              </tr>
            ))}
            {shown.length === 0 ? (
              <TableEmpty colSpan={7}>
                {bucket === "forPeriod" ? "No money came in for this period's invoices." : "No late payment came in during this period."}
              </TableEmpty>
            ) : null}
          </tbody>
        </table>
      </div>
      <TablePager
        page={pager.page}
        pageCount={pager.pageCount}
        pageSize={pager.pageSize}
        total={pager.total}
        start={pager.start}
        end={pager.end}
        onPageChange={pager.setPage}
        onPageSizeChange={pager.setPageSize}
        noun="payments"
      />
    </div>
  )
}

/** A figure that is also the switch to its list. */
export function PickFigure({
  active,
  onClick,
  label,
  value,
  hint,
}: {
  active: boolean
  onClick: () => void
  label: string
  value: string
  hint: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
        active ? "border-primary bg-primary/5 ring-1 ring-primary" : "border-border bg-muted/30 hover:bg-muted/60"
      }`}
    >
      <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className="mt-0.5 block text-lg font-bold tabular-nums">{value}</span>
      <span className="block text-[11px] text-muted-foreground">{hint}</span>
      <span className="mt-1 block text-[11px] font-semibold text-primary">{active ? "Showing below" : "Tap to see the list"}</span>
    </button>
  )
}
