"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import {
  ArrowDownLeft,
  ArrowRightLeft,
  ArrowUpRight,
  Banknote,
  Landmark,
  Scale,
  TrendingDown,
  TrendingUp,
  Wallet,
} from "lucide-react"
import { formatCurrency, formatDate, money } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { DrilldownModal } from "@/components/drilldown-modal"
import { TableDownload } from "@/components/table-download"
import {
  ShopTag,
  StatCard,
  StatGrid,
  TableEmpty,
  TableShell,
  Toolbar,
} from "@/components/shared"
import { TablePager, usePagedRows } from "@/components/table-pager"
import { OpeningMoneyPanel } from "./opening-money-panel"
import { getFinanceLedger, type NamedBankRow, type OpeningCashShop } from "@/app/actions/finance"
import { matchesDayRange, orderedDayRange, watDayKey } from "@/lib/lagos-day"
import { DayRangeFilter } from "@/components/day-range-filter"

type LedgerEntry = {
  id: string
  date: Date
  branch: string
  type: "IN" | "OUT"
  category: string
  description: string
  amount: number
}

type FinanceData = {
  /** False for the till and the shop floor: the totals below are zeroed. */
  showTotals: boolean
  revenue: number
  expenditure: number
  supplierPayments: number
  netCashFlow: number
  cashRevenue: number
  bankRevenue: number
  openingCash: number
  openingBank: number
  cashAccount: { balance: number; entries: LedgerEntry[] }
  bankAccount: { balance: number; entries: LedgerEntry[] }
  debtors: Array<{ id: string; name: string; currentBalance: number; branch: { code: string } }>
  creditors: Array<{ id: string; name: string; owed: number }>
  supplierCredits: Array<{ id: string; name: string; owed: number }>
  canSetOpening: boolean
  canRemoveBank: boolean
  canDeposit: boolean
  cashToBank: number
  cashHeldForBills: number
  supplierPaidNoBank?: number
  canNameSupplierBanks?: boolean
  shops: OpeningCashShop[]
  bankAccounts: NamedBankRow[]
}

/** One day's worth of movements on an account, with that day's in, out and net. */
type DayGroup = {
  key: string
  label: string
  moneyIn: number
  moneyOut: number
  net: number
  entries: LedgerEntry[]
}

function groupByDay(entries: LedgerEntry[]): DayGroup[] {
  const map = new Map<string, DayGroup>()
  for (const entry of entries) {
    const date = new Date(entry.date)
    const key = watDayKey(date)
    const group =
      map.get(key) ??
      { key, label: formatDate(date), moneyIn: 0, moneyOut: 0, net: 0, entries: [] as LedgerEntry[] }
    if (entry.type === "IN") group.moneyIn += entry.amount
    else group.moneyOut += entry.amount
    group.net = group.moneyIn - group.moneyOut
    group.entries.push(entry)
    map.set(key, group)
  }
  return [...map.values()].sort((a, b) => (a.key < b.key ? 1 : -1))
}

