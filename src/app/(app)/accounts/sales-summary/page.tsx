import { redirect } from "next/navigation"
import { getSalesSummary, type SummaryColumn } from "@/app/actions/sales-summary"
import { PeriodPicker } from "@/components/period-picker"
import { PrintButton } from "@/components/print-button"
import { RowsDownload } from "@/components/table-download"
import { PageHeader } from "@/components/shared"
import { asReportRange, isWatDayKey, watDayKey } from "@/lib/lagos-day"
import { letterheadFromSettings } from "@/lib/letterhead"
import { getAppSettings } from "@/lib/settings"
import { Columns, Heading, periodLabel, Row, Statement, Total } from "../statement"

export const dynamic = "force-dynamic"

function pct(value: number) {
  return `${(Math.round(value * 100) / 100).toFixed(2)}%`
}

/** Every label used in any column, in the order of the biggest total first. */
function unionLabels(columns: SummaryColumn[], pick: (col: SummaryColumn) => Array<{ label: string; amount: number }>) {
  const totals = new Map<string, number>()
  for (const col of columns) for (const row of pick(col)) totals.set(row.label, (totals.get(row.label) ?? 0) + row.amount)
  return [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([label]) => label)
}

export default async function SalesSummaryPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; date?: string; from?: string }>
}) {
  const params = await searchParams
  const range = asReportRange(params.range)
  const date = params.date && isWatDayKey(params.date) ? params.date : watDayKey()
  const from = range === "custom" && params.from && isWatDayKey(params.from) ? params.from : undefined
  const [data, settings] = await Promise.all([getSalesSummary(range, date, from), getAppSettings()])
  if (!data) redirect("/dashboard")

  const company = letterheadFromSettings(settings).name
  const cols = data.total ? [...data.columns, data.total] : data.columns
  const labels = cols.map((col) => col.name)
  const span = labels.length + 1
  const period = periodLabel(data.from, data.to)
  const forWho = data.columns.length === 1 ? data.columns[0].name : "every shop"
  const v = (pick: (col: SummaryColumn) => number) => cols.map(pick)

  const payLabels = unionLabels(cols, (col) => col.payments)
  const catLabels = unionLabels(cols, (col) => col.byCategory.map((row) => ({ label: row.label, amount: row.revenue })))
  const payOf = (col: SummaryColumn, label: string) => col.payments.find((row) => row.label === label)?.amount ?? 0
  const catOf = (col: SummaryColumn, label: string) => col.byCategory.find((row) => row.label === label)
  const anyRefunds = cols.some((col) => col.refunds)
  const anyOther = cols.some((col) => col.settledOther)
  const anyDifference = cols.some((col) => col.otherDifference)

  // The same rows for Excel, laid out like the paper report.
  const sheet: Array<Array<string | number>> = [
    [company.toUpperCase()],
    [`SUMMARY SALES REPORT FOR ${forWho.toUpperCase()}`],
    [period.toUpperCase()],
    [],
    ["", ...labels],
    ["SALES (REVENUE)", ...v((col) => Math.round(col.revenue))],
    ["SALES RETURN", ...v((col) => -Math.round(col.returned))],
    ["TOTAL SALES VALUE", ...v((col) => Math.round(col.totalSales))],
    ["PAYMENT MODE:"],
    ...payLabels.map((label) => [label.toUpperCase(), ...cols.map((col) => Math.round(payOf(col, label)))]),
    ["TOTAL RECEIVED", ...v((col) => Math.round(col.received))],
    ...(anyRefunds ? [["LESS REFUNDS PAID OUT ON RETURNS", ...v((col) => -Math.round(col.refunds))]] : []),
    ...(anyOther ? [["RETURNED AS STORE CREDIT AND OTHER", ...v((col) => Math.round(col.settledOther))]] : []),
    ["CREDIT SALES VALUE (STILL OWED)", ...v((col) => Math.round(col.stillOwed))],
    [],
    ["REVENUE BY CATEGORY"],
    ...catLabels.map((label) => [label.toUpperCase(), ...cols.map((col) => Math.round(catOf(col, label)?.revenue ?? 0))]),
    ...(anyDifference ? [["TAX AND INVOICE DIFFERENCES", ...v((col) => Math.round(col.otherDifference))]] : []),
    ["TOTAL", ...v((col) => Math.round(col.totalSales))],
    ["COST OF SALES"],
    ...catLabels.map((label) => [label.toUpperCase(), ...cols.map((col) => -Math.round(catOf(col, label)?.cost ?? 0))]),
    ["TOTAL COST OF SALES", ...v((col) => -Math.round(col.cost))],
    [],
    ["GROSS PROFIT (VALUE)", ...v((col) => Math.round(col.gross))],
    ["GROSS PROFIT (MARGIN)", ...cols.map((col) => pct(col.margin))],
  ]

  return (
    <div className="space-y-6">
      <PageHeader
        title="Sales summary"
        backHref="/accounts"
        description="The month-end summary sales report, one column per shop: sales less returns, how it was paid, what is still owed, and revenue, cost and gross profit by category. The same figures as Profit & loss."
        actions={
          <>
            <RowsDownload filename={`sales-summary-${data.from}-${data.to}`} rows={sheet} />
            <PrintButton label="Print / Save PDF" />
          </>
        }
      />
      <div className="print:hidden">
        <PeriodPicker range={range} from={data.from} date={data.to} />
      </div>

      <div className="text-center">
        <p className="text-sm font-semibold uppercase tracking-wide">{company}</p>
        <p className="text-sm font-semibold uppercase">Summary sales report for {forWho}</p>
        <p className="text-xs uppercase text-muted-foreground">{period}</p>
      </div>

      {data.columns.length === 0 ? (
        <p className="rounded-lg border border-border px-4 py-6 text-center text-sm text-muted-foreground">No sales in this period.</p>
      ) : (
        <Statement
          title="Summary sales report"
          term="Sales and gross profit"
          description="Amounts in brackets come off. Payments are what came in on this period's invoices up to today; credit sales are what is still owed on them today."
        >
          <Columns labels={labels} />
          <tbody>
            <Row label="Sales (revenue)" hint="Every completed invoice in the period, as written." href="/sales" values={v((col) => col.revenue)} />
            <Row indent label="Sales return" hint="Goods brought back for a refund or a credit note." href="/returns" values={v((col) => -col.returned)} />
            <Row strong label="Total sales value" values={v((col) => col.totalSales)} />

            <Heading span={span}>Payment mode</Heading>
            {payLabels.map((label) => (
              <Row key={label} indent label={label} values={cols.map((col) => payOf(col, label))} />
            ))}
            <Row strong label="Total received" values={v((col) => col.received)} />
            {anyRefunds ? <Row indent label="Less refunds paid out on returns" values={v((col) => -col.refunds)} /> : null}
            {anyOther ? (
              <Row
                indent
                label="Returned as store credit, and other"
                hint="Value of goods brought back that went to the customer as a credit note instead of money."
                values={v((col) => col.settledOther)}
              />
            ) : null}
            <Row strong label="Credit sales value (still owed today)" href="/customers" values={v((col) => col.stillOwed)} />

            <Heading span={span}>Revenue by category</Heading>
            {catLabels.map((label) => (
              <Row key={label} indent label={label} values={cols.map((col) => catOf(col, label)?.revenue ?? 0)} />
            ))}
            {anyDifference ? (
              <Row indent label="Tax and invoice differences" hint="Tax, and invoices whose lines and total disagree (listed on Profit)." href="/profits" values={v((col) => col.otherDifference)} />
            ) : null}
            <Row strong label="Total" values={v((col) => col.totalSales)} />

            <Heading span={span}>Cost of sales</Heading>
            {catLabels.map((label) => (
              <Row key={label} indent label={label} values={cols.map((col) => -(catOf(col, label)?.cost ?? 0))} />
            ))}
            <Row strong label="Total cost of sales" values={v((col) => -col.cost)} />

            <Total label="Gross profit (value)" values={v((col) => col.gross)} />
            <Row strong label="Gross profit (margin)" values={cols.map((col) => pct(col.margin))} />
          </tbody>
        </Statement>
      )}
    </div>
  )
}
