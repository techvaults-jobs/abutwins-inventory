import Link from "next/link"
import { redirect } from "next/navigation"
import type { UserRole } from "@prisma/client"
import { AlertTriangle, ArrowDownRight, ArrowUpRight, CheckCircle2, Info, OctagonAlert } from "lucide-react"
import { getBusinessInsights, type Attention, type BusinessInsights } from "@/app/actions/insights"
import { AgeingBars, BusyHours, PeriodCompare, ProfitBars, TenderSplit } from "@/components/insight-charts"
import { ExportCsv } from "@/components/export-csv"
import { PeriodPicker } from "@/components/period-picker"
import { PageHeader, SectionCard, StatCard, TonePill } from "@/components/shared"
import { UpdatedStamp } from "@/components/updated-stamp"
import { asReportRange, formatWatLong, isWatDayKey, watDayKey } from "@/lib/lagos-day"
import { ROLE_LABELS } from "@/lib/roles"
import { cn, formatCurrency, labelize } from "@/lib/utils"
import { TargetsForm } from "./targets-form"

export const dynamic = "force-dynamic"

function periodText(from: string, to: string) {
  return from === to ? formatWatLong(from) : `${formatWatLong(from)} to ${formatWatLong(to)}`
}

/** "+12% on before" as a chip, green when the move is good for the business. */
function Change({ value, unit = "%", goodWhenUp = true }: { value: number | null; unit?: string; goodWhenUp?: boolean }) {
  if (value === null || !Number.isFinite(value)) {
    return <span className="text-xs text-muted-foreground">Nothing to compare with</span>
  }
  const rounded = Math.round(value * 10) / 10
  if (Math.abs(rounded) < 0.1) return <span className="text-xs text-muted-foreground">Same as before</span>
  const up = rounded > 0
  const good = up === goodWhenUp
  const Icon = up ? ArrowUpRight : ArrowDownRight
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs font-semibold",
        good ? "bg-success-soft text-success" : "bg-danger-soft text-danger"
      )}
    >
      <Icon className="h-3 w-3" aria-hidden />
      {up ? "+" : "−"}
      {Math.abs(rounded)}
      {unit} on before
    </span>
  )
}

const ATTENTION_STYLE: Record<Attention["tone"], { icon: typeof Info; box: string; text: string; label: string }> = {
  danger: { icon: OctagonAlert, box: "border-danger/30 bg-danger-soft", text: "text-danger", label: "Act now" },
  warning: { icon: AlertTriangle, box: "border-warning/30 bg-warning-soft", text: "text-warning", label: "Watch" },
  info: { icon: Info, box: "border-info/30 bg-info-soft", text: "text-info", label: "Note" },
  good: { icon: CheckCircle2, box: "border-success/30 bg-success-soft", text: "text-success", label: "Good news" },
}

