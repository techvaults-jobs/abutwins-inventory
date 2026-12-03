import Link from "next/link"
import { redirect } from "next/navigation"
import { ArrowUpRight, ClipboardList } from "lucide-react"
import { getProfitAndLoss, type ProfitAndLoss } from "@/app/actions/accounts"
import { ExportCsv } from "@/components/export-csv"
import { LedgerStatement, type LedgerLine } from "@/components/ledger-statement"
import { PeriodPicker } from "@/components/period-picker"
import { PrintButton } from "@/components/print-button"
import { PageHeader, StatCard } from "@/components/shared"
import { asReportRange, isWatDayKey, watDayKey } from "@/lib/lagos-day"
import { cn, formatCurrency, labelize } from "@/lib/utils"
import { Columns, Move, naira, periodLabel, Row, Statement, Total } from "../statement"

export const dynamic = "force-dynamic"

function pct(value: number) {
  return `${Math.round(value * 10) / 10}%`
}

/** "Net stock shortage (−)" or "Net stock excess (+)", by which way the period went. */
function netCountLabel(p: ProfitAndLoss) {
  if (p.countsNet < -0.5) return "Net stock shortage (−)"
  if (p.countsNet > 0.5) return "Net stock excess (+)"
  return "Net stock shortage (−) or excess (+)"
}