export function FinanceClientView({ data }: { data: FinanceData }) {
  const [ledger, setLedgerOpen] = useState<"CASH" | "BANK" | null>(null)
  // The lines behind each balance run to one per payment, so they are fetched
  // when a ledger first opens instead of riding along with the page.
  const [lines, setLines] = useState<{ CASH?: LedgerEntry[]; BANK?: LedgerEntry[] }>({})
  const [linesError, setLinesError] = useState(false)

  function setLedger(next: "CASH" | "BANK" | null) {
    setLedgerOpen(next)
    if (!next || lines[next]) return
    setLinesError(false)
    getFinanceLedger(next)
      .then((entries) => setLines((current) => ({ ...current, [next]: entries })))
      .catch(() => setLinesError(true))
  }

  const loaded = ledger ? lines[ledger] : undefined
  const account = useMemo(
    () =>
      ledger === "CASH"
        ? { balance: data.cashAccount.balance, entries: lines.CASH ?? [] }
        : ledger === "BANK"
          ? { balance: data.bankAccount.balance, entries: lines.BANK ?? [] }
          : null,
    [ledger, lines.CASH, lines.BANK, data.cashAccount.balance, data.bankAccount.balance]
  )
  const cashDays = useMemo(() => groupByDay(lines.CASH ?? []), [lines.CASH])
  const bankDays = useMemo(() => groupByDay(lines.BANK ?? []), [lines.BANK])
  // The days picked in the ledger: the moves in them, and the balance at the
  // end of the last one (today's balance, less every move after it).
  const [ledgerRange, setLedgerRange] = useState({ from: "", to: "" })
  const shownEntries = useMemo(
    () => (account?.entries ?? []).filter((entry) => matchesDayRange(entry.date, ledgerRange.from, ledgerRange.to)),
    [account?.entries, ledgerRange]
  )
  const rangeEnd = orderedDayRange(ledgerRange.from, ledgerRange.to).to
  const balanceAtEnd = useMemo(() => {
    if (!account) return 0
    if (!rangeEnd) return account.balance
    const after = account.entries
      .filter((entry) => watDayKey(new Date(entry.date)) > rangeEnd)
      .reduce((sum, entry) => sum + (entry.type === "IN" ? entry.amount : -entry.amount), 0)
    return account.balance - after
  }, [account, rangeEnd])
  const shownIn = shownEntries.filter((entry) => entry.type === "IN").reduce((sum, entry) => sum + entry.amount, 0)
  const shownOut = shownEntries.filter((entry) => entry.type === "OUT").reduce((sum, entry) => sum + entry.amount, 0)
  const days = useMemo(() => groupByDay(shownEntries), [shownEntries])
  const debtorsPager = usePagedRows(data.debtors, "debtors")
  const creditorsPager = usePagedRows(data.creditors, "creditors")
  const creditsPager = usePagedRows(data.supplierCredits, "supplier-credits")
  const daysPager = usePagedRows(days, `${ledger ?? "none"}|${ledgerRange.from}|${ledgerRange.to}`)

  return (
    <div className="space-y-5">
      <Toolbar className="justify-end">
        <div className="flex flex-wrap gap-2">
          <Button asChild variant={data.canDeposit ? "default" : "outline"} size="sm">
            <Link href="/finance/deposit">
              <ArrowRightLeft className="mr-1.5 h-4 w-4" /> {data.canDeposit ? "Move cash to bank" : "Cash to bank"}
            </Link>
          </Button>
          <Button asChild variant="outline" size="sm">
            <Link href="/audit/books">
              <Scale className="mr-1.5 h-4 w-4" /> Check the books
            </Link>
          </Button>
        </div>
      </Toolbar>

      {data.showTotals ? (
      <StatGrid>
        <StatCard
          // Money actually received, not invoiced: Reports' "Total sales" is invoiced.
          label="Money in from sales"
          value={formatCurrency(data.revenue)}
          hint={`Cash: ${formatCurrency(data.cashRevenue)} · Bank: ${formatCurrency(data.bankRevenue)}`}
          icon={<TrendingUp className="h-4 w-4" />}
          tone="success"
        />
        <StatCard
          label="Shop expenses"
          value={formatCurrency(data.expenditure)}
          icon={<TrendingDown className="h-4 w-4" />}
          tone="danger"
          href="/expenses"
        />
        <StatCard
          label="Paid to suppliers"
          value={formatCurrency(data.supplierPayments)}
          icon={<Banknote className="h-4 w-4" />}
          tone="warning"
          href="/suppliers"
        />
        <StatCard
          label={data.netCashFlow >= 0 ? "Money left after expenses" : "Money short after expenses"}
          value={formatCurrency(data.netCashFlow)}
          icon={<Scale className="h-4 w-4" />}
          tone={data.netCashFlow >= 0 ? "success" : "danger"}
        />
      </StatGrid>
      ) : null}

      <div className="grid gap-4 md:grid-cols-2">
        <button type="button" onClick={() => setLedger("CASH")} className="surface-card-interactive group p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="inline-flex h-10 w-10 items-center justify-center rounded-lg bg-primary-soft text-primary">
                <Wallet className="h-5 w-5" />
              </span>
              <div className="text-left">
                <p className="text-sm font-semibold">Cash in the till</p>
                <p className="text-xs text-muted-foreground">
                  Started with {formatCurrency(data.openingCash)}
                  {data.cashToBank > 0 ? ` · ${formatCurrency(data.cashToBank)} moved to bank` : ""}
                </p>
              </div>
            </div>
            <span className="eyebrow">{cashDays.length} day{cashDays.length === 1 ? "" : "s"}</span>
          </div>
          <div className="mt-4 flex items-end justify-between border-t border-border pt-3">
            <span className="text-xs text-muted-foreground">Balance now</span>
            <span className="text-2xl font-semibold num">{formatCurrency(data.cashAccount.balance)}</span>
          </div>
          {data.cashHeldForBills > 0 ? (
            <p className="mt-2 text-left text-xs text-muted-foreground">
              {formatCurrency(data.cashHeldForBills)} held for shop bills waiting for yes ·{" "}
              {formatCurrency(Math.max(0, data.cashAccount.balance - data.cashHeldForBills))} free for new bills
            </p>
          ) : null}
        </button>

        <button type="button" onClick={() => setLedger("BANK")} className="surface-card-interactive group p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="inline-flex h-10 w-10 items-center justify-center rounded-lg bg-success-soft text-success">
                <Landmark className="h-5 w-5" />
              </span>
              <div className="text-left">
                <p className="text-sm font-semibold">Bank</p>
                <p className="text-xs text-muted-foreground">
                  Started with {formatCurrency(data.openingBank)} across {data.bankAccounts.length} bank
                  {data.bankAccounts.length === 1 ? "" : "s"}. Sales in and supplier transfers out sit on the named account.
                </p>
              </div>
            </div>
            <span className="eyebrow">{bankDays.length} day{bankDays.length === 1 ? "" : "s"}</span>
          </div>
          <div className="mt-4 flex items-end justify-between border-t border-border pt-3">
            <span className="text-xs text-muted-foreground">Balance now</span>
            <span className="text-2xl font-semibold num">{formatCurrency(data.bankAccount.balance)}</span>
          </div>
        </button>
      </div>

      {/* Set-up sits under the day's figures: it is filled in once, and they are read every day. */}
      <OpeningMoneyPanel
        shops={data.shops}
        bankAccounts={data.bankAccounts}
        canSet={data.canSetOpening}
        canRemoveBank={data.canRemoveBank}
        openingCash={data.openingCash}
        openingBank={data.openingBank}
        supplierPaidNoBank={data.supplierPaidNoBank}
        canNameSupplierBanks={data.canNameSupplierBanks}
      />

      <div className="grid gap-4 xl:grid-cols-2">
        <TableShell
          caption={
            <>
              <h2 className="text-sm font-semibold tracking-tight">People who still owe us</h2>
              <div className="flex items-center gap-2">
                <TableDownload
                  filename="people-who-owe-us"
                  rows={() => [
                    ["Customer", "Shop", "Still owes"],
                    ...data.debtors.map((row) => [row.name, row.branch.code, money(row.currentBalance)]),
                  ]}
                />
                <Button asChild variant="ghost" size="sm">
                  <Link href="/customers">All customers</Link>
                </Button>
              </div>
            </>
          }
          columns={[{ label: "Customer" }, { label: "Shop" }, { label: "Still owes", align: "right" }]}
          footer={
            <TablePager
              page={debtorsPager.page}
              pageCount={debtorsPager.pageCount}
              pageSize={debtorsPager.pageSize}
              total={debtorsPager.total}
              start={debtorsPager.start}
              end={debtorsPager.end}
              onPageChange={debtorsPager.setPage}
              onPageSizeChange={debtorsPager.setPageSize}
              noun="accounts"
            />
          }
        >
          {debtorsPager.pageRows.map((customer) => (
            <tr key={customer.id}>
              <td>
                <Link href={`/customers/${customer.id}`} className="font-medium text-primary hover:underline">
                  {customer.name}
                </Link>
              </td>
              <td>
                <ShopTag>{customer.branch.code}</ShopTag>
              </td>
              <td className="text-right num font-semibold text-warning">
                {formatCurrency(money(customer.currentBalance))}
              </td>
            </tr>
          ))}
          {data.debtors.length === 0 ? (
            <TableEmpty colSpan={3}>Nobody owes us money right now.</TableEmpty>
          ) : null}
        </TableShell>

        <TableShell
          caption={
            <>
              <h2 className="text-sm font-semibold tracking-tight">Still owed to suppliers</h2>
              <div className="flex items-center gap-2">
                <TableDownload
                  filename="still-owed-to-suppliers"
                  rows={() => [["Supplier", "Still owed"], ...data.creditors.map((row) => [row.name, row.owed])]}
                />
                <Button asChild variant="ghost" size="sm">
                  <Link href="/suppliers">All suppliers</Link>
                </Button>
              </div>
            </>
          }
          columns={[{ label: "Supplier" }, { label: "Still owed", align: "right" }]}
          footer={
            <TablePager
              page={creditorsPager.page}
              pageCount={creditorsPager.pageCount}
              pageSize={creditorsPager.pageSize}
              total={creditorsPager.total}
              start={creditorsPager.start}
              end={creditorsPager.end}
              onPageChange={creditorsPager.setPage}
              onPageSizeChange={creditorsPager.setPageSize}
              noun="suppliers"
            />
          }
        >
          {creditorsPager.pageRows.map((row) => (
            <tr key={row.id}>
              <td>
                <Link href={`/suppliers/${row.id}`} className="font-medium text-primary hover:underline">
                  {row.name}
                </Link>
              </td>
              <td className="text-right num font-semibold text-danger">{formatCurrency(row.owed)}</td>
            </tr>
          ))}
          {data.creditors.length === 0 ? (
            <TableEmpty colSpan={2}>Nothing is owed to suppliers right now.</TableEmpty>
          ) : null}
        </TableShell>

        <TableShell
          caption={
            <>
              <h2 className="text-sm font-semibold tracking-tight">Suppliers who owe us</h2>
              <div className="flex items-center gap-2">
                <TableDownload
                  filename="suppliers-who-owe-us"
                  rows={() => [["Supplier", "They owe us"], ...data.supplierCredits.map((row) => [row.name, row.owed])]}
                />
                <Button asChild variant="ghost" size="sm">
                  <Link href="/suppliers">All suppliers</Link>
                </Button>
              </div>
            </>
          }
          columns={[{ label: "Supplier" }, { label: "They owe us", align: "right" }]}
          footer={
            <TablePager
              page={creditsPager.page}
              pageCount={creditsPager.pageCount}
              pageSize={creditsPager.pageSize}
              total={creditsPager.total}
              start={creditsPager.start}
              end={creditsPager.end}
              onPageChange={creditsPager.setPage}
              onPageSizeChange={creditsPager.setPageSize}
              noun="suppliers"
            />
          }
        >
          {creditsPager.pageRows.map((row) => (
            <tr key={row.id}>
              <td>
                <Link href={`/suppliers/${row.id}`} className="font-medium text-primary hover:underline">
                  {row.name}
                </Link>
              </td>
              <td className="text-right num font-semibold text-success">{formatCurrency(row.owed)}</td>
            </tr>
          ))}
          {data.supplierCredits.length === 0 ? (
            <TableEmpty colSpan={2}>No supplier owes us after send-backs.</TableEmpty>
          ) : null}
        </TableShell>
      </div>

      <DrilldownModal
        open={ledger !== null}
        onClose={() => setLedger(null)}
        eyebrow="Money movement"
        title={ledger === "CASH" ? "Cash in the till" : "Bank"}
        download={
          account && loaded
            ? {
                filename: `${ledger === "CASH" ? "cash" : "bank"}-ledger-${watDayKey()}`,
                rows: () => [
                  ["Date", "Shop", "In or out", "Kind", "Note", "Amount"],
                  ...shownEntries.map((entry) => [
                    watDayKey(new Date(entry.date)),
                    entry.branch,
                    entry.type === "IN" ? "In" : "Out",
                    entry.category,
                    entry.description,
                    entry.amount,
                  ]),
                  [],
                  [rangeEnd ? `Balance at the end of ${rangeEnd}` : "Balance now", "", "", "", "", balanceAtEnd],
                ],
              }
            : undefined
        }
        summary={
          account ? (
            <>
              <span>
                {loaded
                  ? `${shownEntries.length} move${shownEntries.length === 1 ? "" : "s"} across ${days.length} day${days.length === 1 ? "" : "s"} · in ${formatCurrency(shownIn)} · out ${formatCurrency(shownOut)}`
                  : linesError
                    ? "Could not load the moves. Close and open again."
                    : "Loading the moves…"}
              </span>
              <span className="font-semibold text-foreground">
                {rangeEnd ? `Balance at the end of ${formatDate(new Date(`${rangeEnd}T12:00:00Z`))}` : "Balance now"} {formatCurrency(balanceAtEnd)}
              </span>
            </>
          ) : null
        }
      >
        <div className="border-b border-border px-5 py-3">
          <DayRangeFilter label="Days" from={ledgerRange.from} to={ledgerRange.to} onChange={setLedgerRange} />
        </div>
        <div className="divide-y divide-border">
          {daysPager.pageRows.map((day) => (
            <section key={day.key}>
              <div className="flex flex-wrap items-center justify-between gap-3 bg-muted/40 px-5 py-2">
                <p className="text-sm font-semibold">{day.label}</p>
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <span className="text-success">Money in {formatCurrency(day.moneyIn)}</span>
                  <span className="text-danger">Money out {formatCurrency(day.moneyOut)}</span>
                  <span className="font-semibold text-foreground">Net {formatCurrency(day.net)}</span>
                </div>
              </div>
              <ul className="divide-y divide-border/60">
                {day.entries.map((entry) => (
                  <li key={entry.id} className="flex items-center justify-between gap-4 px-5 py-2.5">
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${
                          entry.type === "IN" ? "bg-success-soft text-success" : "bg-danger-soft text-danger"
                        }`}
                      >
                        {entry.type === "IN" ? (
                          <ArrowDownLeft className="h-4 w-4" />
                        ) : (
                          <ArrowUpRight className="h-4 w-4" />
                        )}
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium whitespace-normal break-words">{entry.description}</p>
                        <p className="text-xs text-muted-foreground">
                          {entry.category} · {entry.branch}
                        </p>
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <p
                        className={`num text-sm font-semibold ${
                          entry.type === "IN" ? "text-success" : "text-danger"
                        }`}
                      >
                        {entry.type === "IN" ? "+" : "−"}
                        {formatCurrency(entry.amount)}
                      </p>
                      <p className="eyebrow">{entry.type === "IN" ? "Credit (Inflow)" : "Debit (Outflow)"}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {days.length === 0 ? (
            <p className="px-5 py-12 text-center text-sm text-muted-foreground">
              No money moved on this account yet.
            </p>
          ) : null}
        </div>
        <TablePager
          page={daysPager.page}
          pageCount={daysPager.pageCount}
          pageSize={daysPager.pageSize}
          total={daysPager.total}
          start={daysPager.start}
          end={daysPager.end}
          onPageChange={daysPager.setPage}
          onPageSizeChange={daysPager.setPageSize}
          noun="days"
        />
      </DrilldownModal>
    </div>
  )
}
