import { notFound } from "next/navigation"
import { balanceMeaning, formatSignedBalance } from "@/lib/balance-sign"
import { getCustomer, getCustomerOpening, removeCustomer, updateCustomer } from "@/app/actions/parties"
import { collectPayment } from "@/app/actions/sales"
import { ActionForm } from "@/components/action-form"
import { EditDetailsButton } from "@/components/edit-details-button"
import { CollectMoneyFields } from "@/components/collect-money-fields"
import { PageHeader, StatusBadge } from "@/components/shared"
import { formatCurrency, formatDate, money } from "@/lib/utils"
import { formatPdfMoney } from "@/lib/books-pack"
import { warrantyState } from "@/lib/warranty"
import { statusLabel } from "@/lib/status"
import { prisma } from "@/lib/prisma"
import { returnedValueBySale } from "@/lib/returned-value"
import { invoiceDues } from "@/lib/account-settled"
import { cn } from "@/lib/utils"
import { canApprove, canHardDelete, canManageFinance, isShopOwner } from "@/lib/rbac"
import { requireUser } from "@/lib/session"
import { OpeningBalanceCard } from "./opening-balance-card"
import { ContraPanel } from "./contra-panel"
import { PayCreditCard } from "./pay-credit-card"
import { StatementDownload, type StatementData } from "./statement-download"
import { getContraSetup } from "@/app/actions/contra"
import { PeriodPicker } from "@/components/period-picker"
import { linkPeriod } from "@/lib/lagos-day"
import { summariseAccount, type AccountSummary } from "@/lib/customer-statement"
import { customerRemoval } from "@/lib/party-removal"
import { CREDIT_PAYOUT_PREFIX } from "@/lib/credit-payout"
import { getAppSettings } from "@/lib/settings"
import { letterheadFromSettings } from "@/lib/letterhead"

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
  // A statement: every line and invoice in the period, or since the account
  // opened for All time. All time used to show only the latest 30 lines and
  // 20 invoices, so a busy week of returns pushed months of history off the
  // page and a buyer's account could not be followed from the start.
  const window = period.window
  const [allEntries, allSales, broughtForward] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where: { customerId: id, ...(window ? { createdAt: { gte: window.start, lt: window.end } } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }),
    prisma.sale.findMany({
      where: { customerId: id, ...(window ? { saleDate: { gte: window.start, lt: window.end } } : {}) },
      orderBy: { saleDate: "desc" },
    }),
    window
      ? prisma.ledgerEntry.findFirst({ where: { customerId: id, createdAt: { lt: window.start } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { balance: true } })
      : null,
  ])
  const customer = { ...found, ledgerEntries: allEntries, sales: allSales }
  const openingOfPeriod = money(broughtForward?.balance)
  const closingOfPeriod = window ? (allEntries.length ? money(allEntries[0].balance) : openingOfPeriod) : money(found.currentBalance)
  const me = await requireUser()
  const mayChangeLimit = isShopOwner(me.role) || (await canApprove(me.role))
  const mayPayOut = await canManageFinance(me.role)
  // The CEO and the main admin can remove someone added by mistake; when
  // something keeps them on the system, the button says what.
  const removal = canHardDelete(me.role) ? await customerRemoval(customer.id) : null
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
  const summary = summariseAccount({
    lines: customer.ledgerEntries,
    start: window ? openingOfPeriod : 0,
    end: closingOfPeriod,
    paidBack,
    sales: customer.sales,
  })
  const lineLabel = (entry: { type: string; reference: string | null; description: string | null }) => {
    if (entry.type === "REFUND" && entry.reference?.startsWith("RTN-") && !paidBack.has(entry.reference)) {
      return { tag: "Returned · debt cleared", tone: "text-success", note: "No money was paid out on this return." }
    }
    if (entry.reference?.startsWith("CTR-")) {
      return entry.type === "PAYMENT"
        ? { tag: "Contra (what we owed them)", tone: "text-success", note: null as string | null }
        : { tag: "Contra undone", tone: "text-warning", note: null as string | null }
    }
    if (entry.reference?.startsWith(CREDIT_PAYOUT_PREFIX)) {
      return { tag: "Credit paid out to them", tone: "text-danger", note: null as string | null }
    }
    if (entry.type === "ADJUSTMENT" && entry.reference?.startsWith("OBAL")) {
      return { tag: "Opening balance", tone: "text-warning", note: null as string | null }
    }
    const tags: Record<string, { tag: string; tone: string }> = {
      SALE: { tag: entry.reference?.startsWith("RTN-") ? "Owed on a return" : "Bought on credit", tone: "text-warning" },
      PAYMENT: { tag: entry.description?.startsWith("Down payment") ? "Down payment" : "Paid us", tone: "text-success" },
      REFUND: { tag: "Refund paid out", tone: "text-danger" },
      ADJUSTMENT: { tag: entry.reference?.startsWith("RTN-") ? "Returned" : "Adjustment", tone: "text-success" },
      CREDIT_NOTE: { tag: "Credit note", tone: "text-info" },
      DISCOUNT: { tag: "Discount", tone: "text-success" },
    }
    return { ...(tags[entry.type] ?? { tag: entry.type, tone: "text-muted-foreground" }), note: null as string | null }
  }

  // Where each invoice stands, in the same words as Purchases below.
  const invoiceState = (sale: (typeof customer.sales)[number]) => {
    const back = returned.get(sale.id) ?? 0
    if (sale.status === "CANCELLED") return { back, label: "Cancelled, not counted" }
    const owed = dues.get(sale.id)
    const due = owed?.due ?? 0
    const fullyReturned = back > 0 && back >= money(sale.totalAmount) - 0.005
    if (due > 0.005) return { back, label: `Still owed ${formatPdfMoney(due)}` }
    if ((owed?.onAccount ?? 0) > 0.005) return { back, label: "Cleared on account" }
    if (fullyReturned && money(sale.paidAmount) <= 0) return { back, label: "Returned, nothing owed" }
    return { back, label: fullyReturned ? "Returned" : "Paid" }
  }
  const statement: StatementData = {
    brand: letterheadFromSettings(await getAppSettings()),
    name: customer.name,
    phone: customer.phone,
    shop: customer.branch.name,
    period: window ? period.label : "All time",
    broughtForward: window ? openingOfPeriod : null,
    closing: closingOfPeriod,
    summary: accountRows(summary, window ? openingOfPeriod : null),
    lines: [...customer.ledgerEntries].reverse().map((entry) => ({
      at: entry.createdAt.toISOString(),
      tag: lineLabel(entry).tag,
      description: entry.description ?? "",
      reference: entry.reference ?? "",
      amount: money(entry.amount),
      balance: money(entry.balance),
    })),
    invoices: [...customer.sales].reverse().map((sale) => {
      const state = invoiceState(sale)
      return { number: sale.invoiceNumber, at: sale.saleDate.toISOString(), total: money(sale.totalAmount), returned: state.back, state: state.label }
    }),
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
            remove={removal ? { action: removeCustomer, what: customer.name, blockers: removal.blockers } : undefined}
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
              {money(customer.currentBalance) < -0.005 ? ". They can spend it at the till, or be paid it in money." : ""}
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
            <h3 className="mb-3 font-semibold">{money(customer.currentBalance) > 0.005 ? "Collect money" : "Take a down payment"}</h3>
            <ActionForm action={collectPayment} submit="Record payment" className="grid gap-3 md:grid-cols-1 md:items-end">
              <input type="hidden" name="customerId" value={customer.id} />
              <CollectMoneyFields banks={banks} allowSplit downPayment={{ owing: money(customer.currentBalance) }} />
            </ActionForm>
          </div>
          {mayPayOut && money(customer.currentBalance) < -0.005 ? (
            <PayCreditCard key={money(customer.currentBalance)} customerId={customer.id} customerName={customer.name} credit={money(-money(customer.currentBalance))} banks={banks} />
          ) : null}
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
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
          <p className="text-xs text-muted-foreground">
            {window ? `Statement for ${period.label}` : "Every money line and purchase since the account opened. Pick a period to narrow it."}
          </p>
          <StatementDownload data={statement} />
        </div>
      </div>
      <AccountSummaryCard summary={summary} start={window ? openingOfPeriod : null} end={closingOfPeriod} name={customer.name} />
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

/** The lines that make up the balance, for the card and the downloaded statement alike. */
function accountRows(summary: AccountSummary, start: number | null): Array<{ label: string; value: number; hint?: string }> {
  return [
    ...(start !== null ? [{ label: "Brought forward", value: start }] : []),
    { label: "Opening balance (before this software)", value: summary.opening },
    { label: "Goods bought", value: summary.bought },
    { label: "Money paid to us", value: summary.paid },
    { label: "Contra (paid with what we owed them)", value: summary.contra },
    { label: "Returns that cleared what they owed", value: summary.returns },
    { label: "Credit notes given", value: summary.creditNotes, hint: "Returns and swaps kept on their account as credit" },
    { label: "Discounts", value: summary.discounts },
    { label: "Credit paid out to them in money", value: summary.paidOut, hint: "What we owed them, handed over from the till or a bank" },
    { label: "Corrections (cancelled sales, undone payments, moved invoices)", value: summary.other },
  ].filter((row) => Math.abs(row.value) > 0.005 || row.label === "Goods bought" || row.label === "Money paid to us")
}

/**
 * Where the balance came from, by kind of line, adding up to the balance. For
 * a buyer who disputes what we owe them: every payment, return and credit
 * note since the account opened (or in the period), in one place.
 */
function AccountSummaryCard({
  summary,
  start,
  end,
  name,
}: {
  summary: AccountSummary
  /** Brought forward for a period; null for All time (from nought). */
  start: number | null
  end: number
  name: string
}) {
  const rows = accountRows(summary, start)

  // Where the credit went. From the start, what was given less what was
  // spent at the till and what is left went against invoices they had not
  // paid: without that line, given − spent ≠ left and the buyer reads it as
  // credit gone missing.
  const given = -Math.min(0, summary.creditNotes)
  const left = Math.max(0, -end)
  const againstDebt = money(given + summary.paidAhead + summary.openingCredit - summary.creditUsed - summary.paidOut - left)
  const credit: Array<{ label: string; value: string; total?: boolean }> = [
    { label: "Credit notes given (returns and swaps)", value: formatCurrency(given) },
    ...(summary.paidAhead > 0.005 ? [{ label: "Paid ahead (down payments, money over what they owed)", value: formatCurrency(summary.paidAhead) }] : []),
    ...(summary.openingCredit > 0.005 ? [{ label: "Owed to them before this software", value: formatCurrency(summary.openingCredit) }] : []),
    { label: "Spent at the till on purchases", value: `−${formatCurrency(summary.creditUsed)}` },
    ...(summary.paidOut > 0.005 ? [{ label: "Paid out to them in money", value: `−${formatCurrency(summary.paidOut)}` }] : []),
    ...(start === null && againstDebt > 0.005 ? [{ label: "Paid off invoices they still owed on", value: `−${formatCurrency(againstDebt)}` }] : []),
    ...(start === null ? [{ label: "Left to spend", value: formatCurrency(left), total: true }] : []),
  ]

  return (
    <div className="surface-card p-5">
      <h3 className="font-semibold">{start === null ? "The account from the start" : "The account in this period"}</h3>
      <p className="mb-4 text-xs text-muted-foreground">
        Each line below adds to or takes off what {name} owes. A minus brings it down. Together they make the balance.
      </p>
      <div className="grid gap-6 lg:grid-cols-2">
        <dl className="space-y-2 text-sm">
          {rows.map((row) => (
            <div key={row.label} className="flex justify-between gap-3 border-b border-border/60 pb-1.5">
              <dt>
                {row.label}
                {row.hint ? <span className="block text-xs text-muted-foreground">{row.hint}</span> : null}
              </dt>
              <dd className="shrink-0 tabular-nums">{formatSignedBalance(row.value)}</dd>
            </div>
          ))}
          {Math.abs(summary.gap) > 0.005 ? (
            <div className="flex justify-between gap-3 rounded-md bg-warning/10 px-2 py-1.5 text-warning">
              <dt>Not explained by the lines above. Ask the main admin to check this account.</dt>
              <dd className="shrink-0 tabular-nums">{formatSignedBalance(summary.gap)}</dd>
            </div>
          ) : null}
          <div className="flex justify-between gap-3 pt-1 font-semibold">
            <dt>{start === null ? "Balance now" : "At the end of the period"}</dt>
            <dd className="tabular-nums">{formatSignedBalance(end)}</dd>
          </div>
          <p className="text-xs text-muted-foreground">{balanceMeaning(end)}</p>
        </dl>
        <div className="space-y-3 text-sm">
          <div className="rounded-lg bg-muted/40 p-3">
            <p className="mb-2 font-medium">Their credit</p>
            <dl className="space-y-1">
              {credit.map((row) => (
                <div key={row.label} className={cn("flex justify-between gap-3", row.total && "border-t border-border/60 pt-1 font-medium")}>
                  <dt className={row.total ? undefined : "text-muted-foreground"}>{row.label}</dt>
                  <dd className="shrink-0 tabular-nums">{row.value}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-2 text-xs text-muted-foreground">
              Credit is not kept apart from what they owe: while an invoice is still unpaid, new credit pays it off first. Those
              invoices read Cleared on account under Purchases.
            </p>
          </div>
          {summary.refunded > 0.005 ? (
            <div className="rounded-lg bg-muted/40 p-3">
              <p className="font-medium">Refunded in money {formatCurrency(summary.refunded)}</p>
              <p className="text-xs text-muted-foreground">
                Cash or bank handed back on returns. It gives back what they paid, so it does not change what they owe.
              </p>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
