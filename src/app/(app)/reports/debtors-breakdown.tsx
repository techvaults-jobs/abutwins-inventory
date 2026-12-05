"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ShopTag, TableEmpty } from "@/components/shared"
import { TablePager, usePagedRows } from "@/components/table-pager"
import { formatCurrency } from "@/lib/utils"
import type { ReportsPack } from "@/lib/reports-pack"
import { Figure } from "./shop-sales-detail"
import { PickFigure } from "./received-breakdown"

/*
  The client: "I want to be able to see the breakdown of what the customer owes
  before and currently. Currently means ... the date range I move ... behind
  will be the previous ... I don't want to see everything falling just like a
  straight line." Customers still owe is everything owed today; this splits
  each customer's debt into what was run up before the period and what was run
  up in it (and, for a period in the past, after it), each as its own list.
*/

type View = "current" | "before" | "later" | "all"
type Debtor = ReportsPack["debtors"][number]

const partOf = (row: Debtor, view: View) =>
  view === "current"
    ? (row.current ?? 0)
    : view === "before"
      ? (row.before ?? row.amount)
      : view === "later"
        ? (row.later ?? 0)
        : row.amount

export function debtorsRows(pack: ReportsPack): Array<Array<string | number>> {
  const later = (pack.totals.owingLater ?? 0) > 0
  const section = (title: string, view: View, total: number) => {
    const rows = pack.debtors.filter((row) => partOf(row, view) > 0.005).sort((a, b) => partOf(b, view) - partOf(a, view))
    return [
      [title],
      ["Customer", "Shop", "Owed (NGN)"],
      ...rows.map((row) => [row.name, row.shop, partOf(row, view)]),
      ["Subtotal", "", total],
      [],
    ]
  }
  return [
    ["Customers who still owe us", pack.periodLabel],
    [pack.scope],
    [],
    ["Owed from this period", pack.totals.owingCurrent ?? 0],
    ["Owed from before this period", pack.totals.owingBefore ?? pack.totals.owing],
    ...(later ? [["Owed from after this period", pack.totals.owingLater ?? 0]] : []),
    ["Total still owed by customers", pack.totals.owing],
    [],
    ...section("Owed from this period (invoices made in it)", "current", pack.totals.owingCurrent ?? 0),
    ...section(
      "Owed from before this period (older invoices and opening balances)",
      "before",
      pack.totals.owingBefore ?? pack.totals.owing
    ),
    ...(later ? section("Owed from after this period", "later", pack.totals.owingLater ?? 0) : []),
    ["Every customer, side by side"],
    ["Customer", "Shop", "Before this period", "This period", ...(later ? ["After this period"] : []), "Total owed"],
    ...pack.debtors.map((row) => [
      row.name,
      row.shop,
      row.before ?? row.amount,
      row.current ?? 0,
      ...(later ? [row.later ?? 0] : []),
      row.amount,
    ]),
    [
      "Total",
      "",
      pack.totals.owingBefore ?? pack.totals.owing,
      pack.totals.owingCurrent ?? 0,
      ...(later ? [pack.totals.owingLater ?? 0] : []),
      pack.totals.owing,
    ],
  ]
}

export function DebtorsBreakdown({ pack }: { pack: ReportsPack }) {
  const [view, setView] = useState<View>("current")
  const hasLater = (pack.totals.owingLater ?? 0) > 0
  const rows = useMemo(
    () =>
      view === "all"
        ? pack.debtors
        : pack.debtors.filter((row) => partOf(row, view) > 0.005).sort((a, b) => partOf(b, view) - partOf(a, view)),
    [pack.debtors, view]
  )
  const pager = usePagedRows(rows, view)
  const count = (which: View) => pack.debtors.filter((row) => partOf(row, which) > 0.005).length
  const people = (n: number) => `${n} customer${n === 1 ? "" : "s"}`

  const title: Record<View, string> = {
    current: "Owed from this period",
    before: "Owed from before this period",
    later: "Owed from after this period",
    all: "Every customer, side by side",
  }

  return (
    <div className="space-y-4 p-4">
      <div className={`grid gap-2 ${hasLater ? "sm:grid-cols-4" : "sm:grid-cols-3"}`}>
        <PickFigure
          active={view === "current"}
          onClick={() => setView("current")}
          label="Owed from this period"
          value={formatCurrency(pack.totals.owingCurrent ?? 0)}
          hint={`${people(count("current"))} · unpaid on invoices made in ${pack.periodLabel}`}
        />
        <PickFigure
          active={view === "before"}
          onClick={() => setView("before")}
          label="Owed from before this period"
          value={formatCurrency(pack.totals.owingBefore ?? pack.totals.owing)}
          hint={`${people(count("before"))} · older invoices and opening balances, still unpaid`}
        />
        {hasLater ? (
          <PickFigure
            active={view === "later"}
            onClick={() => setView("later")}
            label="Owed from after this period"
            value={formatCurrency(pack.totals.owingLater ?? 0)}
            hint={`${people(count("later"))} · invoices made after the period ended`}
          />
        ) : null}
        <dl>
          <Figure
            label="Total still owed"
            value={formatCurrency(pack.totals.owing)}
            hint={`${people(pack.debtors.length)} · everything owed today`}
          />
        </dl>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{title[view]}</h3>
        <button
          type="button"
          onClick={() => setView(view === "all" ? "current" : "all")}
          className="text-xs font-semibold text-primary hover:underline"
        >
          {view === "all" ? "Back to the split lists" : "See every customer side by side"}
        </button>
      </div>

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="data-table">
          <thead>
            <tr>
              <th>Customer</th>
              <th>Shop</th>
              {view === "all" ? (
                <>
                  <th className="text-right">Before this period</th>
                  <th className="text-right">This period</th>
                  {hasLater ? <th className="text-right">After this period</th> : null}
                  <th className="text-right">Total owed</th>
                </>
              ) : (
                <>
                  <th className="text-right">Owed</th>
                  <th className="text-right">Their total owed</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {pager.pageRows.map((row) => (
              <tr key={row.id}>
                <td>
                  <Link href={`/customers/${row.id}`} className="font-medium text-primary hover:underline">
                    {row.name}
                  </Link>
                </td>
                <td>
                  <ShopTag>{row.shop}</ShopTag>
                </td>
                {view === "all" ? (
                  <>
                    <td className="text-right num">{formatCurrency(row.before ?? row.amount)}</td>
                    <td className="text-right num">{formatCurrency(row.current ?? 0)}</td>
                    {hasLater ? <td className="text-right num">{formatCurrency(row.later ?? 0)}</td> : null}
                    <td className="text-right num font-semibold text-warning">{formatCurrency(row.amount)}</td>
                  </>
                ) : (
                  <>
                    <td className="text-right num font-semibold text-warning">{formatCurrency(partOf(row, view))}</td>
                    <td className="text-right num text-muted-foreground">{formatCurrency(row.amount)}</td>
                  </>
                )}
              </tr>
            ))}
            {rows.length === 0 ? (
              <TableEmpty colSpan={view === "all" ? (hasLater ? 6 : 5) : 4}>
                {view === "current"
                  ? "Nothing is still owed on this period's invoices."
                  : view === "before"
                    ? "Nothing is still owed from before this period."
                    : "No customer owes money."}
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
        noun="customers"
      />
    </div>
  )
}
