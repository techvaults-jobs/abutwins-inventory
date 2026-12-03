"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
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
  // The returns behind this shop's Returns figure, oldest first.
  const shopReturns = useMemo(
    () => (shopId === null ? [] : all ? returnLines : returnLines.filter((row) => row.branchId === shopId)),
    [returnLines, shopId, all]
  )
  const earlierReturns = shopReturns.filter((row) => row.earlierSale)
  const earlierValue = earlierReturns.reduce((sum, row) => sum + row.value, 0)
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
      ["Returns (refunds and credit notes finished in the period)", summary.returns],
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
            ["Returns behind the figure (refunds and credit notes finished in the period)"],
            [
              "Finished",
              "Return",
              "Customer",
              "Shop",
              "Item",
              "IMEI / serial",
              "Qty",
              "Came off invoice",
              "Sold on",
              "Refund or credit note",
              "Value",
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
            ]),
            [
              "Total returns",
              "",
              "",
              "",
              "",
              "",
              shopReturns.reduce((sum, row) => sum + row.items, 0),
              "",
              "",
              "",
              shopReturns.reduce((sum, row) => sum + row.value, 0),
            ],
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
            hint={`${summary.returnedItems} item${summary.returnedItems === 1 ? "" : "s"} back on refunds and credit notes`}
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

        {shopReturns.length ? (
          <section className="overflow-hidden rounded-lg border border-warning/30" aria-labelledby="shop-returns-heading">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-warning/20 bg-warning-soft/60 px-3 py-2">
              <h3 id="shop-returns-heading" className="text-sm font-semibold">
                The returns behind −{formatCurrency(summary.returns)}
              </h3>
              <span className="text-xs text-muted-foreground">
                {shopReturns.length} return{shopReturns.length === 1 ? "" : "s"} finished in this period
              </span>
            </div>
            {earlierReturns.length ? (
              <p className="border-b border-border px-3 py-2 text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">{formatCurrency(earlierValue)}</span> of this came back on{" "}
                {earlierReturns.length === 1 ? "a sale" : `${earlierReturns.length} sales`} made before this period. A return counts on the
                day it is finished, so it lowers this period&apos;s actual sales, while Sales shows it on its own invoice, on the day that
                invoice was made.
              </p>
            ) : null}
            <ul className="divide-y divide-border">
              {shopReturns.map((row) => (
                <li key={row.id} className="grid gap-1 px-3 py-2.5 text-sm sm:grid-cols-[1fr_auto] sm:items-center sm:gap-4">
                  <div className="min-w-0">
                    <p className="font-medium">
                      {row.item}
                      {row.items > 1 ? <span className="text-muted-foreground"> × {row.items}</span> : null}
                      {row.unit ? <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">{row.unit}</span> : null}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      <span className="font-mono">{row.returnNumber}</span> · {row.customer} · finished {formatDate(row.completedAt)}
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
                          {row.earlierSale ? (
                            <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">
                              Earlier sale
                            </span>
                          ) : null}
                        </>
                      ) : (
                        "Not linked to a sale"
                      )}
                    </p>
                  </div>
                  <div className="flex items-baseline justify-between gap-3 sm:block sm:text-right">
                    <span className="text-xs text-muted-foreground sm:block">
                      {row.outcome === "CREDIT_NOTE" ? "Credit note" : "Refund"}
                    </span>
                    <span className="font-semibold tabular-nums text-warning">−{formatCurrency(row.value)}</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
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