export default async function ProfitAndLossPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; date?: string; from?: string }>
}) {
  const params = await searchParams
  const range = asReportRange(params.range)
  const date = params.date && isWatDayKey(params.date) ? params.date : watDayKey()
  const from = range === "custom" && params.from && isWatDayKey(params.from) ? params.from : undefined
  const data = await getProfitAndLoss(range, date, from)
  if (!data) redirect("/dashboard")
  const { now, before } = data

  const nowLabel = periodLabel(now.from, now.to)
  const beforeLabel = periodLabel(before.from, before.to)

  // Every bill category in either period, so the two columns line up.
  const categories = [...new Set([...now.expenses.map((row) => row.category), ...before.expenses.map((row) => row.category)])]
  const billOf = (p: typeof now, category: string) => p.expenses.find((row) => row.category === category)?.amount ?? 0
  const anyCounts = now.countsFound || now.countsLost || before.countsFound || before.countsLost

  const lines: LedgerLine[] = [
    { kind: "section", label: "Revenue" },
    {
      kind: "item",
      label: "Sales on invoices",
      hint: "Every completed invoice, as written. The Total sales on Reports.",
      href: "/sales",
      values: [now.invoiceTotal, before.invoiceTotal],
      change: { now: now.invoiceTotal, before: before.invoiceTotal },
    },
    { kind: "item", label: "Less: sales returns", hint: "Goods brought back for a refund or a credit note.", href: "/returns", values: [-now.returned, -before.returned] },
    ...(now.tax || before.tax ? [{ kind: "item" as const, label: "Less: tax on the invoices", values: [-now.tax, -before.tax] }] : []),
    ...(now.otherDifference || before.otherDifference
      ? [
          {
            kind: "item" as const,
            label: "Invoices whose lines and total disagree",
            hint: "Listed on the Profit page so they can be corrected.",
            href: "/profits",
            values: [-now.otherDifference, -before.otherDifference],
          },
        ]
      : []),
    { kind: "subtotal", label: "Net sales", values: [now.netSales, before.netSales], change: { now: now.netSales, before: before.netSales } },
    {
      kind: "item",
      outer: true,
      label: "Less: cost of sales",
      hint: "What the sold items cost us, as copied onto each sale on the day it sold.",
      href: "/profits",
      values: [-now.cost, -before.cost],
      change: { now: now.cost, before: before.cost, goodWhenUp: false },
    },
    {
      kind: "subtotal",
      label: `Gross profit (${pct(now.grossMargin)})`,
      values: [now.gross, before.gross],
      change: { now: now.gross, before: before.gross },
    },

    { kind: "section", label: "Less: operating expenses", note: "Approved shop bills dated in the period" },
    ...(categories.length === 0
      ? [{ kind: "item" as const, label: "No approved shop bills in either period", values: [0, 0] }]
      : categories.map(
          (category): LedgerLine => ({
            kind: "item",
            label: labelize(category),
            href: "/expenses",
            values: [-billOf(now, category), -billOf(before, category)],
            change: { now: billOf(now, category), before: billOf(before, category), goodWhenUp: false },
          })
        )),
    {
      kind: "subtotal",
      label: "Total operating expenses",
      values: [-now.operating, -before.operating],
      change: { now: now.operating, before: before.operating, goodWhenUp: false },
    },
    {
      kind: "subtotal",
      label: "Operating profit",
      hint: "Gross profit less running costs, before the stock count adjustment.",
      values: [now.operatingProfit, before.operatingProfit],
      change: { now: now.operatingProfit, before: before.operatingProfit },
    },

    { kind: "section", label: "Stock count adjustment", note: "Approved counts in the period, at cost" },
    ...(anyCounts
      ? [
          {
            kind: "item" as const,
            label: "Stock excess on count",
            hint: "More found on the shelf than the system showed.",
            href: "#counts",
            values: [now.countsFound, before.countsFound],
          },
          {
            kind: "item" as const,
            label: "Less: stock shortage on count",
            hint: "Less found on the shelf than the system showed.",
            href: "#counts",
            values: [-now.countsLost, -before.countsLost],
          },
          {
            kind: "item" as const,
            label: netCountLabel(now),
            sub: now.stockSurplus > 0.5 ? "Added to closing stock, not to profit" : now.stockShortage > 0.5 ? "Charged against profit" : undefined,
            values: [now.countsNet, before.countsNet],
            tone: now.countsNet < -0.5 ? ("bad" as const) : now.countsNet > 0.5 ? ("good" as const) : undefined,
          },
          {
            kind: "subtotal" as const,
            label: "Net stock shortage charged to profit",
            hint: "Only a net shortage comes off the profit. A net excess raises the closing stock instead.",
            values: [-now.stockShortage, -before.stockShortage],
          },
        ]
      : [{ kind: "note" as const, text: "No stock count was approved in this period or the one compared, so nothing is adjusted here." }]),
    ...(now.stockSurplus > 0.5
      ? [
          {
            kind: "note" as const,
            tone: "good" as const,
            text: `Net stock excess of ${naira(now.stockSurplus)} (excess ${naira(now.countsFound)} less shortage ${naira(now.countsLost)}) is not profit. It raises the closing stock (inventory) by ${naira(now.stockSurplus)} as stock surplus, and shows on the balance sheet.`,
          },
        ]
      : []),

    {
      kind: "total",
      label: `Net profit for the period (${pct(now.netMargin)})`,
      values: [now.net, before.net],
      tone: now.net < 0 ? "bad" : "good",
      change: { now: now.net, before: before.net },
    },
  ]

  const line = (label: string, a: number, b: number) => [label, String(Math.round(a)), String(Math.round(b))]
  const csv = [
    ["Line", nowLabel, beforeLabel],
    line("Sales on invoices", now.invoiceTotal, before.invoiceTotal),
    line("Less: sales returns", -now.returned, -before.returned),
    line("Less: tax on invoices", -now.tax, -before.tax),
    line("Other invoice differences", -now.otherDifference, -before.otherDifference),
    line("Net sales", now.netSales, before.netSales),
    line("Less: cost of sales", -now.cost, -before.cost),
    line("Gross profit", now.gross, before.gross),
    ...categories.map((category) => line(`Operating expenses: ${labelize(category)}`, -billOf(now, category), -billOf(before, category))),
    line("Total operating expenses", -now.operating, -before.operating),
    line("Operating profit", now.operatingProfit, before.operatingProfit),
    line("Stock excess on count", now.countsFound, before.countsFound),
    line("Less: stock shortage on count", -now.countsLost, -before.countsLost),
    line("Net stock excess (+) / shortage (-)", now.countsNet, before.countsNet),
    line("Net stock shortage charged to profit", -now.stockShortage, -before.stockShortage),
    line("Net profit", now.net, before.net),
    line("Memo: net stock excess added to closing stock", now.stockSurplus, before.stockSurplus),
    [],
    ["Stock counts in the period", "Date", "Shop", "Excess", "Shortage", "Net"],
    ...now.countList.map((row) => [row.ref ? `Count ${row.ref}` : "Count adjustment", row.date, row.shop, String(Math.round(row.found)), String(-Math.round(row.lost)), String(Math.round(row.found - row.lost))]),
  ]

  return (
    <div className="space-y-6">
      <PageHeader
        title="Profit & loss"
        backHref="/accounts"
        description={`What the business made in the period, and what it cost to make it. ${data.scope}. Sales and cost agree with the Profit page; shop bills are the approved ones dated in the period.`}
        actions={
          <>
            <ExportCsv filename={`profit-and-loss-${now.from}-${now.to}.csv`} label="Extract" rows={csv} />
            <PrintButton label="Print / Save PDF" />
          </>
        }
      />
      <div className="print:hidden">
        <PeriodPicker range={range} from={now.from} date={now.to} />
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard lead label="Net profit" value={formatCurrency(now.net)} tone={now.net < 0 ? "danger" : "neutral"} hint={`${pct(now.netMargin)} of net sales`} note={<Move now={now.net} before={before.net} />} />
        <StatCard label="Net sales" value={formatCurrency(now.netSales)} hint={`${now.invoices} invoices, ${now.pieces} pieces`} note={<Move now={now.netSales} before={before.netSales} />} />
        <StatCard label="Gross profit" value={formatCurrency(now.gross)} hint={`${pct(now.grossMargin)} margin`} note={<Move now={now.gross} before={before.gross} />} />
        <StatCard label="Shop bills" value={formatCurrency(now.operating)} hint={`${now.netSales > 0 ? pct((now.operating / now.netSales) * 100) : "0%"} of net sales`} note={<Move now={now.operating} before={before.operating} goodWhenUp={false} />} />
      </div>

      <LedgerStatement
        title="Profit and loss"
        term="Income statement"
        description={`${nowLabel}, compared with ${range === "month" ? "the same days of last month" : "the same number of days just before"}. Lines sit in the inner column, each total one column further out. Amounts in brackets come off.`}
        columns={[{ label: nowLabel, split: true }, { label: beforeLabel }]}
        changeLabel="Change"
        lines={lines}
      />

      {/* Every count behind the adjustment, so each figure can be traced to its report. */}
      <section id="counts" className="surface-card scroll-mt-20 overflow-hidden">
        <div className="flex flex-col gap-1 border-b border-border px-4 py-4 sm:flex-row sm:items-start sm:justify-between sm:px-5">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
              <ClipboardList className="h-4 w-4 text-muted-foreground" aria-hidden /> Stock counts behind the adjustment
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Each approved count dated {nowLabel}, by the day it was approved. Open one to see every item it found extra or short; the totals here are the
              ones on the statement above.
            </p>
          </div>
          <Link href="/reconciliation" className="inline-flex shrink-0 items-center gap-1 text-sm font-medium text-primary hover:underline print:hidden">
            Stock count <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </div>
        {now.countList.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground sm:px-5">
            No stock count was approved in this period. Nothing on the statement is adjusted for counts.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead className="bg-muted/40 text-xs text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="px-4 py-2.5 text-left font-medium sm:px-5">Count</th>
                  <th className="px-3 py-2.5 text-left font-medium">Approved</th>
                  <th className="px-3 py-2.5 text-right font-medium">Excess</th>
                  <th className="px-3 py-2.5 text-right font-medium">Shortage</th>
                  <th className="px-4 py-2.5 text-right font-medium sm:px-5">Net</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {now.countList.map((row) => {
                  const net = row.found - row.lost
                  return (
                    <tr key={`${row.ref}-${row.date}`}>
                      <td className="px-4 py-2.5 sm:px-5">
                        {row.reconId ? (
                          <Link href={`/reconciliation/${row.reconId}`} className="font-medium text-primary hover:underline">
                            Count {row.ref.toUpperCase()}
                          </Link>
                        ) : (
                          <span className="font-medium">{row.ref ? `Count ${row.ref.toUpperCase()}` : "Count adjustment"}</span>
                        )}
                        <p className="text-xs text-muted-foreground">{row.shop}</p>
                      </td>
                      <td className="px-3 py-2.5 text-muted-foreground">{periodLabel(row.date, row.date)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-success">{naira(row.found)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-danger">{naira(-row.lost)}</td>
                      <td className={cn("px-4 py-2.5 text-right font-semibold tabular-nums sm:px-5", net < -0.5 ? "text-danger" : net > 0.5 ? "text-success" : "")}>
                        {naira(net)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-foreground/60 font-semibold">
                  <td className="px-4 py-2.5 sm:px-5" colSpan={2}>
                    {netCountLabel(now)}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{naira(now.countsFound)}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{naira(-now.countsLost)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums sm:px-5">{naira(now.countsNet)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>

      {data.allShops && now.byShop.length > 1 ? (
        <Statement title="By shop" term="Segment results" description="Each shop's own sales, cost and bills for the same period, before the stock count adjustment.">
          <Columns labels={["Net sales", "Cost", "Gross profit", "Margin", "Shop bills", "Operating profit"]} />
          <tbody>
            {now.byShop.map((row) => (
              <Row
                key={row.name}
                label={row.name}
                values={[row.sales, -row.cost, row.shopProfit, row.sales > 0 ? pct((row.shopProfit / row.sales) * 100) : "—", -row.expenses, row.net]}
              />
            ))}
            <Total label="All shops" values={[now.netSales, -now.cost, now.gross, null, -now.operating, now.gross - now.operating]} />
          </tbody>
        </Statement>
      ) : null}

      {now.mismatched.length > 0 ? (
        <p className="rounded-lg bg-warning-soft px-4 py-3 text-sm text-warning print:hidden">
          {now.mismatched.length} invoice{now.mismatched.length === 1 ? "" : "s"} in the period have lines that do not add up to their total. See them on{" "}
          <Link href="/profits" className="font-medium underline">
            Profit
          </Link>
          .
        </p>
      ) : null}
    </div>
  )
}
