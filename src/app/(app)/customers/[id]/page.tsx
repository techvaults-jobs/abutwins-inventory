import { notFound } from "next/navigation"
import { balanceMeaning, formatSignedBalance } from "@/lib/balance-sign"
import { getCustomer, getCustomerOpening, removeCustomer, updateCustomer } from "@/app/actions/parties"
import { collectPayment } from "@/app/actions/sales"
import { ActionForm } from "@/components/action-form"
import { EditDetailsButton } from "@/components/edit-details-button"
import { CollectMoneyFields } from "@/components/collect-money-fields"
import { PageHeader, StatusBadge } from "@/components/shared"
import { formatCurrency, formatDate, money } from "@/lib/utils"
import { warrantyState } from "@/lib/warranty"
import { statusLabel } from "@/lib/status"
import { prisma } from "@/lib/prisma"
import { returnedValueBySale } from "@/lib/returned-value"
import { invoiceDues } from "@/lib/account-settled"
import { cn } from "@/lib/utils"
import { canApprove, canHardDelete, isShopOwner } from "@/lib/rbac"
import { requireUser } from "@/lib/session"
import { OpeningBalanceCard } from "./opening-balance-card"
import { ContraPanel } from "./contra-panel"
import { getContraSetup } from "@/app/actions/contra"
import { PeriodPicker } from "@/components/period-picker"
import { linkPeriod } from "@/lib/lagos-day"