function AttentionList({ items }: { items: Attention[] }) {
  if (items.length === 0) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />
        Nothing stands out in this period. Sales, margins, stock age, debts and stock counts are all inside the usual range.
      </p>
    )
  }
  return (
    <ul className="grid gap-2 lg:grid-cols-2">
      {items.map((item) => {
        const style = ATTENTION_STYLE[item.tone]
        const Icon = style.icon
        const body = (
          <>
            <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", style.text)} aria-hidden />
            <div className="min-w-0">
              <p className={cn("text-[11px] font-semibold uppercase tracking-wide", style.text)}>{style.label}</p>
              <p className="text-sm font-medium text-foreground">{item.title}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{item.detail}</p>
            </div>
          </>
        )
        return (
          <li key={item.title}>
            {item.href ? (
              <Link href={item.href} className={cn("flex gap-3 rounded-lg border px-4 py-3 transition hover:opacity-90", style.box)}>
                {body}
              </Link>
            ) : (
              <div className={cn("flex gap-3 rounded-lg border px-4 py-3", style.box)}>{body}</div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function Th({ children, right = false }: { children: React.ReactNode; right?: boolean }) {
  return <th className={cn("whitespace-nowrap px-3 py-2.5 font-medium", right && "text-right")}>{children}</th>
}

function Td({ children, right = false, className }: { children: React.ReactNode; right?: boolean; className?: string }) {
  return <td className={cn("whitespace-nowrap px-3 py-2.5", right && "text-right tabular-nums", className)}>{children}</td>
}

function Points({ value }: { value: number | null }) {
  if (value === null || Math.abs(value) < 0.1) return null
  return (
    <span className={cn("ml-1 text-xs", value > 0 ? "text-success" : "text-danger")}>
      {value > 0 ? "▲" : "▼"}
      {Math.abs(value)}
    </span>
  )
}

function Progress({ value, onTrack }: { value: number | null; onTrack: boolean | null }) {
  if (value === null) return <span className="text-xs text-muted-foreground">No target set</span>
  return (
    <div className="min-w-[9rem]">
      <div className="h-2 w-full overflow-hidden rounded bg-muted">
        <div
          className={cn("h-full rounded", onTrack ? "bg-success" : "bg-warning")}
          style={{ width: `${Math.min(100, Math.max(0, value))}%` }}
        />
      </div>
      <p className={cn("mt-1 text-xs", onTrack ? "text-success" : "text-warning")}>
        {value}% so far · {onTrack ? "on track" : "behind pace"}
      </p>
    </div>
  )
}

export default async function BusinessInsightsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; date?: string; from?: string }>
}) {
  const params = await searchParams
  const range = asReportRange(params.range)
  const date = params.date && isWatDayKey(params.date) ? params.date : watDayKey()
  const from = range === "custom" && params.from && isWatDayKey(params.from) ? params.from : undefined
  const data = await getBusinessInsights(range, date, from)
  if (!data) redirect("/dashboard")

  return <InsightsView data={data} range={range} />
}

function InsightsView({ data, range }: { data: BusinessInsights; range: ReturnType<typeof asReportRange> }) {
  const { headline, period, previous, month } = data
  const monthName = new Intl.DateTimeFormat("en-NG", { month: "long", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${month.from}T00:00:00Z`)
  )
  const monthOver = month.daysGone >= month.days

  const shopCsv = [
    ["Shop", "Sales", "Change on before %", "Kept", "Margin %", "Invoices", "Average sale", "Discounts", "Returned", "Bills", "Left after bills", "Stock at cost", "Days of stock"],
    ...data.shops.map((row) => [
      row.shop,
      String(Math.round(row.sales)),
      row.salesChange === null ? "" : String(Math.round(row.salesChange * 10) / 10),
      String(Math.round(row.profit)),
      String(row.margin),
      String(row.invoices),
      String(Math.round(row.avgSale)),
      String(Math.round(row.discount)),
      String(Math.round(row.returnedValue)),
      String(Math.round(row.bills)),
      String(Math.round(row.net)),
      String(Math.round(row.stockValue)),
      row.daysOfStock === null ? "" : String(row.daysOfStock),
    ]),
  ]
  const staffCsv = [
    ["Name", "Job", "Shop", "Sales", "Kept", "Margin %", "Invoices", "Average sale", "Pieces", "Discounts", "Discount %", "Lines under cost", "Lost under cost", "Price changed", "Returned"],
    ...data.staff.map((row) => [
      row.name,
      ROLE_LABELS[row.role as UserRole] ?? row.role,
      row.shop,
      String(Math.round(row.sales)),
      String(Math.round(row.profit)),
      String(row.margin),
      String(row.invoices),
      String(Math.round(row.avgSale)),
      String(row.pieces),
      String(Math.round(row.discount)),
      String(row.discountShare),
      String(row.belowCostLines),
      String(Math.round(row.belowCostLoss)),
      String(row.priceChangedLines),
      String(Math.round(row.returnedValue)),
    ]),
  ]
  const ageingCsv = [
    ["IMEI", "Item", "Shop", "Days in shop", "Cost"],
    ...data.stock.oldPhones.map((row) => [row.imei, row.item, row.shop, String(row.days), String(row.cost)]),
  ]

  return (
    <div className="space-y-6">
      <PageHeader
        title="Business insights"
        backHref="/owner"
        description={`Where the business is heading: ${periodText(period.from, period.to)}, compared with ${range === "month" ? "the same days of last month" : "the same number of days just before"} (${periodText(previous.from, previous.to)}). ${data.allShops ? "Every shop." : "One shop."}`}
        actions={<UpdatedStamp at={new Date().toISOString()} />}
      />

      <PeriodPicker range={range} from={period.from} date={period.to} />

      {/* What the CEO should look at first, worked out from every section below. */}
      <SectionCard title="Needs your attention" description="Worked out from the figures on this page, most serious first.">
        <AttentionList items={data.attention} />
      </SectionCard>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard lead label="Sales" value={formatCurrency(headline.sales.value)} hint="What the goods fetched, returns taken out" note={<Change value={headline.sales.change} />} />
        <StatCard label="Kept after cost" value={formatCurrency(headline.profit.value)} hint={`${headline.margin.value}% margin`} note={<Change value={headline.profit.change} />} />
        <StatCard
          label="Left after shop bills"
          value={formatCurrency(headline.net.value)}
          tone={headline.net.value < 0 ? "danger" : "neutral"}
          hint={`${formatCurrency(headline.expenses.value)} in approved bills`}
          note={<Change value={headline.net.change} />}
        />
        <StatCard
          label="Margin"
          value={`${headline.margin.value}%`}
          hint={headline.sales.before > 0 ? `Was ${headline.margin.before}%` : "No sales in the period before"}
          note={<Change value={headline.margin.points} unit=" pts" />}
        />
        <StatCard label="Invoices" value={headline.invoices.value.toLocaleString("en-NG")} hint={`${headline.pieces.value.toLocaleString("en-NG")} pieces sold`} note={<Change value={headline.invoices.change} />} />
        <StatCard label="Average sale" value={formatCurrency(headline.avgSale.value)} hint="Sales divided by invoices" note={<Change value={headline.avgSale.change} />} />
        <StatCard label="Shop bills" value={formatCurrency(headline.expenses.value)} hint="Approved, dated in the period" note={<Change value={headline.expenses.change} goodWhenUp={false} />} />
        <StatCard
          label="Days of stock"
          value={data.stock.daysOfStock === null ? "—" : String(data.stock.daysOfStock)}
          hint={`${formatCurrency(data.stock.value)} at cost, at this period's selling pace`}
        />
      </div>

      <SectionCard
        title="This period against the one before"
        description="Money taken each day. The dashed line is the same day of the period before, so a slow week shows at a glance."
      >
        <PeriodCompare data={data.compare} />
      </SectionCard>

      {/* Targets and the month's pace */}
      <SectionCard
        title={`${monthName}: targets and pace`}
        description={
          monthOver
            ? "How the month finished against its targets."
            : `Day ${month.daysGone} of ${month.days}. The forecast carries this month's daily pace to the end of the month; it is an estimate.`
        }
        actions={data.canSetTargets ? <TargetsForm shops={data.pace} /> : null}
        flush
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead className="bg-muted/40 text-left text-muted-foreground">
              <tr className="border-b border-border">
                <Th>Shop</Th>
                <Th right>Sold so far</Th>
                <Th right>{monthOver ? "Month total" : "Forecast for the month"}</Th>
                <Th right>Last month</Th>
                <Th right>Target</Th>
                <Th>Progress</Th>
                <Th right>Needed per day</Th>
              </tr>
            </thead>
            <tbody>
              {data.pace.map((row) => (
                <tr key={row.branchId} className="border-b border-border/60">
                  <Td className="font-medium">{row.shop}</Td>
                  <Td right>{formatCurrency(row.salesSoFar)}</Td>
                  <Td right>{formatCurrency(row.forecastSales)}</Td>
                  <Td right>
                    {formatCurrency(row.lastMonthSales)}
                    {row.lastMonthSales > 0 ? (
                      <span className={cn("ml-1 text-xs", row.forecastSales >= row.lastMonthSales ? "text-success" : "text-danger")}>
                        {row.forecastSales >= row.lastMonthSales ? "▲" : "▼"}
                      </span>
                    ) : null}
                  </Td>
                  <Td right>{row.targetSales ? formatCurrency(row.targetSales) : "—"}</Td>
                  <Td>
                    <Progress value={row.progress} onTrack={row.onTrack} />
                  </Td>
                  <Td right>{row.targetSales && !monthOver ? formatCurrency(row.neededPerDay) : "—"}</Td>
                </tr>
              ))}
              {data.pace.length > 1 ? (
                <tr className="bg-muted/30 font-semibold">
                  <Td>All shops</Td>
                  <Td right>{formatCurrency(data.paceTotals.salesSoFar)}</Td>
                  <Td right>{formatCurrency(data.paceTotals.forecastSales)}</Td>
                  <Td right>{formatCurrency(data.paceTotals.lastMonthSales)}</Td>
                  <Td right>{data.paceTotals.targetSales ? formatCurrency(data.paceTotals.targetSales) : "—"}</Td>
                  <Td>
                    {data.paceTotals.targetSales ? (
                      <Progress
                        value={Math.round((data.paceTotals.salesSoFar / data.paceTotals.targetSales) * 1000) / 10}
                        onTrack={data.paceTotals.forecastSales >= data.paceTotals.targetSales}
                      />
                    ) : (
                      <span className="text-xs font-normal text-muted-foreground">No target set</span>
                    )}
                  </Td>
                  <Td right>—</Td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {data.paceTotals.targetProfit > 0 ? (
          <p className="border-t border-border px-5 py-3 text-sm text-muted-foreground">
            Kept after cost so far: <span className="font-medium text-foreground">{formatCurrency(data.paceTotals.profitSoFar)}</span> of a{" "}
            {formatCurrency(data.paceTotals.targetProfit)} target, on course for {formatCurrency(data.paceTotals.forecastProfit)}.
          </p>
        ) : null}
      </SectionCard>

      {/* Shop league table */}
      <SectionCard
        title="Shop scorecard"
        description="Ranked by what each shop left after its own bills. Days of stock is the shop's stock at cost over the cost it sold per day."
        actions={<ExportCsv filename={`shop-scorecard-${period.from}-${period.to}.csv`} label="Extract" rows={shopCsv} />}
        flush
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[960px] text-sm">
            <thead className="bg-muted/40 text-left text-muted-foreground">
              <tr className="border-b border-border">
                <Th>#</Th>
                <Th>Shop</Th>
                <Th right>Sales</Th>
                <Th right>Kept</Th>
                <Th right>Margin</Th>
                <Th right>Invoices</Th>
                <Th right>Average sale</Th>
                <Th right>Discounts</Th>
                <Th right>Returned</Th>
                <Th right>Bills</Th>
                <Th right>Left after bills</Th>
                <Th right>Days of stock</Th>
              </tr>
            </thead>
            <tbody>
              {data.shops.map((row, index) => (
                <tr key={row.branchId} className="border-b border-border/60">
                  <Td className="text-muted-foreground">{index + 1}</Td>
                  <Td className="font-medium">{row.shop}</Td>
                  <Td right>
                    {formatCurrency(row.sales)}
                    {row.salesChange !== null ? (
                      <span className={cn("ml-1 text-xs", row.salesChange >= 0 ? "text-success" : "text-danger")}>
                        {row.salesChange >= 0 ? "+" : "−"}
                        {Math.abs(Math.round(row.salesChange))}%
                      </span>
                    ) : null}
                  </Td>
                  <Td right>{formatCurrency(row.profit)}</Td>
                  <Td right>
                    {row.margin}%<Points value={row.marginPoints} />
                  </Td>
                  <Td right>{row.invoices}</Td>
                  <Td right>{formatCurrency(row.avgSale)}</Td>
                  <Td right>{formatCurrency(row.discount)}</Td>
                  <Td right>
                    {formatCurrency(row.returnedValue)}
                    {row.returnRate > 0 ? <span className="ml-1 text-xs text-muted-foreground">{row.returnRate}%</span> : null}
                  </Td>
                  <Td right>{formatCurrency(row.bills)}</Td>
                  <Td right className={cn("font-semibold", row.net < 0 && "text-danger")}>
                    {formatCurrency(row.net)}
                  </Td>
                  <Td right>{row.daysOfStock === null ? "—" : row.daysOfStock}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>

      {/* Staff */}
      <div id="staff" className="scroll-mt-20">
        <SectionCard
          title="Staff scorecard"
          description="Everyone who made a sale in the period. Discounts are what came off the standard price; under cost means the line fetched less than it cost us."
          actions={<ExportCsv filename={`staff-scorecard-${period.from}-${period.to}.csv`} label="Extract" rows={staffCsv} />}
          flush
        >
          {data.staff.length === 0 ? (
            <p className="px-5 py-6 text-sm text-muted-foreground">Nobody made a sale in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] text-sm">
                <thead className="bg-muted/40 text-left text-muted-foreground">
                  <tr className="border-b border-border">
                    <Th>Name</Th>
                    <Th right>Sales</Th>
                    <Th right>Kept</Th>
                    <Th right>Margin</Th>
                    <Th right>Invoices</Th>
                    <Th right>Average sale</Th>
                    <Th right>Discounts</Th>
                    <Th right>Under cost</Th>
                    <Th right>Price changed</Th>
                  </tr>
                </thead>
                <tbody>
                  {data.staff.map((row) => (
                    <tr key={row.userId} className="border-b border-border/60">
                      <Td>
                        <p className="font-medium">{row.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {ROLE_LABELS[row.role as UserRole] ?? row.role} · {row.shop}
                        </p>
                      </Td>
                      <Td right>{formatCurrency(row.sales)}</Td>
                      <Td right>{formatCurrency(row.profit)}</Td>
                      <Td right>{row.margin}%</Td>
                      <Td right>{row.invoices}</Td>
                      <Td right>{formatCurrency(row.avgSale)}</Td>
                      <Td right>
                        {formatCurrency(row.discount)}
                        {row.discountShare >= 1 ? (
                          <span className={cn("ml-1 text-xs", row.discountShare >= 5 ? "text-warning" : "text-muted-foreground")}>
                            {row.discountShare}%
                          </span>
                        ) : null}
                      </Td>
                      <Td right>
                        {row.belowCostLines > 0 ? (
                          <TonePill tone="danger">
                            {row.belowCostLines} · −{formatCurrency(row.belowCostLoss)}
                          </TonePill>
                        ) : (
                          <span className="text-muted-foreground">0</span>
                        )}
                      </Td>
                      <Td right>{row.priceChangedLines}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>
      </div>

      {/* Money stuck on the shelf */}
      <div id="ageing" className="scroll-mt-20">
        <SectionCard
          title="Money sitting on the shelf"
          description={`${formatCurrency(data.stock.value)} of stock at cost. ${formatCurrency(data.stock.agedValue)} of it has waited more than 60 days. Phones lose value every month they wait, so the oldest are the ones to price to move.`}
          actions={
            data.stock.oldPhones.length > 0 ? (
              <ExportCsv filename={`oldest-phones-${watDayKey()}.csv`} label="Extract oldest phones" rows={ageingCsv} />
            ) : null
          }
        >
          <AgeingBars data={data.stock.ageing} />
          <div className="mt-5 grid gap-5 lg:grid-cols-2">
            <div>
              <h3 className="mb-2 text-sm font-semibold">Oldest phones in the shops</h3>
              {data.stock.oldPhones.length === 0 ? (
                <p className="text-sm text-muted-foreground">No phones on the shelf.</p>
              ) : (
                <ul className="divide-y divide-border/60 text-sm">
                  {data.stock.oldPhones.slice(0, 8).map((row) => (
                    <li key={row.id} className="flex items-center gap-3 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">{row.item}</p>
                        <p className="text-xs text-muted-foreground">
                          {row.imei} · {row.shop}
                        </p>
                      </div>
                      <TonePill tone={row.days > 90 ? "danger" : row.days > 60 ? "warning" : "neutral"}>{row.days} days</TonePill>
                      <span className="w-28 text-right tabular-nums">{formatCurrency(row.cost)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h3 className="mb-2 text-sm font-semibold">Other goods not sold in 60 days</h3>
              {data.stock.slowItems.length === 0 ? (
                <p className="text-sm text-muted-foreground">Every accessory and other item has sold in the last 60 days.</p>
              ) : (
                <ul className="divide-y divide-border/60 text-sm">
                  {data.stock.slowItems.slice(0, 8).map((row) => (
                    <li key={row.item} className="flex items-center gap-3 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">{row.item}</p>
                        <p className="text-xs text-muted-foreground">
                          {row.inShop} in shop · {row.category} · {row.neverSold ? `never sold, added ${row.days} days ago` : `last sold ${row.days} days ago`}
                        </p>
                      </div>
                      <span className="w-28 text-right tabular-nums">{formatCurrency(row.value)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </SectionCard>
      </div>

      {/* Where the profit comes from */}
      <div className="grid gap-4 xl:grid-cols-2">
        <SectionCard title="Profit by brand" description="What each brand left after cost in the period.">
          {data.byBrand.length === 0 ? <p className="text-sm text-muted-foreground">No sales in this period.</p> : <ProfitBars data={data.byBrand} />}
        </SectionCard>
        <SectionCard title="Profit by kind of goods" description="Phones, laptops, accessories and the rest.">
          {data.byCategory.length === 0 ? <p className="text-sm text-muted-foreground">No sales in this period.</p> : <ProfitBars data={data.byCategory} />}
        </SectionCard>
      </div>

      <SectionCard
        title="How concentrated the profit is"
        description="The few items that carry the business are the ones never to run out of. Items that lost money should be repriced or dropped."
      >
        {data.pareto.itemsSold === 0 ? (
          <p className="text-sm text-muted-foreground">No sales in this period.</p>
        ) : (
          <div className="grid gap-5 lg:grid-cols-[minmax(0,18rem)_1fr]">
            <div className="rounded-lg bg-muted/50 p-4">
              <p className="text-3xl font-semibold tabular-nums">{data.pareto.itemsFor80}</p>
              <p className="mt-1 text-sm text-muted-foreground">
                of the {data.pareto.itemsSold} item{data.pareto.itemsSold === 1 ? "" : "s"} sold made 80% of the profit.
              </p>
            </div>
            <div>
              <h3 className="mb-2 text-sm font-semibold">Items sold at a loss</h3>
              {data.losers.length === 0 ? (
                <p className="text-sm text-muted-foreground">No item lost money in this period.</p>
              ) : (
                <ul className="divide-y divide-border/60 text-sm">
                  {data.losers.map((row) => (
                    <li key={row.name} className="flex items-center gap-3 py-2">
                      <span className="min-w-0 flex-1 truncate">{row.name}</span>
                      <span className="text-xs text-muted-foreground">{row.pieces} sold</span>
                      <span className="w-28 text-right font-medium tabular-nums text-danger">{formatCurrency(row.profit)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </SectionCard>

      {/* Who owes us */}
      <SectionCard
        title="Who owes us, and for how long"
        description={`${formatCurrency(data.debt.total)} owed in all, the same total as Reports. Each customer's debt is placed on their newest unpaid invoices first, since a payment clears the oldest.`}
        actions={
          <Link href="/customers" className="text-sm font-medium text-primary hover:underline">
            Customers & money owed
          </Link>
        }
      >
        <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-5">
          {data.debt.bands.map((band, index) => (
            <div
              key={band.band}
              className={cn(
                "rounded-lg border p-3",
                band.amount > 0 && index === 3 ? "border-danger/30 bg-danger-soft" : band.amount > 0 && index === 2 ? "border-warning/30 bg-warning-soft" : "border-border"
              )}
            >
              <p className="eyebrow">{band.band}</p>
              <p className="mt-1 text-lg font-semibold tabular-nums">{formatCurrency(band.amount)}</p>
              <p className="text-xs text-muted-foreground">
                {band.customers} customer{band.customers === 1 ? "" : "s"}
              </p>
            </div>
          ))}
        </div>
        {data.debt.top.length > 0 ? (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead className="text-left text-muted-foreground">
                <tr className="border-b border-border">
                  <Th>Customer</Th>
                  <Th>Shop</Th>
                  <Th right>Owes</Th>
                  <Th right>Oldest unpaid invoice</Th>
                </tr>
              </thead>
              <tbody>
                {data.debt.top.map((row) => (
                  <tr key={row.id} className="border-b border-border/60">
                    <Td>
                      <Link href={`/customers/${row.id}`} className="font-medium hover:underline">
                        {row.name}
                      </Link>
                      <p className="text-xs text-muted-foreground">{row.phone}</p>
                    </Td>
                    <Td>{row.shop}</Td>
                    <Td right className="font-semibold">
                      {formatCurrency(row.owed)}
                    </Td>
                    <Td right>
                      {row.onInvoice ? (
                        <TonePill tone={row.oldestDays > 90 ? "danger" : row.oldestDays > 60 ? "warning" : "neutral"}>
                          {row.oldestDays === 0 ? "Today" : `${row.oldestDays} day${row.oldestDays === 1 ? "" : "s"}`}
                        </TonePill>
                      ) : (
                        <span className="text-xs text-muted-foreground">Not on an invoice (opening balance)</span>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </SectionCard>

      {/* Leakage */}
      <SectionCard
        title="Where money leaks"
        description="Each of these is money the business could have kept. None of them is wrong on its own; a rising one is worth a question."
      >
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <StatCard
            label="Discounts given"
            value={formatCurrency(data.leakage.discount)}
            hint={`${data.leakage.discountShare}% off the standard prices`}
            tone={data.leakage.discountShare >= 5 ? "warning" : "neutral"}
            note={<Change value={data.leakage.prevDiscount > 0 ? ((data.leakage.discount - data.leakage.prevDiscount) / data.leakage.prevDiscount) * 100 : null} goodWhenUp={false} />}
          />
          <StatCard
            label="Sold under cost"
            value={formatCurrency(data.leakage.belowCostLoss)}
            hint={`${data.leakage.belowCostLines} sale line${data.leakage.belowCostLines === 1 ? "" : "s"}`}
            tone={data.leakage.belowCostLines > 0 ? "danger" : "neutral"}
          />
          <StatCard label="Price changed at the till" value={String(data.leakage.priceChangedLines)} hint="Lines sold off the standard price, with a reason" href="/profits" />
          <StatCard
            label="Came back (refund or credit note)"
            value={formatCurrency(data.leakage.returnedValue)}
            hint={`${data.leakage.returnRate}% of what was sold`}
            href="/returns"
          />
          <StatCard
            label="Missing on stock counts"
            value={formatCurrency(data.leakage.countLossValue)}
            hint={`${data.leakage.countLossUnits} piece${data.leakage.countLossUnits === 1 ? "" : "s"} short${data.leakage.countGainUnits ? `, ${data.leakage.countGainUnits} found extra` : ""}`}
            tone={data.leakage.countLossUnits > 0 ? "danger" : "neutral"}
            href="/reconciliation"
          />
          <StatCard label="Cancelled sales" value={String(data.leakage.cancelled)} hint="Invoices cancelled in the period" href="/sales" />
        </div>
        {data.expenseByCategory.length > 0 ? (
          <div className="mt-5">
            <h3 className="mb-2 text-sm font-semibold">Where the shop bills went</h3>
            <ul className="space-y-1.5 text-sm">
              {data.expenseByCategory.map((row) => {
                const share = headline.expenses.value > 0 ? (row.amount / headline.expenses.value) * 100 : 0
                return (
                  <li key={row.category} className="grid grid-cols-[8rem_1fr_7rem] items-center gap-3">
                    <span className="text-muted-foreground">{labelize(row.category)}</span>
                    <span className="h-2 overflow-hidden rounded bg-muted">
                      <span className="block h-full rounded" style={{ width: `${share}%`, background: "var(--board-units)" }} />
                    </span>
                    <span className="text-right tabular-nums">{formatCurrency(row.amount)}</span>
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}
      </SectionCard>

      {/* Customers, payment and busy hours */}
      <div className="grid gap-4 xl:grid-cols-2">
        <SectionCard title="Customers" description="Named buyers are the ones the shop can call back. Walk-ins leave no name.">
          <div className="grid grid-cols-3 gap-3">
            <div>
              <p className="eyebrow">Named buyers</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">{data.customers.buyers}</p>
              <p className="text-xs text-muted-foreground">{data.customers.newBuyers} new</p>
            </div>
            <div>
              <p className="eyebrow">Came back</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">{data.customers.repeatShare}%</p>
              <p className="text-xs text-muted-foreground">{data.customers.repeatBuyers} bought before or twice</p>
            </div>
            <div>
              <p className="eyebrow">Walk-in sales</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">{data.customers.walkInShare}%</p>
              <p className="text-xs text-muted-foreground">{data.customers.walkIn} invoices with no name</p>
            </div>
          </div>
          {data.customers.top.length > 0 ? (
            <>
              <h3 className="mb-2 mt-5 text-sm font-semibold">Best customers in the period</h3>
              <ul className="divide-y divide-border/60 text-sm">
                {data.customers.top.map((row) => (
                  <li key={row.id} className="flex items-center gap-3 py-2">
                    <div className="min-w-0 flex-1">
                      <Link href={`/customers/${row.id}`} className="font-medium hover:underline">
                        {row.name}
                      </Link>
                      <p className="text-xs text-muted-foreground">
                        {row.invoices} invoice{row.invoices === 1 ? "" : "s"}
                        {row.returning ? " · came back" : " · new"}
                      </p>
                    </div>
                    <span className="tabular-nums">{formatCurrency(row.spend)}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </SectionCard>
        <SectionCard title="How customers paid" description="On credit is what is still owed on this period's invoices.">
          <TenderSplit {...data.tender} />
        </SectionCard>
      </div>

      <SectionCard
        title="When the shops are busy"
        description="Invoices by day and hour, West Africa Time. Put the most hands on the darkest hours; hover a square for the figures."
      >
        <BusyHours heat={data.heat} />
      </SectionCard>
    </div>
  )
}
