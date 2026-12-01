import Link from "next/link"
import { redirect } from "next/navigation"
import { AlertTriangle, ArrowRight, BadgeCheck, CheckCircle2, FileText, Lock, SearchCheck } from "lucide-react"
import { getBalanceSheet, getBooksCloses, type BooksClose, type BalanceSheet } from "@/app/actions/accounts"
import { getBookErrors } from "@/app/actions/books"
import { AsOfPicker } from "@/components/as-of-picker"
import { PrintButton } from "@/components/print-button"
import { RowsDownload } from "@/components/table-download"
import { PageHeader, SectionCard, TonePill } from "@/components/shared"
import { formatShopWhen, isWatDayKey, watDayKey } from "@/lib/lagos-day"
import { ROLE_LABELS } from "@/lib/roles"
import { cn } from "@/lib/utils"
import type { UserRole } from "@prisma/client"
import { CloseBooksForm, SignOffForm } from "../close-forms"
import { SheetAnalysis } from "./sheet-analysis"
import { Columns, Heading, naira, periodLabel, Row, Statement, Total } from "../statement"

export const dynamic = "force-dynamic"

type Line = { key: string; label: string; hint: string; amount: number; href?: string; children?: Array<{ label: string; amount: number }> }

export default async function BalanceSheetPage({ searchParams }: { searchParams: Promise<{ asOf?: string }> }) {
  const params = await searchParams
  const today = watDayKey()
  const asOf = params.asOf && isWatDayKey(params.asOf) && params.asOf < today ? params.asOf : undefined
  const [sheet, closeData, errors] = await Promise.all([getBalanceSheet(asOf), getBooksCloses(), getBookErrors()])
  if (!sheet || !closeData || !errors) redirect("/dashboard")

  // The last close is compared only with today's sheet; a past day stands alone.
  const lastClose: BooksClose | undefined = sheet.past ? undefined : closeData.closes[0]
  const before = new Map(lastClose?.lines.map((row) => [row.key, row.amount]) ?? [])
  const compare = Boolean(lastClose)
  const dayLabel = sheet.past ? periodLabel(sheet.asOf, sheet.asOf) : "Now"
  const labels = compare ? [dayLabel, `Closed ${periodLabel(lastClose!.businessDate, lastClose!.businessDate)}`] : [dayLabel]
  const cols = (now: number, key?: string, prior?: number) =>
    compare ? [now, key ? (before.has(key) ? (before.get(key) as number) : null) : (prior ?? null)] : [now]

  const unexplained = sheet.check.difference
  const fileDay = sheet.asOf

  return (
    <div className="space-y-6">
      <PageHeader
        title="Balance sheet"
        backHref="/accounts"
        description={`What the business owns, what it owes, and the owner's share, ${sheet.past ? `at the end of ${periodLabel(sheet.asOf, sheet.asOf)}` : "right now"}. ${sheet.scope}. Every line comes from the screen that keeps it; open a line to see the records behind it.`}
        actions={
          <>
            <RowsDownload filename={`balance-sheet-${fileDay}`} rows={sheetRows(sheet)} />
            <PrintButton label="Print / Save PDF" />
          </>
        }
      />

      <div className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 py-3 sm:flex-row sm:items-center sm:justify-between print:hidden">
        <AsOfPicker value={sheet.asOf} today={today} />
        <Link href="/help/balance-sheet" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
          <FileText className="h-4 w-4" aria-hidden /> How to read this sheet
        </Link>
      </div>

      {sheet.past ? (
        <p className="rounded-lg bg-info-soft px-4 py-3 text-sm text-info">
          A past day is worked back from today&apos;s records: every sale, payment, bill, stock move and count after{" "}
          {periodLabel(sheet.asOf, sheet.asOf)} is taken off. Stock is valued at each item&apos;s cost today. A record typed in later with an earlier date
          is counted on the day it was typed.
        </p>
      ) : null}

      <Statement
        title="What we own, what we owe, and the owner's share"
        term="Statement of financial position"
        description={`As at ${sheet.past ? `the close of ${periodLabel(sheet.asOf, sheet.asOf)}` : formatShopWhen(sheet.asAt)}. Assets = Liabilities + Owner's equity.${compare ? " The second column is the last time the books were closed." : ""}`}
      >
        <Columns labels={labels} />
        <tbody>
          <Heading span={labels.length + 1}>Assets: what we own</Heading>
          {sheet.assets.map((row) => (
            <FragmentRows key={row.key} row={row} values={cols(row.amount, row.key)} />
          ))}
          <Row strong label="Total assets" values={cols(sheet.totalAssets, undefined, lastClose?.totals.assets)} />

          <Heading span={labels.length + 1}>Liabilities: what we owe</Heading>
          {sheet.liabilities.map((row) => (
            <FragmentRows key={row.key} row={row} values={cols(row.amount, row.key)} />
          ))}
          <Row strong label="Total liabilities" values={cols(sheet.totalLiabilities, undefined, lastClose?.totals.liabilities)} />

          <Heading span={labels.length + 1}>Owner&apos;s equity: the owner&apos;s share</Heading>
          {sheet.equity.map((row) => (
            <FragmentRows
              key={row.key}
              row={row}
              values={compare ? [row.amount, ""] : [row.amount]}
              tone={row.key === "unexplained" ? (sheet.check.balanced ? "good" : "bad") : undefined}
            />
          ))}
          <Row strong label="Total owner's equity" values={cols(sheet.totalEquity, undefined, lastClose?.totals.worth)} />

          <Total
            label="Total liabilities and owner's equity"
            values={compare ? [sheet.totalLiabilities + sheet.totalEquity, lastClose!.totals.assets] : [sheet.totalLiabilities + sheet.totalEquity]}
          />
        </tbody>
      </Statement>

      <div
        className={cn(
          "flex gap-3 rounded-lg border px-4 py-3 text-sm",
          sheet.check.balanced ? "border-success/30 bg-success-soft" : "border-warning/30 bg-warning-soft"
        )}
      >
        {sheet.check.balanced ? (
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
        ) : (
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
        )}
        <div>
          <p className={cn("font-medium", sheet.check.balanced ? "text-success" : "text-warning")}>
            {sheet.check.balanced
              ? "The books balance: every naira the business holds is explained by its records."
              : `${naira(Math.abs(unexplained))} ${unexplained < 0 ? "less" : "more"} than the records explain.`}
          </p>
          {!sheet.check.balanced ? (
            <p className="mt-1 text-xs text-muted-foreground">
              The sheet adds up because that figure sits on its own line, &ldquo;Not explained yet&rdquo;. It is not a loss or a profit: it is records
              that are missing or typed wrong. Fix them at the source and it shrinks. {errors.length > 0 ? "The records most likely behind it are listed below." : ""}
            </p>
          ) : null}
        </div>
      </div>

      {sheet.analysis ? <SheetAnalysis sheet={sheet} analysis={sheet.analysis} /> : null}

      {sheet.shopStock.rows.length > 1 || sheet.shopStock.transfers > 0 ? (
        <Statement
          title={sheet.branchId ? "This shop's stock and its transfers" : "Stock in each shop, and what moved between them"}
          term="Inventory by location · inter-branch transfers"
          description={`At cost, ${sheet.past ? `at the close of ${periodLabel(sheet.asOf, sheet.asOf)}` : "right now"}. When the receiving shop accepts a transfer, the sending shop's stock goes down and the receiving shop's goes up by the same amount. A transfer still waiting, or rejected, moves nothing. Totals are from the start of the books.`}
          actions={
            <Link href="/transfers" className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline">
              Transfers <ArrowRight className="h-3.5 w-3.5" aria-hidden />
            </Link>
          }
        >
          <Columns labels={sheet.shopStock.onRoad >= 1 ? ["Received", "Sent", "Net moved", "On the road", "Stock held"] : ["Received", "Sent", "Net moved", "Stock held"]} />
          <tbody>
            {sheet.shopStock.rows.map((row) => (
              <Row
                key={row.shopId}
                label={row.shop}
                values={[
                  row.received,
                  row.sent ? -row.sent : 0,
                  row.net,
                  ...(sheet.shopStock.onRoad >= 1 ? [row.onRoad] : []),
                  row.onShelf + row.onRoad,
                ]}
              />
            ))}
            <Total
              label={sheet.branchId ? "Total" : "Every shop"}
              values={[
                sheet.shopStock.received,
                sheet.shopStock.sent ? -sheet.shopStock.sent : 0,
                sheet.shopStock.received - sheet.shopStock.sent,
                ...(sheet.shopStock.onRoad >= 1 ? [sheet.shopStock.onRoad] : []),
                sheet.shopStock.rows.reduce((sum, row) => sum + row.onShelf + row.onRoad, 0),
              ]}
            />
          </tbody>
        </Statement>
      ) : null}

      {sheet.cashHeldForBills > 0 ? (
        <p className="rounded-lg bg-info-soft px-4 py-3 text-sm text-info">
          {naira(sheet.cashHeldForBills)} of the cash in the tills is held for shop bills waiting for a yes. It is still counted as cash until a bill is approved.
        </p>
      ) : null}

      {sheet.negative.length > 0 ? (
        <p className="flex gap-2 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            {sheet.negative.join(" and ")} {sheet.negative.length === 1 ? "is" : "are"} below zero. More was recorded as paid out than ever came in: usually
            supplier payments made from money the system never saw come in (post it as Owner&apos;s money put in on Corrections), or opening balances not
            entered on Money in & out.
          </span>
        </p>
      ) : null}

      {/* The records most likely behind the gap, found by the system. */}
      {!sheet.past && errors.length > 0 ? (
        <SectionCard
          title="Records that look typed wrong"
          description="Found by comparing each record with the rest of the books. Put each one right at its source (the button opens it) and the figure above moves with it. Largest first."
          actions={
            <Link href="/accounts/corrections" className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline print:hidden">
              All corrections <ArrowRight className="h-3.5 w-3.5" aria-hidden />
            </Link>
          }
        >
          <ul className="divide-y divide-border/60">
            {errors.slice(0, 12).map((row) => (
              <li key={row.key} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <SearchCheck className="h-4 w-4 shrink-0 text-warning" aria-hidden />
                    {row.title}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">{row.detail}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">How to fix: </span>
                    {row.fix}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-3 sm:flex-col sm:items-end">
                  <span className="text-sm font-semibold tabular-nums">{naira(Math.abs(row.amount))}</span>
                  <Link href={row.href} className="text-sm font-medium text-primary hover:underline print:hidden">
                    Open
                  </Link>
                </div>
              </li>
            ))}
          </ul>
          {errors.length > 12 ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {errors.length - 12} more on <Link href="/accounts/corrections" className="text-primary hover:underline">Corrections</Link>.
            </p>
          ) : null}
        </SectionCard>
      ) : null}

      {!sheet.check.balanced ? (
        <div className="grid gap-4 xl:grid-cols-2">
          <Statement
            title="Check 1: the stock"
            term="Stock roll-forward"
            description="Stock worked out from its papers, set against the shelf. Every phone or item should have arrived on an opening record or a supplier bill."
          >
            <Columns labels={["Amount"]} />
            <tbody>
              <Row indent label="Opening stock" values={[sheet.check.stock.opening]} />
              <Row indent label="Plus goods bought on supplier bills (less sent back)" href="/purchases" values={[sheet.check.stock.billed]} />
              <Row indent label="Less cost of the goods sold" href="/profits" values={[-sheet.check.stock.costSold]} />
              <Row indent label="Plus or less stock counts" href="/reconciliation" values={[sheet.check.stock.counts]} />
              {sheet.shopStock.transfers > 0 ? (
                <Row indent label="Plus stock received from other shops, less stock sent" href="/transfers" values={[sheet.check.stock.transfers]} />
              ) : null}
              <Row strong label="Stock the papers explain" values={[sheet.check.stock.fromPapers]} />
              {sheet.check.stock.onRoad >= 1 ? (
                <>
                  <Row indent label="Stock on the shelf, at cost" href="/inventory" values={[sheet.check.stock.onShelf]} />
                  <Row indent label="Plus stock on the road between shops" href="/transfers" values={[sheet.check.stock.onRoad]} />
                  <Row strong label="Stock the shops hold" values={[sheet.check.stock.held]} />
                </>
              ) : (
                <Row strong label="Stock on the shelf, at cost" href="/inventory" values={[sheet.check.stock.onShelf]} />
              )}
              <Total label="Stock gap" values={[sheet.check.stock.gap]} tone={Math.abs(sheet.check.stock.gap) < 100 ? "good" : "bad"} />
            </tbody>
          </Statement>
          <Statement
            title="Check 2: the money"
            term="Unrecorded movements"
            description="What is left of the difference once the stock gap is taken out. It sits in the tills, the banks, or what is owed."
          >
            <Columns labels={["Amount"]} />
            <tbody>
              <Row indent label="Not explained yet" values={[sheet.check.difference]} />
              <Row indent label="Less the stock gap" values={[-sheet.check.stock.gap]} />
              <Total label="Money gap" values={[sheet.check.moneyGap]} tone={Math.abs(sheet.check.moneyGap) < 100 ? "good" : "bad"} />
            </tbody>
          </Statement>
          <div className="rounded-lg border border-border p-4 text-sm xl:col-span-2">
            <p className="font-medium">What usually causes each gap</p>
            <div className="mt-2 grid gap-4 md:grid-cols-2">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Stock gap</p>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                  {sheet.check.stock.gap > 0 ? (
                    <li>Stock on the shelf with no supplier bill or opening record behind it: loaded straight onto Shop stock, or opening stock never entered as opening stock.</li>
                  ) : (
                    <li>A supplier bill typed higher than the goods really cost (an extra zero on a unit cost), or goods billed that are not on the shelf.</li>
                  )}
                  <li>A cost price changed after the goods were bought: the shelf is valued at the new cost, the bill at what was paid.</li>
                  <li>A transfer accepted after the day picked, but dated on it, or stock moved between shops by hand instead of on a transfer.</li>
                </ul>
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Money gap</p>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                  {sheet.check.moneyGap < 0 ? (
                    <li>More paid out than the records say came in: the owner&apos;s own money used to pay suppliers, or opening cash and bank balances not entered.</li>
                  ) : (
                    <li>More money than the records explain: the owner&apos;s money put in, or a payment recorded twice.</li>
                  )}
                  <li>Money the owner took out, or a cost paid but never entered as a shop bill.</li>
                  <li>Owner&apos;s money in or out is posted on Corrections as an adjusting entry, with the bank statement as the proof.</li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* Month-end close */}
      {!sheet.past ? (
        <div id="close" className="scroll-mt-20">
          <SectionCard
            title="Closing the books"
            description="Once a month the CEO, the main admin or the Accountant freezes these figures. The Internal Auditor checks them against the bank statements and the stock count, then signs them off. The person who closed cannot sign off their own close."
            actions={closeData.canClose ? <CloseBooksForm scope={sheet.scope} /> : null}
          >
            {closeData.closes.length === 0 ? (
              <p className="text-sm text-muted-foreground">The books have not been closed yet for {sheet.scope.toLowerCase()}.</p>
            ) : (
              <ul className="divide-y divide-border/60">
                {closeData.closes.map((close) => (
                  <li key={close.key} className="py-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="flex flex-wrap items-center gap-2 font-medium">
                          <Lock className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                          {periodLabel(close.businessDate, close.businessDate)}
                          {close.signedOff ? <TonePill tone="success">Signed off</TonePill> : <TonePill tone="warning">Waiting for the auditor</TonePill>}
                        </p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          Closed by {close.closedBy.name} ({ROLE_LABELS[close.closedBy.role as UserRole] ?? close.closedBy.role}), {formatShopWhen(close.closedAt)}
                          {close.note ? ` · “${close.note}”` : ""}
                        </p>
                        {close.signedOff ? (
                          <p className="mt-0.5 flex items-center gap-1 text-xs text-success">
                            <BadgeCheck className="h-3.5 w-3.5" aria-hidden />
                            Signed off by {close.signedOff.name}, {formatShopWhen(close.signedOff.at)}
                            {close.signedOff.note ? ` · “${close.signedOff.note}”` : ""}
                          </p>
                        ) : null}
                      </div>
                      <div className="grid grid-cols-3 gap-4 text-right text-xs">
                        <div>
                          <p className="text-muted-foreground">Own</p>
                          <p className="font-medium tabular-nums">{naira(close.totals.assets)}</p>
                        </div>
                        <div>
                          <p className="text-muted-foreground">Owe</p>
                          <p className="font-medium tabular-nums">{naira(close.totals.liabilities)}</p>
                        </div>
                        <div>
                          <p className="text-muted-foreground">Equity</p>
                          <p className="font-semibold tabular-nums">{naira(close.totals.worth)}</p>
                        </div>
                      </div>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {periodLabel(close.month.from, close.month.to)}: net sales {naira(close.month.netSales)}, gross profit {naira(close.month.gross)}, shop bills{" "}
                      {naira(close.month.operating)}, net profit {naira(close.month.net)}.
                      {Math.abs(close.totals.difference) >= 100 ? ` Not explained at close: ${naira(close.totals.difference)}.` : " Balanced at close."}
                    </p>
                    {!close.signedOff && closeData.canSignOff ? <SignOffForm closeKey={close.key} /> : null}
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>
      ) : null}
    </div>
  )
}

function sheetRows(sheet: BalanceSheet): Array<Array<string | number>> {
  const out: Array<Array<string | number>> = [[`Balance sheet, ${sheet.scope}, as at ${sheet.asOf}`, "", ""], ["Section", "Line", "Amount (₦)"]]
  const add = (section: string, rows: Line[]) => {
    for (const row of rows) {
      out.push([section, row.label, Math.round(row.amount)])
      for (const child of row.children ?? []) out.push([section, `   ${child.label}`, Math.round(child.amount)])
    }
  }
  add("Assets", sheet.assets)
  out.push(["Assets", "Total assets", Math.round(sheet.totalAssets)])
  add("Liabilities", sheet.liabilities)
  out.push(["Liabilities", "Total liabilities", Math.round(sheet.totalLiabilities)])
  add("Owner's equity", sheet.equity)
  out.push(["Owner's equity", "Total owner's equity", Math.round(sheet.totalEquity)])
  out.push(["", "Total liabilities and owner's equity", Math.round(sheet.totalLiabilities + sheet.totalEquity)])
  if (sheet.shopStock.rows.length > 1 || sheet.shopStock.transfers > 0) {
    out.push([], ["Stock by shop", "Shop", "Received from other shops (₦)", "Sent to other shops (₦)", "Net moved (₦)", "On the road (₦)", "Stock held (₦)"])
    for (const row of sheet.shopStock.rows) {
      out.push(["Stock by shop", row.shop, Math.round(row.received), Math.round(row.sent), Math.round(row.net), Math.round(row.onRoad), Math.round(row.onShelf + row.onRoad)])
    }
  }
  return out
}

function FragmentRows({ row, values, tone }: { row: Line; values: Array<number | null | string>; tone?: "good" | "bad" }) {
  return (
    <>
      <Row label={row.label} hint={row.hint} href={row.href} values={values} tone={tone ?? (row.amount < 0 ? "bad" : undefined)} />
      {row.children?.map((child) => (
        <Row key={child.label} indent label={child.label} values={[child.amount, ...values.slice(1).map(() => "")]} />
      ))}
    </>
  )
}
