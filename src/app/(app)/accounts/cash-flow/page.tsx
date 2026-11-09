import { redirect } from "next/navigation"
import { AlertTriangle } from "lucide-react"
import { getCashFlow } from "@/app/actions/accounts"
import { MoneyInOut } from "@/components/insight-charts"
import { ExportCsv } from "@/components/export-csv"
import { PeriodPicker } from "@/components/period-picker"
import { PrintButton } from "@/components/print-button"
import { PageHeader, SectionCard, StatCard } from "@/components/shared"
import { asReportRange, isWatDayKey, watDayKey } from "@/lib/lagos-day"
import { formatCurrency } from "@/lib/utils"
import { Columns, Heading, naira, periodLabel, Row, Statement, Total } from "../statement"

export const dynamic = "force-dynamic"

export default async function CashFlowPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; date?: string; from?: string }>
}) {
  const params = await searchParams
  const range = asReportRange(params.range)
  const date = params.date && isWatDayKey(params.date) ? params.date : watDayKey()
  const from = range === "custom" && params.from && isWatDayKey(params.from) ? params.from : undefined
  const flow = await getCashFlow(range, date, from)
  if (!flow) redirect("/dashboard")

  const label = periodLabel(flow.from, flow.to)
  const csv = [
    ["Line", "Amount"],
    ["Money at the start (tills and bank)", String(Math.round(flow.opening))],
    ...flow.moneyIn.map((row) => [`In: ${row.label}`, String(Math.round(row.amount))]),
    ...flow.moneyOut.map((row) => [`Out: ${row.label}`, String(Math.round(-row.amount))]),
    ["Net money in", String(Math.round(flow.net))],
    ["Money at the end (tills and bank)", String(Math.round(flow.closing))],
  ]

  return (
    <div className="space-y-6">
      <PageHeader
        title="Cash flow"
        backHref="/accounts"
        description={`Where the money came from and where it went, in the tills and the banks together. ${flow.scope}. The closing figure is the one on Money in & out.`}
        actions={
          <>
            <ExportCsv filename={`cash-flow-${flow.from}-${flow.to}.csv`} label="Extract" rows={csv} />
            <PrintButton label="Print / Save PDF" />
          </>
        }
      />
      <div className="print:hidden">
        <PeriodPicker range={range} from={flow.from} date={flow.to} />
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Money at the start" value={formatCurrency(flow.opening)} hint={`Tills ${formatCurrency(flow.openingCash)} · bank ${formatCurrency(flow.openingBank)}`} />
        <StatCard label="Money in" value={formatCurrency(flow.totalIn)} hint="Customers paid, and other money in" />
        <StatCard label="Money out" value={formatCurrency(flow.totalOut)} hint="Suppliers, shop bills, refunds" />
        <StatCard
          lead
          label="Money at the end"
          value={formatCurrency(flow.closing)}
          hint={`Tills ${formatCurrency(flow.closingCash)} · bank ${formatCurrency(flow.closingBank)}`}
        />
      </div>

      <Statement title="Where the money went" term="Cash flow statement" description={`${label}. Amounts in brackets left the business.`}>
        <Columns labels={["Amount"]} />
        <tbody>
          <Row strong label="Money at the start of the period" hint="In the tills and the banks together." values={[flow.opening]} />
          <Heading>Money in</Heading>
          {flow.moneyIn.map((row) => (
            <Row key={`in-${row.key}`} indent label={row.label} values={[row.amount]} />
          ))}
          <Row strong label="Total money in" values={[flow.totalIn]} />
          <Heading>Money out</Heading>
          {flow.moneyOut.map((row) => (
            <Row key={`out-${row.key}`} indent label={row.label} values={[-row.amount]} />
          ))}
          <Row strong label="Total money out" values={[-flow.totalOut]} />
          <Row strong label={flow.net >= 0 ? "More came in than went out" : "More went out than came in"} values={[flow.net]} tone={flow.net < 0 ? "bad" : "good"} />
          {flow.movedOut || flow.movedIn ? (
            <Row
              indent
              label="Cash paid from the tills into the bank"
              hint="Moves money between the tills and the bank. It neither makes nor spends any."
              href="/finance"
              values={[<span key="m" className="text-xs text-muted-foreground">{naira(flow.movedOut)} moved</span>]}
            />
          ) : null}
          <Total label="Money at the end of the period" values={[flow.closing]} />
        </tbody>
      </Statement>

      {Math.abs(flow.gap) >= 1 ? (
        <p className="flex gap-2 rounded-lg bg-warning-soft px-4 py-3 text-sm text-warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          {naira(flow.gap)} of the change in money is not explained by the lines above. Cash moved to a bank at another shop shows like this when one shop is in view.
        </p>
      ) : null}

      <SectionCard title="Day by day" description="Money in and out each day. Cash moved from the tills to the bank is left out: it is the same money.">
        <MoneyInOut data={flow.daily} />
      </SectionCard>

      <p className="text-xs text-muted-foreground print:hidden">
        A payment to a supplier is dated with its bill, as on Money in & out. Opening money entered when the system started shows on the day it was entered.
      </p>
    </div>
  )
}
