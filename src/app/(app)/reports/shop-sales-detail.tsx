"use client"

import { useMemo, useState, type ReactNode } from "react"
import Link from "next/link"
import { ChevronDown } from "lucide-react"
import { DrilldownModal } from "@/components/drilldown-modal"
import { ShopTag, TableEmpty } from "@/components/shared"
import { TablePager, usePagedRows } from "@/components/table-pager"
import { Input } from "@/components/ui/input"
import { shopActuals, type ReportsPack } from "@/lib/reports-pack"
import { formatCurrency, formatDate } from "@/lib/utils"
import type { ReportReturnLine } from "@/app/actions/finance"

/** One item sold, on an invoice in the report's period. */
export type ShopSaleLine = {
  id: string
  saleId: string
  invoice: string
  /** ISO time of the sale. */
  date: string
  customer: string
  shopId: string
  /** Shop code. */
  shop: string
  item: string
  /** IMEI or serial, when the item has one. */
  unit: string
  quantity: number
  unitPrice: number
  /** What the line fetched after the order discount is shared out. */
  sold: number
  /** What it cost us; 0 for anyone who may not see cost. */
  cost: number
  /** Came back later for a refund or credit note. */
  returned: boolean
  /** The item's category, for Sales by category. */
  categoryId?: string
  category?: string
}

type ShopRow = ReportsPack["byShop"][number]

/**
 * Everything behind one line of Sales by shop (or the total line): the
 * figures, then every item sold, for Excel or CSV. Cost and profit only when
 * `showCost`; the server already sends 0 to anyone else.
 */
