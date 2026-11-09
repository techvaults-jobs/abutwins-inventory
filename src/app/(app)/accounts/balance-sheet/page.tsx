import { redirect } from "next/navigation"
import { AlertTriangle, BadgeCheck, CheckCircle2, Lock } from "lucide-react"
import { getBalanceSheet, getBooksCloses, type BooksClose } from "@/app/actions/accounts"
import { ExportCsv } from "@/components/export-csv"
import { PrintButton } from "@/components/print-button"
import { PageHeader, SectionCard, TonePill } from "@/components/shared"
import { formatShopWhen } from "@/lib/lagos-day"
import { ROLE_LABELS } from "@/lib/roles"
import { cn } from "@/lib/utils"
import type { UserRole } from "@prisma/client"
import { CloseBooksForm, SignOffForm } from "../close-forms"
import { Columns, Heading, naira, periodLabel, Row, Statement, Total } from "../statement"

export const dynamic = "force-dynamic"

export default async function BalanceSheetPage() {
  const [sheet, closeData] = await Promise.all([getBalanceSheet(), getBooksCloses()])
  if (!sheet || !closeData) redirect("/dashboard")

  const lastClose: BooksClose | undefined = closeData.closes[0]
  const before = new Map(lastClose?.lines.map((row) => [row.key, row.amount]) ?? [])
  const compare = Boolean(lastClose)
  const labels = compare ? ["Now", `Closed ${periodLabel(lastClose!.businessDate, lastClose!.businessDate)}`] : ["Now"]
  const cols = (now: number, key?: string, prior?: number) =>
    compare ? [now, key ? (before.has(key) ? (before.get(key) as number) : null) : (prior ?? null)] : [now]

  const csv = [
    ["Section", "Line", "Now", ...(compare ? [`Closed ${lastClose!.businessDate}`] : [])],
    ...sheet.assets.map((row) => ["What we own", row.label, String(Math.round(row.amount)), ...(compare ? [String(Math.round(before.get(row.key) ?? 0))] : [])]),
    ["What we own", "Total", String(Math.round(sheet.totalAssets)), ...(compare ? [String(Math.round(lastClose!.totals.assets))] : [])],
    ...sheet.liabilities.map((row) => ["What we owe", row.label, String(Math.round(row.amount)), ...(compare ? [String(Math.round(before.get(row.key) ?? 0))] : [])]),
    ["What we owe", "Total", String(Math.round(sheet.totalLiabilities)), ...(compare ? [String(Math.round(lastClose!.totals.liabilities))] : [])],
    ["", "What the business is worth", String(Math.round(sheet.worth)), ...(compare ? [String(Math.round(lastClose!.totals.worth))] : [])],
  ]

  return (
    <div className="space-y-6">
      <PageHeader
        title="Balance sheet"
        backHref="/accounts"
        description={`What the business owns and what it owes, right now. ${sheet.scope}. Every line comes from the screen that keeps it; open a line to see the records behind it.`}
        actions={
          <>
            <ExportCsv filename={`balance-sheet-${sheet.asAt.slice(0, 10)}.csv`} label="Extract" rows={csv} />
            <PrintButton label="Print / Save PDF" />
          </>
        }
      />

      <Statement
        title="What we own and what we owe"
        term="Statement of financial position"
        description={`As at ${formatShopWhen(sheet.asAt)}.${compare ? " The second column is the last time the books were closed." : ""}`}
      >
        <Columns labels={labels} />
        <tbody>
          <Heading span={labels.length + 1}>What we own (assets)</Heading>
          {sheet.assets.map((row) => (
            <FragmentRows key={row.key} row={row} values={cols(row.amount, row.key)} />
          ))}
          <Row strong label="Total we own" values={cols(sheet.totalAssets, undefined, lastClose?.totals.assets)} />

          <Heading span={labels.length + 1}>What we owe (liabilities)</Heading>
          {sheet.liabilities.map((row) => (
            <FragmentRows key={row.key} row={row} values={cols(row.amount, row.key)} />
          ))}
          <Row strong label="Total we owe" values={cols(sheet.totalLiabilities, undefined, lastClose?.totals.liabilities)} />

          <Total
            label="What the business is worth (owner's equity)"
            values={compare ? [sheet.worth, lastClose!.totals.worth] : [sheet.worth]}
            tone={sheet.worth < 0 ? "bad" : undefined}
          />
        </tbody>
      </Statement>

      {sheet.cashHeldForBills > 0 ? (
        <p className="rounded-lg bg-info-soft px-4 py-3 text-sm text-info">
          {naira(sheet.cashHeldForBills)} of the cash in the tills is held for shop bills waiting for a yes. It is still counted as cash until a bill is approved.
        </p>
      ) : null}

      {/* The check an accountant does first. */}
      <Statement
        title="Does it balance?"
        term="Reconciliation of equity"
        description="What the business should be worth from its own records (what it started with, plus every naira of profit since) set against what it actually holds above."
      >
        <Columns labels={["Amount"]} />
        <tbody>
          {sheet.check.explain.map((row) => (
            <Row key={row.label} label={row.label} values={[row.amount]} indent />
          ))}
          <Row strong label="What the records say the business should be worth" values={[sheet.check.expected]} />
          <Row strong label="What it actually holds (from the balance sheet)" values={[sheet.check.worth]} />
          <Total label="Difference to explain" values={[sheet.check.difference]} tone={sheet.check.balanced ? "good" : "bad"} />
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
            {sheet.check.balanced ? "The books balance." : `${naira(Math.abs(sheet.check.difference))} is not explained by the records yet.`}
          </p>
          {!sheet.check.balanced ? (
            <p className="mt-1 text-xs text-muted-foreground">The two checks below split it into the part that sits in the stock and the part that sits in the money.</p>
          ) : null}
        </div>
      </div>

      {sheet.negative.length > 0 ? (
        <p className="flex gap-2 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            {sheet.negative.join(" and ")} {sheet.negative.length === 1 ? "is" : "are"} below zero. More was recorded as paid out than ever came in: usually
            supplier payments made from money the system never saw come in (the owner’s own money), or opening balances not entered on Money in & out.
          </span>
        </p>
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
              <Row strong label="Stock the papers explain" values={[sheet.check.stock.fromPapers]} />
              <Row strong label="Stock on the shelf, at cost" href="/inventory" values={[sheet.check.stock.onShelf]} />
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
              <Row indent label="Difference to explain" values={[sheet.check.difference]} />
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
                    <li>Goods billed that are not on the shelf: still on the way, or left without a sale, transfer or count to explain it.</li>
                  )}
                  <li>A cost price changed after the goods were bought: the shelf is valued at the new cost, the bill at what was paid.</li>
                  {sheet.branchId ? <li>One shop in view: stock sent to or received from another shop moves value with no bill.</li> : null}
                </ul>
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Money gap</p>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                  {sheet.check.moneyGap < 0 ? (
                    <li>More paid out than the records say came in: the owner’s own money used to pay suppliers, or opening cash and bank balances not entered.</li>
                  ) : (
                    <li>More money than the records explain: the owner’s money put in, or a payment recorded twice.</li>
                  )}
                  <li>Money the owner took out, or a cost paid but never entered as a shop bill.</li>
                  <li>Shop bills still waiting for a yes are not yet costs, but their cash is still in the till.</li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* Month-end close */}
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
                      {close.signedOff ? (
                        <TonePill tone="success">Signed off</TonePill>
                      ) : (
                        <TonePill tone="warning">Waiting for the auditor</TonePill>
                      )}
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
                      <p className="text-muted-foreground">Worth</p>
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
    </div>
  )
}

function FragmentRows({
  row,
  values,
}: {
  row: { key: string; label: string; hint: string; amount: number; href?: string; children?: Array<{ label: string; amount: number }> }
  values: Array<number | null>
}) {
  return (
    <>
      <Row label={row.label} hint={row.hint} href={row.href} values={values} tone={row.amount < 0 ? "bad" : undefined} />
      {row.children?.map((child) => (
        <Row key={child.label} indent label={child.label} values={[child.amount, ...values.slice(1).map(() => "")]} />
      ))}
    </>
  )
}
