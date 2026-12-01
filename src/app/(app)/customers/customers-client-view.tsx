"use client"

import { balanceMeaning, formatSignedBalance } from "@/lib/balance-sign"
import { useMemo, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Coins, UserCheck, Users, Wallet } from "lucide-react"
import { DataTable, type DataColumn } from "@/components/data-table"
import { FilterChips } from "@/components/filter-chips"
import { PeriodPicker, type PickerRange } from "@/components/period-picker"
import { RowsDownload } from "@/components/table-download"
import { Toolbar } from "@/components/shared"
import { Select } from "@/components/ui/select"
import { ShopTag, StatCard, StatGrid, TonePill } from "@/components/shared"
import { formatCurrency, money } from "@/lib/utils"

type CustomerItem = {
  id: string
  name: string
  phone: string
  email: string | null
  address: string | null
  currentBalance: number
  creditLimit: number
  branch: { id: string; name: string; code: string }
  /** Everything they have bought and paid, summed on the server. */
  purchased: number
  paid: number
  /** Invoices in the period on screen (all of them for All time). */
  salesInPeriod: number
  _count: { sales: number; returns: number }
}

type Tab = "ALL" | "BOUGHT" | "OWING" | "WE_OWE" | "CLEAR"

type CustomerPeriod = { range: PickerRange; from: string; date: string; label: string; all: boolean }