export function ShopSalesDetail({
  shopId,
  onClose,
  byShop,
  lines,
  returnLines = [],
  showCost,
  scope,
  periodLabel,
  fileScope,
}: {
  /** A shop's id, "ALL" for every shop on the table, or null when closed. */
  shopId: string | null
  onClose: () => void
  byShop: ShopRow[]
  lines: ShopSaleLine[]
  /** Each refund and credit note finished in the period, every shop. */
  returnLines?: ReportReturnLine[]
  showCost: boolean
  scope: string
  periodLabel: string
  fileScope: string
}) {
  const [query, setQuery] = useState("")
  const all = shopId === "ALL"
  const shop = all ? null : (byShop.find((row) => row.id === shopId) ?? null)

  // The same figures as the shop's line on Sales by shop: actual sales after
  // returns, and the cost of those actual sales.
  const summary = useMemo(() => shopActuals(all ? byShop : shop ? [shop] : []), [all, byShop, shop])

  const shopLines = useMemo(
    () => (shopId === null ? [] : all ? lines : lines.filter((line) => line.shopId === shopId)),
    [lines, shopId, all]
  )
  const itemsSold = shopLines.reduce((sum, line) => sum + line.quantity, 0)
  // Every return read for this shop, oldest first: those in its Returns
  // figure, and those taken back in the period on older invoices, shown apart.
  const shopReturns = useMemo(
    () => (shopId === null ? [] : all ? returnLines : returnLines.filter((row) => row.branchId === shopId)),
    [returnLines, shopId, all]
  )
  const counted = shopReturns.filter((row) => row.counted)
  const elsewhere = shopReturns.filter((row) => !row.counted)
  const groups = returnGroups(counted)
  const elsewhereValue = sumValue(elsewhere)
  const visible = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) return shopLines
    return shopLines.filter((line) => {
      const hay = [line.invoice, line.customer, line.item, line.unit, line.shop].join(" ").toLowerCase()
      return words.every((word) => hay.includes(word))
    })
  }, [shopLines, query])
  const pager = usePagedRows(visible, `${shopId}|${query}`)

  const title = all ? "Sales by shop: every shop" : `Sales by shop: ${shop?.name ?? ""}`
  const margin = summary.actualSales > 0 ? (summary.profit / summary.actualSales) * 100 : null

  function rows(): Array<Array<string | number>> {
    const header = [
      "Date",
      "Invoice",
      "Customer",
      "Shop",
      "Item",
      "IMEI / serial",
      "Qty",
      "Unit price",
      "Sold for",
      ...(showCost ? ["Cost", "Profit"] : []),
      "Returned later",
    ]
    return [
      [title],
      [scope, periodLabel],
      [],
      ["Sales volume (invoices)", summary.invoices],
      ["Items sold", itemsSold],
      ["Total sales", summary.revenue],
      ["Returns (refunds and credit notes on this period's invoices)", summary.returns],
      ["Items returned", summary.returnedItems],
      ["Actual sales", summary.actualSales],
      ...(showCost
        ? [
            ["Total cost", summary.cost],
            ["Cost of items returned", summary.returnCost],
            ["Cost of actual sales", summary.actualCost],
            ["Gross profit", summary.profit],
          ]
        : []),
      ["Payments received", summary.collected],
      ...(shopReturns.length
        ? [
            [],
            ["Returns, counted on the day their invoice was made"],
            ...groups.map((group) => [group.label, group.rows.length, sumValue(group.rows)]),
            ["Total returns in this figure", counted.length, summary.returns],
            ...(elsewhere.length
              ? [
                  [
                    "Taken back in this period on older invoices (not in this figure; counted on those invoices' days)",
                    elsewhere.length,
                    elsewhereValue,
                  ],
                ]
              : []),
            [],
            [
              "Taken back",
              "Return",
              "Customer",
              "Shop",
              "Item",
              "IMEI / serial",
              "Qty",
              "Came off invoice",
              "Invoice date",
              "Refund or credit note",
              "Value",
              "In this period's figure",
            ],
            ...shopReturns.map((row) => [
              formatDate(row.completedAt),
              row.returnNumber,
              row.customer,
              byShop.find((shopRow) => shopRow.id === row.branchId)?.code ?? "",
              row.item,
              row.unit,
              row.items,
              row.invoice ?? "Not linked to a sale",
              row.saleDate ? formatDate(row.saleDate) : "",
              row.outcome === "CREDIT_NOTE" ? "Credit note" : "Refund",
              row.value,
              row.counted ? "Yes" : `No, counts on ${row.saleDate ? formatDate(row.saleDate) : "its invoice's day"}`,
            ]),
          ]
        : []),
      [],
      header,
      ...shopLines.map((line) => [
        formatDate(line.date),
        line.invoice,
        line.customer,
        line.shop,
        line.item,
        line.unit,
        line.quantity,
        line.unitPrice,
        line.sold,
        ...(showCost ? [line.cost, line.sold - line.cost] : []),
        line.returned ? "Yes" : "",
      ]),
      [],
      [
        "Total",
        "",
        "",
        "",
        "",
        "",
        itemsSold,
        "",
        shopLines.reduce((sum, line) => sum + line.sold, 0),
        ...(showCost
          ? [shopLines.reduce((sum, line) => sum + line.cost, 0), shopLines.reduce((sum, line) => sum + line.sold - line.cost, 0)]
          : []),
      ],
    ]
  }

  const fileName = `${fileScope}-sales-by-shop-${all ? "all" : (shop?.code ?? "shop").toLowerCase()}`

  return (
    <DrilldownModal
      open={shopId !== null}
      onClose={() => {
        setQuery("")
        onClose()
      }}
      eyebrow={`${scope} · ${periodLabel}`}
      title={title}
      download={{ filename: fileName, rows }}
      summary={
        <>
          <span>
            {summary.invoices} invoice{summary.invoices === 1 ? "" : "s"} · {itemsSold} item{itemsSold === 1 ? "" : "s"} sold
          </span>
          <span className="font-semibold text-foreground">{formatCurrency(summary.revenue)}</span>
        </>
      }
    >
      <div className="space-y-4 p-4">
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Figure
            label="Total sales"
            value={formatCurrency(summary.revenue)}
            hint={`${summary.invoices} invoice${summary.invoices === 1 ? "" : "s"} · ${itemsSold} item${itemsSold === 1 ? "" : "s"}`}
          />
          <Figure
            label="Returns"
            value={summary.returns > 0 ? `−${formatCurrency(summary.returns)}` : formatCurrency(0)}
            hint={`${summary.returnedItems} item${summary.returnedItems === 1 ? "" : "s"} back off this period's invoices`}
          />
          <Figure label="Actual sales" value={formatCurrency(summary.actualSales)} hint="Total sales less returns" />
          <Figure
            label="Payments received"
            value={formatCurrency(summary.collected)}
            hint="Money in this period, older debts paid included"
          />
          {showCost ? (
            <>
              <Figure
                label="Cost of actual sales"
                value={formatCurrency(summary.actualCost)}
                hint={
                  summary.returnCost > 0
                    ? `${formatCurrency(summary.cost)} less ${formatCurrency(summary.returnCost)} returned`
                    : "What the items cost us"
                }
                className="col-span-2"
              />
              <Figure
                label="Gross profit"
                value={formatCurrency(summary.profit)}
                hint={margin === null ? "Actual sales less their cost" : `${margin.toFixed(1)}% of actual sales`}
                tone={summary.profit < 0 ? "danger" : "success"}
                className="col-span-2"
              />
            </>
          ) : null}
        </dl>

        {counted.length ? (
          <section className="overflow-hidden rounded-lg border border-warning/30" aria-labelledby="shop-returns-heading">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-warning/20 bg-warning-soft/60 px-3 py-2">
              <h3 id="shop-returns-heading" className="text-sm font-semibold">
                The returns behind −{formatCurrency(summary.returns)}
              </h3>
              <span className="text-xs text-muted-foreground">
                {counted.length} return{counted.length === 1 ? "" : "s"} on this period&apos;s invoices
              </span>
            </div>
            <dl className="divide-y divide-border text-sm">
              {groups.map((group) => (
                <div key={group.key} className="flex items-baseline justify-between gap-3 px-3 py-2">
                  <dt>
                    {group.label}
                    <span className="ml-1.5 text-xs text-muted-foreground">
                      {group.rows.length} return{group.rows.length === 1 ? "" : "s"}
                    </span>
                  </dt>
                  <dd className="font-semibold tabular-nums text-warning">−{formatCurrency(sumValue(group.rows))}</dd>
                </div>
              ))}
            </dl>
            <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
              Each return counts on the day its invoice was made, the same as Sales. A return taken today on an older sale lowers that older
              day&apos;s sales, not today&apos;s.
            </p>
            <details className="group border-t border-border">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-semibold text-primary hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
                Show each return
                <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden />
              </summary>
              <ReturnList rows={counted} all={all} byShop={byShop} />
            </details>
          </section>
        ) : null}

        {elsewhere.length ? (
          <details className="group overflow-hidden rounded-lg border border-border">
            <summary className="flex cursor-pointer list-none flex-wrap items-baseline justify-between gap-2 bg-muted/30 px-3 py-2 text-sm hover:bg-muted/50 [&::-webkit-details-marker]:hidden">
              <span>
                <span className="font-semibold">Taken back in this period on older invoices: {formatCurrency(elsewhereValue)}</span>
                <span className="block text-xs text-muted-foreground">
                  Not in this period&apos;s returns. {elsewhere.length === 1 ? "It lowers" : `These ${elsewhere.length} lower`} the sales of
                  the day each invoice was made.
                </span>
              </span>
              <ChevronDown className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden />
            </summary>
            <ReturnList rows={elsewhere} all={all} byShop={byShop} />
          </details>
        ) : null}

        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Find an invoice, customer, item or IMEI"
          aria-label="Find an invoice, customer, item or IMEI"
          className="sm:max-w-md"
        />

        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="data-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Invoice</th>
                <th>Customer</th>
                {all ? <th>Shop</th> : null}
                <th>Item</th>
                <th className="text-right">Qty</th>
                <th className="text-right">Sold for</th>
                {showCost ? (
                  <>
                    <th className="text-right">Cost</th>
                    <th className="text-right">Profit</th>
                  </>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {pager.pageRows.map((line) => {
                const profit = line.sold - line.cost
                return (
                  <tr key={line.id}>
                    <td className="whitespace-nowrap text-muted-foreground">{formatDate(line.date)}</td>
                    <td>
                      <Link href={`/sales/${line.saleId}`} className="font-medium text-primary hover:underline">
                        {line.invoice}
                      </Link>
                    </td>
                    <td>{line.customer}</td>
                    {all ? (
                      <td>
                        <ShopTag>{line.shop}</ShopTag>
                      </td>
                    ) : null}
                    <td>
                      <p className="font-medium">{line.item}</p>
                      {line.unit ? <p className="font-mono text-xs text-muted-foreground">{line.unit}</p> : null}
                      {line.returned ? <p className="text-[11px] font-medium text-warning">Returned later for a refund or credit</p> : null}
                    </td>
                    <td className="text-right num">{line.quantity}</td>
                    <td className="text-right num font-semibold">{formatCurrency(line.sold)}</td>
                    {showCost ? (
                      <>
                        <td className="text-right num">{formatCurrency(line.cost)}</td>
                        <td className={`text-right num font-semibold ${profit < 0 ? "text-danger" : "text-success"}`}>
                          {formatCurrency(profit)}
                        </td>
                      </>
                    ) : null}
                  </tr>
                )
              })}
              {visible.length === 0 ? (
                <TableEmpty colSpan={6 + (all ? 1 : 0) + (showCost ? 2 : 0)}>
                  {shopLines.length === 0 ? "No item sold in this time." : "Nothing matches that search."}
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
          noun="items"
        />
      </div>
    </DrilldownModal>
  )
}

export function Figure({
  label,
  value,
  hint,
  tone,
  className,
}: {
  label: string
  value: string
  hint: string
  tone?: "success" | "danger"
  className?: string
}) {
  return (
    <div className={`rounded-lg border border-border bg-muted/30 px-3 py-2.5 ${className ?? ""}`}>
      <dt className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd
        className={`mt-0.5 text-lg font-bold tabular-nums ${tone === "danger" ? "text-danger" : tone === "success" ? "text-success" : ""}`}
      >
        {value}
      </dd>
      <dd className="text-[11px] text-muted-foreground">{hint}</dd>
    </div>
  )
}

export function sumValue(rows: ReportReturnLine[]) {
  return rows.reduce((sum, row) => sum + row.value, 0)
}

/** The returns in a period's figure, by when and how they were taken back. */
export function returnGroups(rows: ReportReturnLine[]) {
  return [
    {
      key: "during",
      label: "Taken back during this period",
      rows: rows.filter((row) => row.saleId && !row.takenAfter),
    },
    {
      key: "after",
      label: "Taken back after this period ended",
      rows: rows.filter((row) => row.saleId && row.takenAfter),
    },
    {
      key: "unlinked",
      label: "On no invoice, taken back in this period",
      rows: rows.filter((row) => !row.saleId),
    },
  ].filter((group) => group.rows.length > 0)
}

export function ReturnList({ rows, all, byShop }: { rows: ReportReturnLine[]; all: boolean; byShop: ShopRow[] }) {
  return (
    <ul className="divide-y divide-border border-t border-border">
      {rows.map((row) => (
        <li key={row.id} className="grid gap-1 px-3 py-2.5 text-sm sm:grid-cols-[1fr_auto] sm:items-center sm:gap-4">
          <div className="min-w-0">
            <p className="font-medium">
              {row.item}
              {row.items > 1 ? <span className="text-muted-foreground"> × {row.items}</span> : null}
              {row.unit ? <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">{row.unit}</span> : null}
            </p>
            <p className="text-xs text-muted-foreground">
              <span className="font-mono">{row.returnNumber}</span> · {row.customer} · taken back {formatDate(row.completedAt)}
              {all ? (
                <>
                  {" "}
                  · <ShopTag>{byShop.find((shopRow) => shopRow.id === row.branchId)?.code ?? ""}</ShopTag>
                </>
              ) : null}
            </p>
            <p className="text-xs text-muted-foreground">
              {row.invoice && row.saleId ? (
                <>
                  Came off{" "}
                  <Link href={`/sales/${row.saleId}`} className="font-medium text-primary hover:underline">
                    {row.invoice}
                  </Link>
                  , sold {row.saleDate ? formatDate(row.saleDate) : ""}
                  {!row.counted ? <Tag>Counts on {row.saleDate ? formatDate(row.saleDate) : "its invoice's day"}</Tag> : null}
                  {row.takenAfter ? <Tag>Taken back later</Tag> : null}
                </>
              ) : (
                "Not linked to a sale"
              )}
            </p>
          </div>
          <div className="flex items-baseline justify-between gap-3 sm:block sm:text-right">
            <span className="text-xs text-muted-foreground sm:block">{row.outcome === "CREDIT_NOTE" ? "Credit note" : "Refund"}</span>
            <span className={`font-semibold tabular-nums ${row.counted ? "text-warning" : "text-muted-foreground"}`}>
              −{formatCurrency(row.value)}
            </span>
          </div>
        </li>
      ))}
    </ul>
  )
}

function Tag({ children }: { children: ReactNode }) {
  return <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">{children}</span>
}
