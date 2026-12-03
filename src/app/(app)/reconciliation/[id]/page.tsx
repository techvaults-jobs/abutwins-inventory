import { notFound } from "next/navigation"
import { AlertTriangle, BadgeCheck, Clock, XCircle } from "lucide-react"
import { getReconciliationReport, type ReconciliationReport } from "@/app/actions/finance"
import { DocumentLetterhead } from "@/components/document-letterhead"
import { LedgerStatement, formatLedgerAmount, type LedgerLine } from "@/components/ledger-statement"
import { PageHeader, StatCard } from "@/components/shared"
import { formatShopWhen, watDayKey } from "@/lib/lagos-day"
import { letterheadFromSettings } from "@/lib/letterhead"
import { getAppSettings } from "@/lib/settings"
import { cn, formatCurrency } from "@/lib/utils"
import { ReportDecision, ReportExtract } from "./report-actions"

export const dynamic = "force-dynamic"

const units = (value: number) => value.toLocaleString("en-NG")
const signed = (value: number) =>
  value > 0.5 ? `+${formatCurrency(value)}` : value < -0.5 ? `−${formatCurrency(-value)}` : formatCurrency(0)

export default async function StockCountReportPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const [report, settings] = await Promise.all([getReconciliationReport(id), getAppSettings()])
  if (!report) notFound()
  const brand = letterheadFromSettings(settings)
  const s = report.summary
  const approved = report.status === "APPROVED"
  const priceWord = report.atCost ? "cost" : "selling price"
  const netLabel =
    s.netValue < -0.5 ? "Net stock shortage (−)" : s.netValue > 0.5 ? "Net stock excess (+)" : "Net stock shortage (−) or excess (+)"
  const netUnits = s.excessUnits - s.shortageUnits

  const lines: LedgerLine[] = [
    { kind: "section", label: "On the system" },
    {
      kind: "subtotal",
      label: "System stock value",
      sub: `What the system showed for ${units(s.items)} items before the count`,
      values: [units(s.systemUnits), s.systemValue],
    },
    { kind: "section", label: "What the count found" },
    {
      kind: "item",
      label: "Add: stock excess on count",
      sub: `${report.excess.length} item${report.excess.length === 1 ? "" : "s"} more on the shelf than the system showed`,
      values: [`+${units(s.excessUnits)}`, s.excessValue],
      tone: s.excessValue > 0.5 ? "good" : undefined,
    },
    {
      kind: "item",
      label: "Less: stock shortage on count",
      sub: `${report.shortage.length} item${report.shortage.length === 1 ? "" : "s"} fewer on the shelf than the system showed`,
      values: [`−${units(s.shortageUnits)}`, -s.shortageValue],
      tone: s.shortageValue > 0.5 ? "bad" : undefined,
    },
    {
      kind: "subtotal",
      label: netLabel,
      sub:
        s.netValue < -0.5
          ? "A net shortage is a loss: it comes off the net profit"
          : s.netValue > 0.5
            ? "A net excess raises the closing stock as stock surplus"
            : "The shelf matches the system",
      values: [netUnits > 0 ? `+${units(netUnits)}` : netUnits < 0 ? `−${units(-netUnits)}` : "0", s.netValue],
      tone: s.netValue < -0.5 ? "bad" : s.netValue > 0.5 ? "good" : undefined,
    },
    {
      kind: "total",
      label: "Net stock value",
      sub: "Stock value counted on the shelf: system value plus excess, less shortage",
      values: [units(s.countedUnits), s.countedValue],
    },
  ]

  const fileBase = `stock-count-${report.shop.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${watDayKey(new Date(report.countedAt))}-${report.ref}`

  return (
    <div className="space-y-6">
      <PageHeader
        backHref="/reconciliation"
        title={`Stock count report · ${report.ref}`}
        description={`${report.shop} · counted ${formatShopWhen(report.countedAt)} by ${report.countedBy}. Valued at ${priceWord}.`}
        actions={<ReportExtract approved={approved} filename={fileBase} rows={sheetRows(report, brand.name)} />}
      />

      <StatusBanner report={report} />

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4 print:hidden">
        <StatCard
          label="System stock value"
          value={formatCurrency(s.systemValue)}
          hint={`${units(s.systemUnits)} units on the system`}
          exact
        />
        <StatCard
          label="Excess counted value"
          value={signed(s.excessValue)}
          hint={`+${units(s.excessUnits)} units on ${report.excess.length} items`}
          tone="success"
          exact
        />
        <StatCard
          label="Stock shortage value"
          value={signed(-s.shortageValue)}
          hint={`−${units(s.shortageUnits)} units on ${report.shortage.length} items`}
          tone="danger"
          exact
        />
        <StatCard
          lead
          label="Net stock value"
          value={formatCurrency(s.countedValue)}
          hint={`${netLabel.replace(/ \(.*\)$/, "")}: ${signed(s.netValue)}`}
          exact
        />
      </div>

      {/* The paper copy: letterhead and who did what, on screen and on print. */}
      <section className="surface-card overflow-hidden print:border print:border-slate-300">
        <DocumentLetterhead
          brand={brand}
          documentKind="Stock count report"
          documentTitle={`Stock count ${report.ref}`}
          meta={[report.shop, formatShopWhen(report.countedAt)]}
        />
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 px-5 py-4 text-sm sm:grid-cols-3 lg:grid-cols-6">
          <Meta label="Shop" value={report.shop} />
          <Meta label="Count reference" value={report.ref} mono />
          <Meta label="Counted by" value={report.countedBy} />
          <Meta label="Counted on" value={formatShopWhen(report.countedAt)} />
          <Meta label={report.status === "REJECTED" ? "Rejected by" : "Approved by"} value={report.approvedBy ?? "Waiting"} />
          <Meta
            label={report.status === "REJECTED" ? "Rejected on" : "Approved on"}
            value={report.approvedAt ? formatShopWhen(report.approvedAt) : "—"}
          />
        </dl>
        {report.notes ? (
          <p className="mx-5 mb-4 rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Note: </span>
            {report.notes}
          </p>
        ) : null}
      </section>

      <LedgerStatement
        title="Count summary"
        term="Stock reconciliation"
        description={`Every figure at ${priceWord}${report.atCost ? ", at the cost each item carried when it was counted. These are the figures on Profit & loss and the balance sheet." : "."}`}
        columns={[{ label: "Units" }, { label: "Value", split: true }]}
        lines={lines}
      />

      <CountLines
        title="Stock excess on count"
        description="More on the shelf than the system showed."
        tone="good"
        rows={report.excess}
        total={s.excessValue}
        priceWord={priceWord}
        empty="Nothing was found extra."
      />
      <CountLines
        title="Stock shortage on count"
        description="Fewer on the shelf than the system showed."
        tone="bad"
        rows={report.shortage}
        total={-s.shortageValue}
        priceWord={priceWord}
        empty="Nothing was found short."
      />

      <details className="surface-card group overflow-hidden print:hidden">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-4">
          <span>
            <span className="font-semibold">Every item counted</span>
            <span className="ml-2 text-xs text-muted-foreground">
              {units(s.items)} items · {units(s.systemUnits)} on the system, {units(s.countedUnits)} counted
            </span>
          </span>
          <span className="text-xs font-medium text-primary group-open:hidden">Show</span>
          <span className="hidden text-xs font-medium text-primary group-open:inline">Hide</span>
        </summary>
        <LinesTable rows={report.lines} priceWord={priceWord} />
      </details>

      {/* Only on paper: somewhere to sign. */}
      <div className="hidden grid-cols-3 gap-8 border-t pt-8 print:grid">
        {["Counted by", "Checked by (Internal Auditor)", "Approved by (Manager / CEO)"].map((title) => (
          <div key={title} className="space-y-6">
            <p className="text-xs font-semibold uppercase">{title}</p>
            <div className="h-8 w-48 border-b border-black" />
            <p className="text-xs">Signature and date</p>
          </div>
        ))}
      </div>
    </div>
  )
}

