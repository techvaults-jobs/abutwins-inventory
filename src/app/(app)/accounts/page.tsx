import Link from "next/link"
import { redirect } from "next/navigation"
import { AlertTriangle, ArrowRight, BadgeCheck, CheckCircle2, ClipboardList, Clock, Landmark, Scale, TrendingUp, Wallet, Wrench } from "lucide-react"
import { getBalanceSheet, getBooksCloses, getProfitAndLoss } from "@/app/actions/accounts"
import { PageHeader, TonePill } from "@/components/shared"
import { AsOfPicker } from "@/components/as-of-picker"
import { PeriodPicker } from "@/components/period-picker"
import { asReportRange, formatShopWhen, isWatDayKey, watDayKey } from "@/lib/lagos-day"
import { cn } from "@/lib/utils"
import { naira, periodLabel } from "./statement"

export const dynamic = "force-dynamic"

function Card({
  href,
  icon: Icon,
  title,
  term,
  figure,
  figureLabel,
  lines,
}: {
  href: string
  icon: typeof Scale
  title: string
  term: string
  figure: string
  figureLabel: string
  lines: Array<[string, string]>
}) {
  return (
    <Link href={href} className="surface-card-interactive group flex flex-col p-5">
      <div className="flex items-center gap-2">
        <span className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-primary-soft text-primary">
          <Icon className="h-4 w-4" aria-hidden />
        </span>
        <div>
          <p className="font-semibold">{title}</p>
          <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{term}</p>
        </div>
      </div>
      <p className="mt-4 text-2xl font-semibold tabular-nums">{figure}</p>
      <p className="text-xs text-muted-foreground">{figureLabel}</p>
      <dl className="mt-3 space-y-1 text-sm">
        {lines.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <span className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-primary">
        Open <ArrowRight className="h-3.5 w-3.5 transition group-hover:translate-x-0.5" aria-hidden />
      </span>
    </Link>
  )
}

export default async function AccountsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; date?: string; from?: string; asOf?: string }>
}) {
  const params = await searchParams
  const today = watDayKey()
  const range = asReportRange(params.range)
  const date = params.date && isWatDayKey(params.date) ? params.date : today
  const from = range === "custom" && params.from && isWatDayKey(params.from) ? params.from : undefined
  const asOf = params.asOf && isWatDayKey(params.asOf) && params.asOf < today ? params.asOf : undefined
  const [sheet, pnl, closeData] = await Promise.all([getBalanceSheet(asOf), getProfitAndLoss(range, date, from), getBooksCloses()])
  if (!sheet || !pnl || !closeData) redirect("/dashboard")
  const periodQuery = new URLSearchParams({ range, date: pnl.now.to, ...(range === "custom" ? { from: pnl.now.from } : {}) }).toString()
  const asOfQuery = sheet.past ? `?asOf=${sheet.asOf}` : ""
  const lastClose = closeData.closes[0]
  const cash = sheet.assets.find((row) => row.key === "cash")?.amount ?? 0
  const bank = sheet.assets.find((row) => row.key === "bank")?.amount ?? 0
  const owedToUs = sheet.assets.find((row) => row.key === "receivable")?.amount ?? 0
  const weOwe = sheet.liabilities.find((row) => row.key === "payable")?.amount ?? 0

  return (
    <div className="space-y-6">
      <PageHeader
        title="Accounts"
        description={`The business's books in three statements: what it owns and owes, what it made, and where the money went. ${sheet.scope}. Built from the same records the shops use every day, so there is nothing extra to enter.`}
      />

      <div className="grid gap-3 rounded-lg border border-border bg-card px-4 py-3 lg:grid-cols-2 print:hidden">
        <div>
          <p className="mb-1.5 text-xs text-muted-foreground">Balance sheet as at</p>
          <AsOfPicker value={sheet.asOf} today={today} label="Day" />
        </div>
        <div>
          <p className="mb-1.5 text-xs text-muted-foreground">Profit, cash flow and sales summary for</p>
          <PeriodPicker range={range} from={pnl.now.from} date={pnl.now.to} keep={sheet.past ? { asOf: sheet.asOf } : {}} />
        </div>
      </div>

      {/* The two questions an owner and an auditor ask first. */}
      <div className="grid gap-3 lg:grid-cols-2">
        <div
          className={cn(
            "flex gap-3 rounded-lg border px-4 py-3",
            sheet.check.balanced ? "border-success/30 bg-success-soft" : "border-warning/30 bg-warning-soft"
          )}
        >
          {sheet.check.balanced ? (
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
          ) : (
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning" aria-hidden />
          )}
          <div className="text-sm">
            <p className={cn("font-semibold", sheet.check.balanced ? "text-success" : "text-warning")}>
              {sheet.check.balanced ? "The books balance" : `${naira(Math.abs(sheet.check.difference))} not explained yet`}
            </p>
            <p className="text-muted-foreground">
              {sheet.check.balanced
                ? "What the business holds matches what its records say it should."
                : "What the business holds and what its records say differ. The balance sheet lists the usual reasons."}{" "}
              <Link href={`/accounts/balance-sheet${asOfQuery}`} className="font-medium text-primary hover:underline">
                See the check
              </Link>
            </p>
          </div>
        </div>
        <div className="flex gap-3 rounded-lg border border-border px-4 py-3">
          {lastClose?.signedOff ? (
            <BadgeCheck className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
          ) : (
            <Clock className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <div className="text-sm">
            <p className="flex flex-wrap items-center gap-2 font-semibold">
              {lastClose ? `Last closed ${periodLabel(lastClose.businessDate, lastClose.businessDate)}` : "The books have not been closed yet"}
              {lastClose ? (
                lastClose.signedOff ? <TonePill tone="success">Signed off</TonePill> : <TonePill tone="warning">Waiting for the auditor</TonePill>
              ) : null}
            </p>
            <p className="text-muted-foreground">
              {lastClose
                ? lastClose.signedOff
                  ? `Signed off by ${lastClose.signedOff.name}, ${formatShopWhen(lastClose.signedOff.at)}.`
                  : `Closed by ${lastClose.closedBy.name}. The Internal Auditor checks and signs it off.`
                : "Close the books at the end of each month so later months have something to compare with."}{" "}
              <Link href="/accounts/balance-sheet#close" className="font-medium text-primary hover:underline">
                {closeData.canClose ? "Close or review" : "Review"}
              </Link>
            </p>
          </div>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card
          href={`/accounts/balance-sheet${asOfQuery}`}
          icon={Scale}
          title="Balance sheet"
          term="Statement of financial position"
          figure={naira(sheet.worth)}
          figureLabel={sheet.past ? `Owner's equity at the end of ${periodLabel(sheet.asOf, sheet.asOf)}` : "Owner's equity today"}
          lines={[
            ["We own", naira(sheet.totalAssets)],
            ["We owe", naira(sheet.totalLiabilities)],
            ["Customers owe us", naira(owedToUs)],
            ["We owe suppliers", naira(weOwe)],
          ]}
        />
        <Card
          href={`/accounts/profit-and-loss?${periodQuery}`}
          icon={TrendingUp}
          title="Profit & loss"
          term="Income statement"
          figure={naira(pnl.now.net)}
          figureLabel={`Net profit, ${periodLabel(pnl.now.from, pnl.now.to)}`}
          lines={[
            ["Net sales", naira(pnl.now.netSales)],
            ["Gross profit", naira(pnl.now.gross)],
            ["Shop bills", naira(-pnl.now.operating)],
            [range === "month" ? "Same days last month" : "The period before", naira(pnl.before.net)],
          ]}
        />
        <Card
          href={`/accounts/cash-flow?${periodQuery}`}
          icon={Wallet}
          title="Cash flow"
          term="Cash flow statement"
          figure={naira(cash + bank)}
          figureLabel={sheet.past ? `Money in the tills and banks, end of ${periodLabel(sheet.asOf, sheet.asOf)}` : "Money in the tills and banks now"}
          lines={[
            ["In the tills", naira(cash)],
            ["In the bank", naira(bank)],
            ["Stock at cost", naira(sheet.assets.find((row) => row.key === "stock")?.amount ?? 0)],
          ]}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          href={`/accounts/sales-summary?${periodQuery}`}
          icon={ClipboardList}
          title="Sales summary"
          term="Summary sales report"
          figure={naira(pnl.now.netSales)}
          figureLabel={`Total sales value, ${periodLabel(pnl.now.from, pnl.now.to)}`}
          lines={[
            ["Gross profit", naira(pnl.now.gross)],
            ["Gross margin", `${Math.round(pnl.now.grossMargin * 100) / 100}%`],
          ]}
        />
        <Card
          href="/accounts/corrections"
          icon={Wrench}
          title="Corrections"
          term="Adjusting entries and fixes"
          figure={sheet.check.balanced ? "Balanced" : naira(Math.abs(sheet.check.difference))}
          figureLabel={sheet.check.balanced ? "Nothing left to explain" : "Not explained yet: find the records behind it"}
          lines={[
            ["Fix a record at its source", "Every tool, one list"],
            ["Owner's money in or out", "Adjusting entry"],
          ]}
        />
      </div>

      <section className="surface-card p-5">
        <h2 className="flex items-center gap-2 font-semibold">
          <Landmark className="h-4 w-4 text-muted-foreground" aria-hidden />
          Who does what with the accounts
        </h2>
        <ol className="mt-3 grid gap-3 text-sm md:grid-cols-3">
          <li className="rounded-lg bg-muted/40 p-3">
            <p className="font-medium">1. Every day, the shops</p>
            <p className="mt-1 text-muted-foreground">
              Sell, take payments, ask for shop bills and close the day. That is all the accounts need; nobody types figures in twice.
            </p>
          </li>
          <li className="rounded-lg bg-muted/40 p-3">
            <p className="font-medium">2. Month end, the Accountant</p>
            <p className="mt-1 text-muted-foreground">
              Checks that the books balance, approves waiting bills, then closes the books. The CEO or the main admin can close too.
            </p>
          </li>
          <li className="rounded-lg bg-muted/40 p-3">
            <p className="font-medium">3. After the close, the Auditor</p>
            <p className="mt-1 text-muted-foreground">
              Matches the close against the bank statements, the till counts and the stock count, then signs it off. A signed-off close is final.
            </p>
          </li>
        </ol>
      </section>
    </div>
  )
}