export function CustomersClientView({
  customers,
  branches,
  period,
}: {
  customers: CustomerItem[]
  branches: Array<{ id: string; name: string; code: string }>
  period: CustomerPeriod
}) {
  const router = useRouter()
  const [tab, setTab] = useState<Tab>("ALL")
  const [branchFilter, setBranchFilter] = useState("ALL")

  /*
    What the client asked this page to answer, in his words: "I want to know
    which of the customers is owing us and which one is not owing. I want to know
    the total value of item this particular customer has purchased from us."
  */
  const accounts = useMemo(
    () =>
      customers.map((customer) => {
        // Above zero they owe us; below zero we owe them (a credit note).
        const balance = money(customer.currentBalance)
        return { ...customer, balance, owed: Math.max(0, balance), isOwing: balance > 0.005, weOwe: balance < -0.005 }
      }),
    [customers]
  )

  const boughtCount = accounts.filter((account) => account.salesInPeriod > 0).length
  const paidTotal = accounts.reduce((sum, account) => sum + account.paid, 0)
  const owingCount = accounts.filter((account) => account.isOwing).length
  const lifetime = accounts.reduce((sum, account) => sum + account.purchased, 0)
  const totalOwed = accounts.reduce((sum, account) => sum + account.owed, 0)
  const weOweCount = accounts.filter((account) => account.weOwe).length
  const weOweTotal = accounts.reduce((sum, account) => sum + (account.weOwe ? -account.balance : 0), 0)

  const filtered = useMemo(
    () =>
      accounts.filter((account) => {
        if (tab === "BOUGHT" && account.salesInPeriod <= 0) return false
        if (tab === "OWING" && !account.isOwing) return false
        if (tab === "CLEAR" && (account.isOwing || account.weOwe)) return false
        if (tab === "WE_OWE" && !account.weOwe) return false
        if (branchFilter !== "ALL" && account.branch.id !== branchFilter) return false
        return true
      }),
    [accounts, tab, branchFilter]
  )

  type Account = (typeof accounts)[number]
  const columns: DataColumn<Account>[] = [
    {
      id: "name",
      header: "Customer",
      sortValue: (row) => row.name,
      cell: (row) => (
        <div>
          <Link href={`/customers/${row.id}`} className="font-medium text-primary hover:underline">
            {row.name}
          </Link>
          <p className="font-mono text-xs text-muted-foreground">{row.phone}</p>
        </div>
      ),
    },
    { id: "shop", header: "Shop", hideBelow: "lg", sortValue: (row) => row.branch.name, cell: (row) => <ShopTag>{row.branch.code}</ShopTag> },
    { id: "sales", header: "Sales", align: "right", hideBelow: "lg", sortValue: (row) => row.salesInPeriod, cell: (row) => <span className="text-muted-foreground">{row.salesInPeriod}</span> },
    { id: "bought", header: period.all ? "Bought" : "Bought in period", align: "right", sortValue: (row) => row.purchased, cell: (row) => <span className="font-medium">{formatCurrency(row.purchased)}</span> },
    { id: "paid", header: period.all ? "Paid us" : "Paid in period", align: "right", hideBelow: "xl", sortValue: (row) => row.paid, cell: (row) => <span className="text-success">{formatCurrency(row.paid)}</span> },
    {
      id: "owes",
      header: period.all ? "Balance" : `Balance on ${period.date}`,
      align: "right",
      sortValue: (row) => row.balance,
      cell: (row) =>
        row.isOwing ? (
          <TonePill tone="warning">{formatSignedBalance(row.balance)} owes us</TonePill>
        ) : row.weOwe ? (
          <TonePill tone="info">{formatSignedBalance(row.balance)} we owe them</TonePill>
        ) : (
          <TonePill tone="success">Paid up</TonePill>
        ),
    },
  ]

  const sheet = () => [
    [period.all ? "Customers, all time" : `Customers, ${period.label}`],
    [],
    ["Customer", "Phone", "Shop", "Sales", period.all ? "Bought (₦)" : "Bought in period (₦)", period.all ? "Paid (₦)" : "Paid in period (₦)", period.all ? "Balance today (₦)" : `Balance on ${period.date} (₦)`],
    ...filtered.map((row) => [row.name, row.phone, row.branch.name, row.salesInPeriod, Math.round(row.purchased), Math.round(row.paid), Math.round(row.balance)]),
  ]

  return (
    <div className="space-y-5">
      <Toolbar className="justify-between">
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center">
          <PeriodPicker range={period.range} from={period.from} date={period.date} allowAll />
          <TonePill tone={period.all ? "neutral" : "primary"}>{period.all ? "All time" : period.label}</TonePill>
        </div>
        <RowsDownload filename={`customers-${period.all ? "all-time" : `${period.from}-to-${period.date}`}`} rows={sheet()} />
      </Toolbar>
      {!period.all ? (
        <p className="text-xs text-muted-foreground">
          Bought is the invoices dated in the period, paid is the money customers handed over in it, and the balance is what each statement stood at
          when the period ended.
        </p>
      ) : null}

      <StatGrid>
        <StatCard
          label="Customers"
          value={String(accounts.length)}
          hint="Anybody whose name has been on a sale"
          icon={<Users className="h-4 w-4" />}
          onClick={() => setTab("ALL")}
        />
        <StatCard
          label={period.all ? "Bought, all time" : "Bought in this period"}
          value={formatCurrency(lifetime)}
          hint={period.all ? "What everything they took is worth" : `${boughtCount} customer${boughtCount === 1 ? "" : "s"} bought; ${formatCurrency(paidTotal)} paid in the period`}
          icon={<Coins className="h-4 w-4" />}
          tone="primary"
          onClick={period.all ? undefined : () => setTab("BOUGHT")}
        />
        <StatCard
          label={period.all ? "Still owed to us" : `Owed to us on ${period.date}`}
          value={formatCurrency(totalOwed)}
          hint={`${owingCount} customer${owingCount === 1 ? "" : "s"} owing`}
          icon={<Wallet className="h-4 w-4" />}
          tone={totalOwed > 0 ? "warning" : "neutral"}
          onClick={() => setTab("OWING")}
        />
        {weOweCount ? (
          <StatCard
            label="We owe them (credit notes)"
            value={formatSignedBalance(-weOweTotal)}
            hint={`${weOweCount} customer${weOweCount === 1 ? "" : "s"} with credit to use at the till`}
            icon={<Wallet className="h-4 w-4" />}
            onClick={() => setTab("WE_OWE")}
          />
        ) : null}
        <StatCard
          label="Paid up"
          value={String(accounts.length - owingCount - weOweCount)}
          hint="They owe us nothing today"
          icon={<UserCheck className="h-4 w-4" />}
          tone="success"
          onClick={() => setTab("CLEAR")}
        />
      </StatGrid>

      <DataTable
        rows={filtered}
        columns={columns}
        rowKey={(row) => row.id}
        noun="customers"
        filterKey={`${tab}|${branchFilter}`}
        onRowClick={(row) => router.push(`/customers/${row.id}`)}
        searchText={(row) => [row.name, row.phone, row.email, row.branch.name].filter(Boolean).join(" ")}
        searchPlaceholder="Find by name or phone"
        actions={
          branches.length > 1 ? (
            <Select value={branchFilter} onChange={(event) => setBranchFilter(event.target.value)} className="h-10 w-32 sm:w-44" aria-label="Shop">
              <option value="ALL">All shops</option>
              {branches.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                </option>
              ))}
            </Select>
          ) : null
        }
        filters={
          <FilterChips
            label="Show"
            activeKey={tab}
            onSelect={(key) => setTab(key as Tab)}
            chips={[
              { key: "ALL", label: "Everyone", count: accounts.length },
              ...(period.all ? [] : [{ key: "BOUGHT", label: "Bought in this period", count: boughtCount, tone: "primary" as const }]),
              { key: "OWING", label: "Still owing", count: owingCount, tone: "warning" },
              ...(weOweCount ? [{ key: "WE_OWE", label: "We owe them", count: weOweCount }] : []),
              { key: "CLEAR", label: "Paid up", count: accounts.length - owingCount - weOweCount, tone: "success" as const },
            ]}
          />
        }
        card={(row) => ({
          title: row.name,
          subtitle: `${row.phone} · ${row.branch.name}`,
          value: formatCurrency(row.purchased),
          valueHint: row.isOwing ? (
            <span className="text-warning">{formatSignedBalance(row.balance)} owes us</span>
          ) : row.weOwe ? (
            <span>{formatSignedBalance(row.balance)} we owe them</span>
          ) : (
            <span className="text-success">Paid up</span>
          ),
        })}
        empty="No customer matches that filter or shop."
      />
    </div>
  )
}