export default async function CustomerDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ range?: string; from?: string; date?: string }>
}) {
  const { id } = await params
  const period = linkPeriod(await searchParams)
  const [found, opening, contra] = await Promise.all([getCustomer(id), getCustomerOpening(id), getContraSetup(id)])
  if (!found || !opening) notFound()
  // A statement for a period: every line and invoice dated in it (not only the
  // latest few), with the balance brought forward and carried at the end.
  const window = period.window
  const [periodEntries, periodSales, broughtForward] = window
    ? await Promise.all([
        prisma.ledgerEntry.findMany({ where: { customerId: id, createdAt: { gte: window.start, lt: window.end } }, orderBy: { createdAt: "desc" } }),
        prisma.sale.findMany({ where: { customerId: id, saleDate: { gte: window.start, lt: window.end } }, orderBy: { saleDate: "desc" } }),
        prisma.ledgerEntry.findFirst({ where: { customerId: id, createdAt: { lt: window.start } }, orderBy: { createdAt: "desc" }, select: { balance: true } }),
      ])
    : [null, null, null]
  const customer = window ? { ...found, ledgerEntries: periodEntries!, sales: periodSales! } : found
  const openingOfPeriod = money(broughtForward?.balance)
  const closingOfPeriod = window ? (periodEntries!.length ? money(periodEntries![0].balance) : openingOfPeriod) : money(found.currentBalance)
  const me = await requireUser()
  const mayChangeLimit = isShopOwner(me.role) || (await canApprove(me.role))
  // Only someone added by mistake, with nothing on record, can be removed.
  const removable =
    canHardDelete(me.role) &&
    Math.abs(money(customer.currentBalance)) < 0.005 &&
    [found.sales, found.ledgerEntries, found.returns, found.swaps, found.imeiRecords].every((rows) => rows.length === 0)
  const banks = await prisma.bankAccount.findMany({
    where: { isActive: true, branchId: customer.branchId },
    orderBy: [{ bankName: "asc" }, { accountNumber: "asc" }],
    select: { id: true, bankName: true, accountNumber: true, accountName: true },
  })
  // What returns took off each invoice, so a returned sale reads as returned,
  // not as still owing.
  const [returned, dues] = await Promise.all([
    returnedValueBySale(prisma, customer.sales.map((sale) => sale.id)),
    // Each invoice read against this account, so the list below adds up to the
    // balance at the top: what an exchange, a credit or a payment on the
    // account cleared shows as cleared, not as still owing.
    invoiceDues(customer.sales),
  ])
  // Return lines written before they were split read "Refund" even when nothing
  // was paid back. Money only left if the ledger has a pay-out for that return.
  const returnRefs = customer.ledgerEntries
    .filter((entry) => entry.type === "REFUND" && entry.reference?.startsWith("RTN-"))
    .map((entry) => entry.reference!)
  const paidBack = new Set(
    (
      await prisma.financeEntry.findMany({
        where: { reference: { in: returnRefs }, type: "EXPENSE" },
        select: { reference: true },
      })
    ).map((row) => row.reference)
  )
  const lineLabel = (entry: { type: string; reference: string | null; description: string | null }) => {
    if (entry.type === "REFUND" && entry.reference?.startsWith("RTN-") && !paidBack.has(entry.reference)) {
      return { tag: "Returned · debt cleared", tone: "text-success", note: "No money was paid out on this return." }
    }
    if (entry.reference?.startsWith("CTR-")) {
      return entry.type === "PAYMENT"
        ? { tag: "Contra (what we owed them)", tone: "text-success", note: null as string | null }
        : { tag: "Contra undone", tone: "text-warning", note: null as string | null }
    }
    if (entry.type === "ADJUSTMENT" && entry.reference?.startsWith("OBAL")) {
      return { tag: "Opening balance", tone: "text-warning", note: null as string | null }
    }
    const tags: Record<string, { tag: string; tone: string }> = {
      SALE: { tag: entry.reference?.startsWith("RTN-") ? "Owed on a return" : "Bought on credit", tone: "text-warning" },
      PAYMENT: { tag: "Paid us", tone: "text-success" },
      REFUND: { tag: "Refund paid out", tone: "text-danger" },
      ADJUSTMENT: { tag: entry.reference?.startsWith("RTN-") ? "Returned" : "Adjustment", tone: "text-success" },
      CREDIT_NOTE: { tag: "Credit note", tone: "text-info" },
      DISCOUNT: { tag: "Discount", tone: "text-success" },
    }
    return { ...(tags[entry.type] ?? { tag: entry.type, tone: "text-muted-foreground" }), note: null as string | null }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        backHref="/customers"
        title={customer.name}
        description={`${customer.phone} · ${customer.branch.name}`}
        actions={
          <EditDetailsButton
            id={customer.id}
            title={`Edit details: ${customer.name}`}
            description="Put right a name, phone or address typed wrong. What they owe is not changed here."
            save={updateCustomer}
            remove={removable ? { action: removeCustomer, what: customer.name } : undefined}
            fields={[
              { name: "name", label: "Name", value: customer.name, required: true },
              { name: "phone", label: "Phone", value: customer.phone, type: "tel", required: true },
              { name: "email", label: "Email", value: customer.email ?? "", type: "email" },
              {
                name: "creditLimit",
                label: "Credit limit (₦)",
                value: String(money(customer.creditLimit)),
                type: "number",
                locked: !mayChangeLimit,
                hint: mayChangeLimit ? undefined : "A manager, the CEO or the main admin sets this.",
              },
              { name: "address", label: "Address", value: customer.address ?? "", wide: true },
              { name: "notes", label: "Notes", value: customer.notes ?? "", wide: true },
            ]}
          />
        }
      />
      <div className="grid gap-4 md:grid-cols-3">
        <div className="space-y-4">
          <div className="surface-card p-5">
            <p className="text-sm text-muted-foreground">Balance</p>
            <p className="text-2xl font-semibold tabular-nums">{formatSignedBalance(money(customer.currentBalance))}</p>
            <p className="text-sm font-medium">
              {balanceMeaning(money(customer.currentBalance))}
              {money(customer.currentBalance) < -0.005 ? ". It is a credit note they can spend at the till." : ""}
            </p>
            <p className="text-xs text-muted-foreground">No sign means they owe us. A minus means we owe them.</p>
            <p className="text-xs text-muted-foreground">Credit limit {formatCurrency(money(customer.creditLimit))}</p>
          </div>
          <OpeningBalanceCard
            customerId={customer.id}
            customerName={customer.name}
            opening={opening.amount}
            owing={money(customer.currentBalance)}
            history={opening.history}
            canChange={opening.canChange}
          />
        </div>
        <div className="space-y-4 self-start md:col-span-2">
          <div className="surface-card p-5">
            <h3 className="mb-3 font-semibold">Collect money</h3>
            <ActionForm action={collectPayment} submit="Record payment" className="grid gap-3 md:grid-cols-1 md:items-end">
              <input type="hidden" name="customerId" value={customer.id} />
              <CollectMoneyFields banks={banks} allowSplit />
            </ActionForm>
          </div>
          <ContraPanel
            customer={{ id: customer.id, name: customer.name, owing: money(customer.currentBalance) }}
            allowed={contra.allowed}
            suppliers={contra.suppliers}
            history={contra.history}
            canUndo={contra.canUndo}
          />
        </div>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between print:hidden">
        <PeriodPicker range={period.range} from={period.from} date={period.date} allowAll />
        <p className="text-xs text-muted-foreground">
          {window ? `Statement for ${period.label}` : "The latest 30 money lines and 20 purchases. Pick a period for a full statement."}
        </p>
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="surface-card p-5">
          <h3 className="mb-4 font-semibold">Money history</h3>
          {window ? (
            <div className="mb-3 grid grid-cols-2 gap-3 rounded-lg bg-muted/40 p-3 text-sm">
              <div>
                <p className="text-xs text-muted-foreground">Brought forward</p>
                <p className="font-semibold tabular-nums">{formatSignedBalance(openingOfPeriod)}</p>
              </div>
              <div className="text-right">
                <p className="text-xs text-muted-foreground">At the end of the period</p>
                <p className="font-semibold tabular-nums">{formatSignedBalance(closingOfPeriod)}</p>
              </div>
            </div>
          ) : null}
          {customer.ledgerEntries.length === 0 ? <p className="text-sm text-muted-foreground">No money lines {window ? "in this period" : "yet"}.</p> : null}
          <div className="space-y-3 text-sm">
            {customer.ledgerEntries.map((entry) => {
              const label = lineLabel(entry)
              return (
              <div key={entry.id} className="flex justify-between gap-3 border-b border-border/70 pb-2">
                <div className="min-w-0">
                  <p className={cn("text-[11px] font-semibold uppercase tracking-wide", label.tone)}>{label.tag}</p>
                  <p className="font-medium">{entry.description}</p>
                  {label.note ? <p className="text-xs text-success">{label.note}</p> : null}
                  <p className="text-xs text-muted-foreground">{entry.reference} · {formatDate(entry.createdAt)}</p>
                </div>
                <div className="shrink-0 text-right">
                  <p className="tabular-nums">{formatSignedBalance(money(entry.amount))}</p>
                  <p className="text-xs text-muted-foreground tabular-nums">Bal {formatSignedBalance(money(entry.balance))}</p>
                </div>
              </div>
              )
            })}
          </div>
        </div>
        <div className="surface-card p-5">
          <h3 className="mb-4 font-semibold">Purchases</h3>
          {customer.sales.length === 0 ? <p className="text-sm text-muted-foreground">No purchases {window ? "in this period" : "yet"}.</p> : null}
          <div className="space-y-3 text-sm">
            {customer.sales.map((sale) => {
              const back = returned.get(sale.id) ?? 0
              const cancelled = sale.status === "CANCELLED"
              const owed = dues.get(sale.id)
              const due = cancelled ? 0 : owed?.due ?? 0
              const onAccount = cancelled ? 0 : owed?.onAccount ?? 0
              const fullyReturned = back > 0 && back >= money(sale.totalAmount) - 0.005
              return (
              <div key={sale.id} className="flex items-start justify-between gap-3 border-b border-border/70 pb-3 last:border-0 last:pb-0">
                <div className="min-w-0">
                  <a href={`/sales/${sale.id}`} className="whitespace-nowrap font-medium text-primary hover:underline">{sale.invoiceNumber}</a>
                  <div className="mt-1">
                    <StatusBadge value={cancelled ? "CANCELLED" : fullyReturned ? "RETURNED" : due > 0.005 ? "DUE" : "SETTLED"} />
                  </div>
                </div>
                <div className="shrink-0 text-right tabular-nums">
                  <p className="font-medium">{formatCurrency(money(sale.totalAmount))}</p>
                  {back > 0 ? <p className="text-xs text-muted-foreground">Returned {formatCurrency(back)}</p> : null}
                  {cancelled ? (
                    <p className="text-xs text-muted-foreground">Cancelled, not counted</p>
                  ) : due > 0.005 ? (
                    <p className="text-xs text-warning">Still {formatCurrency(due)}</p>
                  ) : onAccount > 0.005 ? (
                    <p className="text-xs text-success" title="Cleared on this customer's account: an exchange, a credit or money paid on the account">
                      Cleared on account
                    </p>
                  ) : fullyReturned && money(sale.paidAmount) <= 0 ? (
                    <p className="text-xs text-success">Nothing owed</p>
                  ) : (
                    <p className="text-xs text-success">Paid</p>
                  )}
                </div>
              </div>
              )
            })}
          </div>
        </div>
      </div>
      {customer.imeiRecords.length ? (
        <div className="surface-card p-5">
          <h3 className="mb-4 font-semibold">Devices & warranty</h3>
          <div className="space-y-3 text-sm">
            {customer.imeiRecords.map((row) => {
              const cover = row.sale ? warrantyState(row.sale.saleDate, row.product.warrantyDays) : null
              return (
                <div key={row.id} className="flex justify-between gap-3 border-b border-border/70 pb-2">
                  <div>
                    <a href={`/imei/${row.id}`} className="font-medium text-primary">{row.imei1}</a>
                    <p className="text-xs text-muted-foreground">{row.product.name} · {statusLabel(row.status)}</p>
                  </div>
                  <span className="text-right text-xs text-muted-foreground">{cover?.label ?? "Not on a sale"}</span>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}