function StatusBanner({ report }: { report: ReconciliationReport }) {
  const s = report.summary
  if (report.status === "APPROVED") {
    return (
      <div className="flex gap-3 rounded-lg border border-success/30 bg-success-soft px-4 py-3 text-sm print:hidden">
        <BadgeCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
        <p className="text-success">
          <span className="font-medium">Approved</span>
          {report.approvedBy ? ` by ${report.approvedBy}` : ""}
          {report.approvedAt ? `, ${formatShopWhen(report.approvedAt)}` : ""}. The shelf was set by these differences. This report can be
          downloaded and printed.
        </p>
      </div>
    )
  }
  if (report.status === "REJECTED") {
    return (
      <div className="flex gap-3 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm print:hidden">
        <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />
        <p className="text-danger">
          <span className="font-medium">Rejected</span>
          {report.approvedBy ? ` by ${report.approvedBy}` : ""}. Nothing on the shelf changed. Count the shop again on Stock count.
        </p>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-warning/30 bg-warning-soft px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between print:hidden">
      <div className="flex gap-3">
        <Clock className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
        <p className="text-warning">
          <span className="font-medium">Waiting for approval.</span> The shelf has not changed yet. The report opens for download and
          printing once a manager approves it.
        </p>
      </div>
      {report.pendingApprovalId ? (
        <ReportDecision
          approvalId={report.pendingApprovalId}
          net={signed(s.netValue)}
          items={[
            `Excess: +${units(s.excessUnits)} units, ${signed(s.excessValue)}`,
            `Shortage: −${units(s.shortageUnits)} units, ${signed(-s.shortageValue)}`,
            `Net stock value after: ${formatCurrency(s.countedValue)}`,
          ]}
        />
      ) : null}
    </div>
  )
}

function Meta({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="eyebrow">{label}</dt>
      <dd className={cn("mt-0.5 truncate font-medium", mono && "font-mono")}>{value}</dd>
    </div>
  )
}

function CountLines({
  title,
  description,
  tone,
  rows,
  total,
  priceWord,
  empty,
}: {
  title: string
  description: string
  tone: "good" | "bad"
  rows: ReconciliationReport["lines"]
  total: number
  priceWord: string
  empty: string
}) {
  return (
    <section className="surface-card overflow-hidden print:break-inside-auto">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border px-5 py-4">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
            {tone === "bad" ? (
              <AlertTriangle className="h-4 w-4 text-danger" aria-hidden />
            ) : (
              <BadgeCheck className="h-4 w-4 text-success" aria-hidden />
            )}
            {title}
          </h2>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        <p className={cn("text-lg font-semibold tabular-nums", tone === "good" ? "text-success" : "text-danger")}>
          {formatLedgerAmount(total)}
        </p>
      </div>
      {rows.length ? (
        <LinesTable rows={rows} priceWord={priceWord} withTotal />
      ) : (
        <p className="px-5 py-4 text-sm text-muted-foreground">{empty}</p>
      )}
    </section>
  )
}

function LinesTable({
  rows,
  priceWord,
  withTotal = false,
}: {
  rows: ReconciliationReport["lines"]
  priceWord: string
  withTotal?: boolean
}) {
  const totalValue = rows.reduce((sum, row) => sum + row.varianceValue, 0)
  const totalUnits = rows.reduce((sum, row) => sum + row.variance, 0)
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] text-sm">
        <thead className="bg-muted/40 text-xs text-muted-foreground">
          <tr className="border-b border-border">
            <th className="px-5 py-2.5 text-left font-medium">Item</th>
            <th className="px-3 py-2.5 text-left font-medium">Category</th>
            <th className="px-3 py-2.5 text-right font-medium">System</th>
            <th className="px-3 py-2.5 text-right font-medium">Counted</th>
            <th className="px-3 py-2.5 text-right font-medium">Difference</th>
            <th className="px-3 py-2.5 text-right font-medium capitalize">{priceWord}</th>
            <th className="px-5 py-2.5 text-right font-medium">Value</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {rows.map((row) => (
            <tr key={row.id}>
              <td className="px-5 py-2.5">
                <p className="font-medium">{row.name}</p>
                <p className="text-xs text-muted-foreground">
                  {row.brand ? `${row.brand} · ` : ""}
                  <span className="font-mono">{row.sku}</span>
                </p>
                {row.reason ? <p className="mt-0.5 text-xs text-muted-foreground">{row.reason}</p> : null}
              </td>
              <td className="px-3 py-2.5 text-muted-foreground">{row.category}</td>
              <td className="px-3 py-2.5 text-right tabular-nums">{units(row.expected)}</td>
              <td className="px-3 py-2.5 text-right tabular-nums">{units(row.counted)}</td>
              <td
                className={cn(
                  "px-3 py-2.5 text-right font-semibold tabular-nums",
                  row.variance > 0 ? "text-success" : row.variance < 0 ? "text-danger" : "text-muted-foreground"
                )}
              >
                {row.variance > 0 ? `+${row.variance}` : row.variance}
              </td>
              <td className="px-3 py-2.5 text-right tabular-nums">{formatCurrency(row.unit)}</td>
              <td
                className={cn(
                  "px-5 py-2.5 text-right tabular-nums",
                  row.varianceValue > 0.5 ? "text-success" : row.varianceValue < -0.5 ? "text-danger" : "text-muted-foreground"
                )}
              >
                {row.variance === 0 ? "—" : formatLedgerAmount(row.varianceValue)}
              </td>
            </tr>
          ))}
        </tbody>
        {withTotal ? (
          <tfoot>
            <tr className="border-t-2 border-foreground/60 font-semibold">
              <td className="px-5 py-2.5" colSpan={4}>
                Total
              </td>
              <td className="px-3 py-2.5 text-right tabular-nums">{totalUnits > 0 ? `+${totalUnits}` : totalUnits}</td>
              <td />
              <td className="px-5 py-2.5 text-right tabular-nums">{formatLedgerAmount(totalValue)}</td>
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  )
}

function sheetRows(report: ReconciliationReport, company: string): Array<Array<string | number>> {
  const s = report.summary
  const word = report.atCost ? "cost" : "selling price"
  const line = (row: ReconciliationReport["lines"][number]) => [
    row.name,
    row.sku,
    row.category,
    row.expected,
    row.counted,
    row.variance,
    Math.round(row.unit * 100) / 100,
    Math.round(row.varianceValue * 100) / 100,
    row.reason ?? "",
  ]
  const head = [
    "Item",
    "Item code",
    "Category",
    "System count",
    "Hand count",
    "Difference",
    `Unit ${word} (₦)`,
    "Difference value (₦)",
    "Note",
  ]
  return [
    [company.toUpperCase()],
    [`STOCK COUNT REPORT ${report.ref} · ${report.shop.toUpperCase()}`],
    [`Counted ${formatShopWhen(report.countedAt)} by ${report.countedBy}`],
    [report.approvedAt ? `Approved ${formatShopWhen(report.approvedAt)} by ${report.approvedBy ?? ""}` : "Not approved"],
    [`Valued at ${word}`],
    [],
    ["SUMMARY", "Units", "Value (₦)"],
    ["System stock value", s.systemUnits, Math.round(s.systemValue)],
    ["Add: stock excess on count", s.excessUnits, Math.round(s.excessValue)],
    ["Less: stock shortage on count", -s.shortageUnits, -Math.round(s.shortageValue)],
    [s.netValue < 0 ? "Net stock shortage (-)" : "Net stock excess (+)", s.excessUnits - s.shortageUnits, Math.round(s.netValue)],
    ["Net stock value (counted)", s.countedUnits, Math.round(s.countedValue)],
    [],
    ["STOCK EXCESS ON COUNT"],
    head,
    ...report.excess.map(line),
    [],
    ["STOCK SHORTAGE ON COUNT"],
    head,
    ...report.shortage.map(line),
    [],
    ["EVERY ITEM COUNTED"],
    head,
    ...report.lines.map(line),
  ]
}
