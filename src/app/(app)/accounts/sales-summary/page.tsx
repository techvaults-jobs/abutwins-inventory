import { redirect } from "next/navigation"
import { getSalesSummary, type MoneyChannel, type SummaryColumn } from "@/app/actions/sales-summary"
import { LedgerStatement, type LedgerLine } from "@/components/ledger-statement"
import { PeriodPicker } from "@/components/period-picker"
import { PrintButton } from "@/components/print-button"
import { RowsDownload } from "@/components/table-download"
import { PageHeader, StatCard } from "@/components/shared"
import { asReportRange, isWatDayKey, watDayKey } from "@/lib/lagos-day"
import { letterheadFromSettings } from "@/lib/letterhead"
import { getAppSettings } from "@/lib/settings"
import { formatCurrency } from "@/lib/utils"
import { periodLabel } from "../statement"

export const dynamic = "force-dynamic"

function pct(value: number) {
  return `${(Math.round(value * 100) / 100).toFixed(2)}%`
}

const CREDIT_NOTE = "Customer credit note"

/** Every label used in any column, in the order of the biggest total first. */
function unionLabels(columns: SummaryColumn[], pick: (col: SummaryColumn) => Array<{ label: string; amount: number }>) {
  const totals = new Map<string, number>()
  for (const col of columns) for (const row of pick(col)) totals.set(row.label, (totals.get(row.label) ?? 0) + row.amount)
  return [...totals.entries()]
    .sort((a, b) => (a[0] === "Cash" ? -1 : b[0] === "Cash" ? 1 : b[1] - a[1]))
    .map(([label]) => label)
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
  const period = periodLabel(data.from, data.to)
  const forWho = data.columns.length === 1 ? data.columns[0].name : "every shop"
  const v = (pick: (col: SummaryColumn) => number) => cols.map(pick)
  // Lines in an inner column, totals one further out. With many shops side by
  // side that doubles the width, so beyond three columns totals go bold instead.
  const split = cols.length <= 3

  const payLabels = unionLabels(cols, (col) => col.payments).filter((label) => label !== CREDIT_NOTE)
  const anyCreditNote = cols.some((col) => col.payments.some((row) => row.label === CREDIT_NOTE && row.amount >= 0.5))
  const catLabels = unionLabels(cols, (col) => col.byCategory.map((row) => ({ label: row.label, amount: row.revenue })))
  const channelLabels = unionLabels(cols, (col) => col.moneyIn.map((row) => ({ label: row.label, amount: row.net })))
  const payOf = (col: SummaryColumn, label: string) => col.payments.find((row) => row.label === label)?.amount ?? 0
  const catOf = (col: SummaryColumn, label: string) => col.byCategory.find((row) => row.label === label)
  const chanOf = (col: SummaryColumn, label: string): MoneyChannel | undefined => col.moneyIn.find((row) => row.label === label)
  const anyRefunds = cols.some((col) => col.refunds)
  const anyOther = cols.some((col) => col.settledOther)
  const anyDifference = cols.some((col) => col.otherDifference)
  const anyEarlier = cols.some((col) => col.moneyInTotal.onEarlier >= 0.5)
  const anyOffInvoice = cols.some((col) => col.moneyInTotal.offInvoice >= 0.5)
  const anyPaidOut = cols.some((col) => col.moneyInTotal.paidOut >= 0.5)
  const single = cols.length === 1 ? cols[0] : null

  const lines: LedgerLine[] = [
    { kind: "section", label: "Sales" },
    { kind: "item", label: "Sales (revenue)", hint: "Every completed invoice in the period, as written.", href: "/sales", values: v((col) => col.revenue) },
    { kind: "item", label: "Less: sales returns", hint: "Goods brought back for a refund or a credit note.", href: "/returns", values: v((col) => -col.returned) },
    { kind: "subtotal", label: "Net sales value", values: v((col) => col.totalSales) },

    {
      kind: "section",
      label: "How the net sales were settled",
      note: "This period's invoices, as paid up to today",
    },
    ...payLabels.map((label): LedgerLine => ({ kind: "item", label, values: cols.map((col) => payOf(col, label)) })),
    ...(anyCreditNote
      ? [
          {
            kind: "item" as const,
            label: "Customer credit note redeemed",
            hint: "Paid with store credit from an earlier return. No money came in for it.",
            values: cols.map((col) => payOf(col, CREDIT_NOTE)),
          },
        ]
      : []),
    { kind: "subtotal", label: "Total paid on these invoices", values: v((col) => col.received) },
    ...(anyRefunds
      ? [{ kind: "item" as const, outer: true, label: "Less: refunds paid out on returns", values: v((col) => -col.refunds) }]
      : []),
    ...(anyOther
      ? [
          {
            kind: "item" as const,
            outer: true,
            label: "Less: returned for store credit, and other",
            hint: "Goods paid for and then brought back for a credit note instead of money: the payment stays above, so the value comes off here.",
            values: v((col) => col.settledOther),
          },
        ]
      : []),
    {
      kind: "item",
      outer: true,
      label: "Add: credit sales still owed today",
      hint: "What customers still owe on this period's invoices.",
      href: "/customers",
      values: v((col) => col.stillOwed),
    },
    { kind: "subtotal", label: "Net sales value", sub: "Agrees with the figure above", values: v((col) => col.totalSales) },

    {
      kind: "section",
      label: "Money received in the period",
      note: "By the day it came in, whatever invoice it was for. Agrees with the till and the bank.",
    },
    {
      kind: "item",
      label: "Received on this period's sales",
      hint: "Money taken in the period on invoices dated in the period.",
      values: v((col) => col.moneyInTotal.onPeriod),
    },
    ...(anyEarlier
      ? [
          {
            kind: "item" as const,
            label: "Received on earlier credit sales",
            hint: "Debts from before the period paid off in the period. Not part of this period's sales, but it is money in the till or bank.",
            href: "/customers",
            values: v((col) => col.moneyInTotal.onEarlier),
          },
        ]
      : []),
    ...(anyOffInvoice
      ? [
          {
            kind: "item" as const,
            label: "Collected on account, on no invoice",
            hint: "Opening balances from before the software, and top-ups paid on exchanges.",
            values: v((col) => col.moneyInTotal.offInvoice),
          },
        ]
      : []),
    ...(anyPaidOut
      ? [
          {
            kind: "item" as const,
            label: "Less: refunds and swap pay-outs",
            hint: "Money paid back to customers in the period, from the till or a bank.",
            href: "/returns",
            values: v((col) => -col.moneyInTotal.paidOut),
          },
        ]
      : []),
    { kind: "subtotal", label: "Net money received", values: v((col) => col.moneyInTotal.net) },
    { kind: "section", label: "Net money received, by till and bank" },
    ...channelLabels.map(
      (label): LedgerLine => {
        const row = single ? chanOf(single, label) : undefined
        const parts = row
          ? [
              row.onPeriod >= 0.5 ? `${formatCurrency(row.onPeriod)} on this period's sales` : null,
              row.onEarlier >= 0.5 ? `${formatCurrency(row.onEarlier)} on earlier credit` : null,
              row.offInvoice >= 0.5 ? `${formatCurrency(row.offInvoice)} on account` : null,
              row.paidOut >= 0.5 ? `${formatCurrency(row.paidOut)} paid out` : null,
            ].filter(Boolean)
          : []
        return {
          kind: "item",
          label,
          sub: parts.length > 1 ? parts.join(" · ") : undefined,
          values: cols.map((col) => chanOf(col, label)?.net ?? 0),
        }
      }
    ),
    { kind: "subtotal", label: "Total by till and bank", sub: "Agrees with net money received", values: v((col) => col.moneyInTotal.net) },

    { kind: "section", label: "Revenue by category" },
    ...catLabels.map((label): LedgerLine => ({ kind: "item", label, values: cols.map((col) => catOf(col, label)?.revenue ?? 0) })),
    ...(anyDifference
      ? [
          {
            kind: "item" as const,
            label: "Tax and invoice differences",
            hint: "Tax, and invoices whose lines and total disagree (listed on Profit).",
            href: "/profits",
            values: v((col) => col.otherDifference),
          },
        ]
      : []),
    { kind: "subtotal", label: "Net sales value", values: v((col) => col.totalSales) },

    { kind: "section", label: "Less: cost of sales" },
    ...catLabels.map((label): LedgerLine => ({ kind: "item", label, values: cols.map((col) => -(catOf(col, label)?.cost ?? 0)) })),
    { kind: "subtotal", label: "Total cost of sales", values: v((col) => -col.cost) },

    { kind: "total", label: "Gross profit (value)", values: v((col) => col.gross), tone: (single?.gross ?? 0) < 0 ? "bad" : undefined },
    { kind: "item", outer: true, label: "Gross profit (margin)", values: cols.map((col) => pct(col.margin)) },
  ]

  // The same rows for Excel, laid out like the paper report.
  const sheet: Array<Array<string | number>> = [
    [company.toUpperCase()],
    [`SUMMARY SALES REPORT FOR ${forWho.toUpperCase()}`],
    [period.toUpperCase()],
    [],
    ["", ...labels],
    ["SALES (REVENUE)", ...v((col) => Math.round(col.revenue))],
    ["LESS: SALES RETURN", ...v((col) => -Math.round(col.returned))],
    ["NET SALES VALUE", ...v((col) => Math.round(col.totalSales))],
    [],
    ["HOW THE NET SALES WERE SETTLED"],
    ...payLabels.map((label) => [label.toUpperCase(), ...cols.map((col) => Math.round(payOf(col, label)))]),
    ...(anyCreditNote ? [["CUSTOMER CREDIT NOTE REDEEMED", ...cols.map((col) => Math.round(payOf(col, CREDIT_NOTE)))]] : []),
    ["TOTAL PAID ON THESE INVOICES", ...v((col) => Math.round(col.received))],
    ...(anyRefunds ? [["LESS: REFUNDS PAID OUT ON RETURNS", ...v((col) => -Math.round(col.refunds))]] : []),
    ...(anyOther ? [["LESS: RETURNED FOR STORE CREDIT, AND OTHER", ...v((col) => Math.round(col.settledOther))]] : []),
    ["ADD: CREDIT SALES STILL OWED TODAY", ...v((col) => Math.round(col.stillOwed))],
    ["NET SALES VALUE", ...v((col) => Math.round(col.totalSales))],
    [],
    ["MONEY RECEIVED IN THE PERIOD"],
    ["RECEIVED ON THIS PERIOD'S SALES", ...v((col) => Math.round(col.moneyInTotal.onPeriod))],
    ["RECEIVED ON EARLIER CREDIT SALES", ...v((col) => Math.round(col.moneyInTotal.onEarlier))],
    ["COLLECTED ON ACCOUNT, ON NO INVOICE", ...v((col) => Math.round(col.moneyInTotal.offInvoice))],
    ["LESS: REFUNDS AND SWAP PAY-OUTS", ...v((col) => -Math.round(col.moneyInTotal.paidOut))],
    ["NET MONEY RECEIVED", ...v((col) => Math.round(col.moneyInTotal.net))],
    ...channelLabels.map((label) => [`  ${label.toUpperCase()}`, ...cols.map((col) => Math.round(chanOf(col, label)?.net ?? 0))]),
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

  const headline = data.total ?? data.columns[0]

  return (
    <div className="space-y-6">
      <PageHeader
        title="Sales summary"
        backHref="/accounts"
        description="The month-end summary sales report: sales less returns, how they were settled, the money that really came into each till and bank, and revenue, cost and gross profit by category. The same figures as Profit & loss."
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

      {headline ? (
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4 print:hidden">
          <StatCard lead label="Net sales value" value={formatCurrency(headline.totalSales)} hint={`${headline.invoices} invoices`} />
          <StatCard label="Money received" value={formatCurrency(headline.moneyInTotal.net)} hint="Net, into the tills and banks in the period" tone="success" />
          <StatCard label="Cash received" value={formatCurrency(headline.moneyIn.find((row) => row.label === "Cash")?.net ?? 0)} hint="Net, into the tills in the period" />
          <StatCard label="Gross profit" value={formatCurrency(headline.gross)} hint={`${pct(headline.margin)} margin`} />
        </div>
      ) : null}

      {data.columns.length === 0 ? (
        <p className="rounded-lg border border-border px-4 py-6 text-center text-sm text-muted-foreground">No sales in this period.</p>
      ) : (
        <LedgerStatement
          title="Summary sales report"
          term="Sales and gross profit"
          description={`Amounts in brackets come off.${split ? " Lines sit in the inner column, each total one column further out." : ""} "Settled" follows this period's invoices to today; "Money received" is what came in on the days of the period, so it agrees with the till and the bank.`}
          columns={labels.map((label) => ({ label, split }))}
          lines={lines}
        />
      )}
    </div>
  )
}
