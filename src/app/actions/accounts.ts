"use server"

import { revalidatePath } from "next/cache"
import type { UserRole } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { requireUser } from "@/lib/session"
import { can } from "@/lib/permissions"
import { isShopOwner } from "@/lib/roles"
import { viewBranchFilter } from "@/lib/branch-scope"
import { writeAudit } from "@/lib/audit"
import { customersOwing } from "@/lib/owed"
import { money } from "@/lib/utils"
import { openingStockPurchaseWhere, payablePurchaseWhere, SUPPLIER_PAYMENT_NOTE } from "@/lib/purchase-money"
import { dueAfterReturns, returnedValueBySale } from "@/lib/returned-value"
import { getFinance, getProfitData } from "@/app/actions/finance"
import {
  comparisonWindow,
  isWatDayKey,
  reportPeriodWindow,
  watBounds,
  watDayKey,
  type ReportRange,
} from "@/lib/lagos-day"

/**
 * The accounts: what the business owns and owes (balance sheet), what it
 * made (profit and loss) and where the money went (cash flow).
 *
 * Nothing here keeps a second set of books. Every figure is read from the
 * function that already owns it, so the accounts cannot disagree with the
 * screens the shops use every day:
 *
 *   cash and bank ............ getFinance (Money in & out)
 *   customers owe us ......... customersOwing (Reports, Customers)
 *   owed to / by suppliers ... getFinance (Suppliers)
 *   stock at cost ............ the shelf, at each item's cost (Business today)
 *   sales, cost, shop bills .. getProfitData (Profit)
 */

const CLOSE_PREFIX = "accounts.close."

type Viewer = Awaited<ReturnType<typeof requireUser>>

/** The accounts are for PROFIT_ROLES: the CEO, the main admin, the Accountant and the Auditor. */
async function mayRead(user: Viewer) {
  return can(user.role, "view.accounts")
}

/** Closing the month: the CEO, the main admin and the Accountant. */
function canCloseBooks(role: UserRole) {
  return isShopOwner(role) || role === "ACCOUNTANT"
}

/** Signing off a close: the Internal Auditor, or the CEO and main admin. */
function canSignOff(role: UserRole) {
  return isShopOwner(role) || role === "AUDITOR"
}

function scopeName(branchId: string | null, shops: Array<{ id: string; name: string }>) {
  return branchId ? (shops.find((shop) => shop.id === branchId)?.name ?? "This shop") : "Every shop"
}

// ---------------------------------------------------------------------------
// Balance sheet
// ---------------------------------------------------------------------------

export type SheetLine = {
  key: string
  label: string
  hint: string
  amount: number
  href?: string
  children?: Array<{ label: string; amount: number }>
}

async function stockAtCost(branchId: string | null) {
  const rows = await prisma.inventory.findMany({
    where: { quantity: { gt: 0 }, ...(branchId ? { branchId } : {}) },
    select: { quantity: true, product: { select: { costPrice: true, category: { select: { name: true } } } } },
  })
  const byCategory = new Map<string, number>()
  let total = 0
  let pieces = 0
  for (const row of rows) {
    const value = row.quantity * money(row.product.costPrice)
    total += value
    pieces += row.quantity
    byCategory.set(row.product.category.name, (byCategory.get(row.product.category.name) ?? 0) + value)
  }
  return {
    total,
    pieces,
    byCategory: [...byCategory.entries()].map(([label, amount]) => ({ label, amount })).sort((a, b) => b.amount - a.amount),
  }
}

/** Customer debts carried in from before the system: owed, but on no invoice. */
async function debtsOffInvoice(branchId: string | null, owing: Awaited<ReturnType<typeof customersOwing>>) {
  if (owing.length === 0) return 0
  const open = await prisma.sale.findMany({
    where: {
      status: "COMPLETED",
      customerId: { in: owing.map((row) => row.id) },
      paidAmount: { lt: prisma.sale.fields.totalAmount },
      ...(branchId ? { branchId } : {}),
    },
    select: { id: true, customerId: true, totalAmount: true, paidAmount: true },
  })
  const returned = await returnedValueBySale(prisma, open.map((row) => row.id))
  const onInvoices = new Map<string, number>()
  for (const sale of open) {
    const due = dueAfterReturns(sale, returned.get(sale.id) ?? 0)
    onInvoices.set(sale.customerId as string, (onInvoices.get(sale.customerId as string) ?? 0) + due)
  }
  return owing.reduce((sum, person) => sum + Math.max(0, person.owed - (onInvoices.get(person.id) ?? 0)), 0)
}

/** Stock found (+) or lost (−) on stock counts, at each item's cost. */
async function countDifferences(branchId: string | null, window?: { from: string; to: string }) {
  const rows = await prisma.stockMovement.findMany({
    where: {
      kind: "COUNT_ADJUST",
      ...(branchId ? { branchId } : {}),
      ...(window ? { businessDate: { gte: window.from, lte: window.to } } : {}),
    },
    select: { quantity: true, product: { select: { costPrice: true } } },
  })
  let found = 0
  let lost = 0
  for (const row of rows) {
    const value = row.quantity * money(row.product.costPrice)
    if (value >= 0) found += value
    else lost += -value
  }
  return { found, lost, net: found - lost }
}

async function buildBalanceSheet(user: Viewer) {
  const branchId = (await viewBranchFilter(user)) ?? null
  const [finance, owing, stock, shops, creditNoteRows, openingBills, supplierBills, allTime, countsAllTime] = await Promise.all([
    getFinance(),
    customersOwing(branchId),
    stockAtCost(branchId),
    prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
    prisma.customer.findMany({
      where: { currentBalance: { lt: 0 }, ...(branchId ? { branchId } : {}) },
      select: { currentBalance: true },
    }),
    // The app's own rules for which bills are opening stock and which are owed.
    prisma.purchase.aggregate({
      where: { ...(branchId ? { branchId } : {}), ...openingStockPurchaseWhere },
      _sum: { totalAmount: true },
    }),
    prisma.purchase.aggregate({
      where: { ...(branchId ? { branchId } : {}), ...payablePurchaseWhere },
      _sum: { totalAmount: true, returnedAmount: true },
    }),
    getProfitData("all"),
    countDifferences(branchId),
  ])

  const receivable = owing.reduce((sum, row) => sum + row.owed, 0)
  const supplierCredit = finance.supplierCredits.reduce((sum, row) => sum + row.owed, 0)
  const payable = finance.creditors.reduce((sum, row) => sum + row.owed, 0)
  const creditNotes = creditNoteRows.reduce((sum, row) => sum - money(row.currentBalance), 0)
  const bankChildren = finance.bankAccounts.map((row) => ({
    label: `${row.bankName} ${row.accountNumber}`,
    amount: row.openingBalance + row.salesReceived + row.depositsReceived - row.refundsPaid - row.supplierPaid,
  }))
  if (finance.supplierPaidNoBank > 0) {
    bankChildren.push({ label: "Paid to suppliers from a bank not named yet", amount: -finance.supplierPaidNoBank })
  }

  const assets: SheetLine[] = [
    {
      key: "cash",
      label: "Cash in the tills",
      hint: "Opening cash, plus cash taken, less shop bills, cash pay-outs and cash moved to the bank.",
      amount: finance.cashAccount.balance,
      href: "/finance",
    },
    {
      key: "bank",
      label: "Money in the bank",
      hint: "Transfers and POS taken, plus cash paid in, less supplier payments and refunds by bank.",
      amount: finance.bankAccount.balance,
      href: "/finance",
      children: bankChildren.length > 1 ? bankChildren : undefined,
    },
    {
      key: "receivable",
      label: "Customers owe us",
      hint: "Sales on credit not yet paid, after returns. The same total as Reports.",
      amount: receivable,
      href: "/customers",
    },
    {
      key: "supplierCredit",
      label: "Suppliers owe us",
      hint: "Credit with suppliers: goods sent back or paid for over the bill.",
      amount: supplierCredit,
      href: "/suppliers",
    },
    {
      key: "stock",
      label: "Stock on the shelf, at cost",
      hint: `${stock.pieces.toLocaleString("en-NG")} pieces, each at what it cost us.`,
      amount: stock.total,
      href: "/inventory",
      children: stock.byCategory.length > 1 ? stock.byCategory : undefined,
    },
  ]
  const liabilities: SheetLine[] = [
    {
      key: "payable",
      label: "We owe suppliers",
      hint: "Supplier bills not yet paid in full. Opening stock is never counted as owed.",
      amount: payable,
      href: "/suppliers",
    },
    {
      key: "creditNotes",
      label: "Credit notes customers can still spend",
      hint: "Store credit from returns. It is the shop's goods the customer is still owed.",
      amount: creditNotes,
      href: "/customers",
    },
  ]

  const totalAssets = assets.reduce((sum, row) => sum + row.amount, 0)
  const totalLiabilities = liabilities.reduce((sum, row) => sum + row.amount, 0)
  const worth = totalAssets - totalLiabilities

  // ---- Does it balance? ------------------------------------------------------
  // What the business should be worth from its own records: what it started
  // with, plus every naira of profit since, plus stock found less stock lost.
  // The gap to what it actually holds is money that moved without a record:
  // owner's money put in or taken out, or a paper still missing.
  const openingStock = money(openingBills._sum.totalAmount)
  const carriedDebts = await debtsOffInvoice(branchId, owing)
  const salesProfit = allTime.shopLines.reduce((sum, row) => sum + row.profit, 0)
  const startedWith = finance.openingCash + finance.openingBank + openingStock + carriedDebts
  const profitSince = salesProfit - allTime.expenses
  const expected = startedWith + profitSince + countsAllTime.net
  const difference = worth - expected

  // Where the difference sits. Stock rolled forward from its papers: what the
  // shops started with, plus every supplier bill, less what was sold at its
  // cost, plus or less the counts. Stock on the shelf beyond that has no paper
  // behind it; stock short of it was billed but is not on the shelf. Whatever
  // is left of the difference is money that moved with no record.
  const billed = money(supplierBills._sum.totalAmount) - money(supplierBills._sum.returnedAmount)
  const costSold = allTime.shopLines.reduce((sum, row) => sum + row.cost, 0)
  const stockFromPapers = openingStock + billed - costSold + countsAllTime.net
  const stockGap = stock.total - stockFromPapers
  const moneyGap = difference - stockGap

  const explain = [
    { label: "Opening cash in the tills", amount: finance.openingCash },
    { label: "Opening money in the bank", amount: finance.openingBank },
    { label: "Opening stock, at cost", amount: openingStock },
    { label: "Customer debts carried in (owed, but on no invoice)", amount: carriedDebts },
    { label: "Profit on sales since the start", amount: salesProfit },
    { label: "Less approved shop bills since the start", amount: -allTime.expenses },
    { label: "Stock found on counts", amount: countsAllTime.found },
    { label: "Less stock missing on counts", amount: -countsAllTime.lost },
  ]

  return {
    scope: scopeName(branchId, shops),
    branchId,
    asAt: new Date().toISOString(),
    assets,
    liabilities,
    totalAssets,
    totalLiabilities,
    worth,
    cashHeldForBills: finance.cashHeldForBills,
    check: {
      explain,
      expected,
      worth,
      difference,
      // Within ₦1 per ₦1m held, or ₦100, it balances.
      balanced: Math.abs(difference) <= Math.max(100, Math.abs(totalAssets) / 1_000_000),
      stock: {
        opening: openingStock,
        billed,
        costSold,
        counts: countsAllTime.net,
        fromPapers: stockFromPapers,
        onShelf: stock.total,
        gap: stockGap,
      },
      moneyGap,
    },
    negative: [...assets.filter((row) => row.amount < -0.5).map((row) => row.label)],
  }
}

export type BalanceSheet = Awaited<ReturnType<typeof buildBalanceSheet>>

export async function getBalanceSheet() {
  const user = await requireUser()
  if (!(await mayRead(user))) return null
  return buildBalanceSheet(user)
}

// ---------------------------------------------------------------------------
// Profit and loss
// ---------------------------------------------------------------------------

async function profitAndLossFor(window: { from: string; to: string; start: Date; end: Date }, branchId: string | null) {
  const [profit, expenses, counts] = await Promise.all([
    getProfitData("custom", window.to, window.from),
    prisma.expense.findMany({
      where: {
        approvedAt: { not: null },
        date: { gte: window.start, lt: window.end },
        ...(branchId ? { branchId } : {}),
      },
      select: { category: true, amount: true },
    }),
    countDifferences(branchId, window),
  ])
  const netSales = profit.shopLines.reduce((sum, row) => sum + row.sell, 0)
  const cost = profit.shopLines.reduce((sum, row) => sum + row.cost, 0)
  const pieces = profit.shopLines.reduce((sum, row) => sum + row.quantity, 0)
  // Invoices whose lines and total disagree: shown, never hidden in a total.
  const otherDifference = profit.invoiceTotal - profit.tax - profit.returnedValue - netSales
  const byCategory = new Map<string, number>()
  for (const row of expenses) byCategory.set(row.category, (byCategory.get(row.category) ?? 0) + money(row.amount))
  const gross = netSales - cost
  const operating = profit.expenses
  return {
    from: window.from,
    to: window.to,
    invoices: profit.invoices,
    pieces,
    invoiceTotal: profit.invoiceTotal,
    returned: profit.returnedValue,
    tax: profit.tax,
    otherDifference: Math.abs(otherDifference) >= 1 ? otherDifference : 0,
    netSales,
    cost,
    gross,
    grossMargin: netSales > 0 ? (gross / netSales) * 100 : 0,
    expenses: [...byCategory.entries()].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount),
    operating,
    countsFound: counts.found,
    countsLost: counts.lost,
    net: gross - operating + counts.net,
    netMargin: netSales > 0 ? ((gross - operating + counts.net) / netSales) * 100 : 0,
    byShop: profit.byShop,
    mismatched: profit.mismatched,
  }
}

export type ProfitAndLoss = Awaited<ReturnType<typeof profitAndLossFor>>

export async function getProfitAndLoss(range: ReportRange = "month", businessDate?: string, fromDate?: string) {
  const user = await requireUser()
  if (!(await mayRead(user))) return null
  const today = watDayKey()
  const day = businessDate && isWatDayKey(businessDate) && businessDate <= today ? businessDate : today
  const window = reportPeriodWindow(day, range, fromDate)
  const previous = comparisonWindow(window, range)
  const branchId = (await viewBranchFilter(user)) ?? null
  const shops = await prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true } })
  const [now, before] = await Promise.all([profitAndLossFor(window, branchId), profitAndLossFor(previous, branchId)])
  return { scope: scopeName(branchId, shops), allShops: !branchId, now, before }
}

// ---------------------------------------------------------------------------
// Cash flow
// ---------------------------------------------------------------------------

type FlowGroup = "sales" | "debts" | "otherIn" | "suppliers" | "bills" | "refunds" | "otherOut" | "moved" | "opening"

const FLOW_LABELS: Record<FlowGroup, string> = {
  sales: "Customers paid for sales",
  debts: "Customers paid what they owed",
  otherIn: "Other money in",
  suppliers: "Paid to suppliers",
  bills: "Shop bills paid",
  refunds: "Refunds and Swap Deal pay-outs",
  otherOut: "Other money paid out",
  moved: "Cash moved from the tills to the bank",
  opening: "Opening money entered",
}

function flowGroup(entry: { category: string; description: string; type: "IN" | "OUT" }): FlowGroup {
  const category = entry.category
  if (category.startsWith("Sales Revenue")) return "sales"
  if (category === "Collected on account" || category === "Paid on a replacement") return "debts"
  if (category === "Opening cash" || category === "Opening bank") return "opening"
  if (category === "Cash to bank" || category === "Cash from the till") return "moved"
  if (category.startsWith("Expense:")) return "bills"
  if (category === "Suppliers payment" || category === "Supplier payment undone") return "suppliers"
  if (category === "Cash pay-out" && entry.description.startsWith(SUPPLIER_PAYMENT_NOTE)) return "suppliers"
  if (category === "Refund on a return" || category === "Swap Deal pay-out") return "refunds"
  return entry.type === "IN" ? "otherIn" : "otherOut"
}

export async function getCashFlow(range: ReportRange = "month", businessDate?: string, fromDate?: string) {
  const user = await requireUser()
  if (!(await mayRead(user))) return null
  const today = watDayKey()
  const day = businessDate && isWatDayKey(businessDate) && businessDate <= today ? businessDate : today
  const window = reportPeriodWindow(day, range, fromDate)
  const branchId = (await viewBranchFilter(user)) ?? null
  const [finance, shops] = await Promise.all([
    getFinance({ withLedger: true }),
    prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
  ])

  type Entry = { date: Date; type: "IN" | "OUT"; category: string; description: string; amount: number; account: "cash" | "bank" }
  const entries: Entry[] = [
    ...finance.cashAccount.entries.map((row) => ({ ...row, account: "cash" as const })),
    ...finance.bankAccount.entries.map((row) => ({ ...row, account: "bank" as const })),
  ]
  const signed = (row: Entry) => (row.type === "IN" ? row.amount : -row.amount)

  // Balances on a day are worked back from today's, which is Money in & out's.
  const nowTotal = finance.cashAccount.balance + finance.bankAccount.balance
  const after = (moment: Date) => entries.filter((row) => row.date >= moment).reduce((sum, row) => sum + signed(row), 0)
  const afterByAccount = (moment: Date, account: "cash" | "bank") =>
    entries.filter((row) => row.account === account && row.date >= moment).reduce((sum, row) => sum + signed(row), 0)
  const opening = nowTotal - after(window.start)
  const closing = nowTotal - after(window.end)

  const groups = new Map<FlowGroup, { in: number; out: number; count: number }>()
  const inWindow = entries.filter((row) => row.date >= window.start && row.date < window.end)
  for (const row of inWindow) {
    const group = flowGroup(row)
    const current = groups.get(group) ?? { in: 0, out: 0, count: 0 }
    if (row.type === "IN") current.in += row.amount
    else current.out += row.amount
    current.count += 1
    groups.set(group, current)
  }
  const line = (group: FlowGroup, direction: "in" | "out") => ({
    key: group,
    label: FLOW_LABELS[group],
    amount: groups.get(group)?.[direction] ?? 0,
    count: groups.get(group)?.count ?? 0,
  })
  const moneyIn = [line("sales", "in"), line("debts", "in"), line("otherIn", "in"), line("opening", "in")]
  const moneyOut = [line("suppliers", "out"), line("bills", "out"), line("refunds", "out"), line("otherOut", "out")]
  // Supplier payments undone come back in; shown against what was paid.
  const suppliersBack = groups.get("suppliers")?.in ?? 0
  if (suppliersBack > 0) moneyIn.push({ key: "suppliers", label: "Supplier payments undone (money back)", amount: suppliersBack, count: 0 })
  const moved = groups.get("moved") ?? { in: 0, out: 0, count: 0 }

  // Day by day, for the chart.
  const days = new Map<string, { day: string; in: number; out: number }>()
  for (const row of inWindow) {
    const group = flowGroup(row)
    if (group === "moved") continue
    const key = watDayKey(row.date)
    const current = days.get(key) ?? { day: key, in: 0, out: 0 }
    if (row.type === "IN") current.in += row.amount
    else current.out += row.amount
    days.set(key, current)
  }

  const totalIn = moneyIn.reduce((sum, row) => sum + row.amount, 0)
  const totalOut = moneyOut.reduce((sum, row) => sum + row.amount, 0)
  return {
    scope: scopeName(branchId, shops),
    from: window.from,
    to: window.to,
    opening,
    openingCash: finance.cashAccount.balance - afterByAccount(window.start, "cash"),
    openingBank: finance.bankAccount.balance - afterByAccount(window.start, "bank"),
    closing,
    closingCash: finance.cashAccount.balance - afterByAccount(window.end, "cash"),
    closingBank: finance.bankAccount.balance - afterByAccount(window.end, "bank"),
    moneyIn: moneyIn.filter((row) => row.amount > 0 || row.key === "sales"),
    moneyOut: moneyOut.filter((row) => row.amount > 0 || row.key === "suppliers" || row.key === "bills"),
    totalIn,
    totalOut,
    net: totalIn - totalOut,
    // Cash paid into the bank leaves the till and lands in the bank: it moves
    // money, it does not make or spend any. Shown so the till and bank split adds up.
    movedOut: moved.out,
    movedIn: moved.in,
    daily: [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)),
    // The flow must explain the change in money exactly; a gap is shown, never hidden.
    gap: closing - opening - (totalIn - totalOut) - (moved.in - moved.out),
    holdsToday: window.to === today,
  }
}

export type CashFlow = NonNullable<Awaited<ReturnType<typeof getCashFlow>>>

// ---------------------------------------------------------------------------
// Month-end close and auditor sign-off
// ---------------------------------------------------------------------------

export type BooksClose = {
  key: string
  asAt: string
  businessDate: string
  scope: string
  branchId: string | null
  closedBy: { id: string; name: string; role: string }
  closedAt: string
  note: string
  totals: { assets: number; liabilities: number; worth: number; difference: number }
  lines: Array<{ side: "asset" | "liability"; key: string; label: string; amount: number }>
  month: { from: string; to: string; netSales: number; gross: number; operating: number; net: number }
  signedOff?: { id: string; name: string; role: string; at: string; note: string }
}

function parseClose(key: string, value: string): BooksClose | null {
  try {
    return { ...(JSON.parse(value) as Omit<BooksClose, "key">), key }
  } catch {
    return null
  }
}

export async function getBooksCloses() {
  const user = await requireUser()
  if (!(await mayRead(user))) return null
  const branchId = (await viewBranchFilter(user)) ?? null
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: CLOSE_PREFIX } }, orderBy: { key: "desc" } })
  const closes = rows
    .map((row) => parseClose(row.key, row.value))
    .filter((row): row is BooksClose => Boolean(row) && (row as BooksClose).branchId === branchId)
    .sort((a, b) => (a.businessDate < b.businessDate ? 1 : -1))
  return {
    closes,
    canClose: canCloseBooks(user.role),
    canSignOff: canSignOff(user.role),
  }
}

/** Freeze today's balance sheet and this month's result, so later months compare against it. */
export async function closeTheBooks(formData: FormData) {
  const user = await requireUser()
  if (!(await can(user.role, "view.accounts")) || !canCloseBooks(user.role)) {
    return { error: "Only the CEO, the main admin or the Accountant can close the books." }
  }
  const note = String(formData.get("note") ?? "").trim().slice(0, 500)
  const sheet = await buildBalanceSheet(user)
  const day = watDayKey()
  const monthFrom = `${day.slice(0, 8)}01`
  const pnl = await profitAndLossFor(
    { from: monthFrom, to: day, start: watBounds(monthFrom).start, end: watBounds(day).end },
    sheet.branchId
  )
  const key = `${CLOSE_PREFIX}${sheet.branchId ?? "all"}.${day}`
  const existing = await prisma.setting.findUnique({ where: { key } })
  const previous = existing ? parseClose(existing.key, existing.value) : null
  if (previous?.signedOff) {
    return { error: "Today's close is already signed off by the auditor. It cannot be closed again." }
  }
  const close: Omit<BooksClose, "key"> = {
    asAt: sheet.asAt,
    businessDate: day,
    scope: sheet.scope,
    branchId: sheet.branchId,
    closedBy: { id: user.id, name: user.name ?? user.email ?? "Staff", role: user.role },
    closedAt: new Date().toISOString(),
    note,
    totals: { assets: sheet.totalAssets, liabilities: sheet.totalLiabilities, worth: sheet.worth, difference: sheet.check.difference },
    lines: [
      ...sheet.assets.map((row) => ({ side: "asset" as const, key: row.key, label: row.label, amount: row.amount })),
      ...sheet.liabilities.map((row) => ({ side: "liability" as const, key: row.key, label: row.label, amount: row.amount })),
    ],
    month: { from: monthFrom, to: day, netSales: pnl.netSales, gross: pnl.gross, operating: pnl.operating, net: pnl.net },
  }
  await prisma.setting.upsert({
    where: { key },
    update: { value: JSON.stringify(close) },
    create: { key, value: JSON.stringify(close), description: `Books closed for ${sheet.scope} on ${day}` },
  })
  await writeAudit({
    userId: user.id,
    action: existing ? "UPDATE" : "CREATE",
    entityType: "BooksClose",
    entityId: key,
    oldValue: existing?.value ?? null,
    newValue: JSON.stringify(close.totals),
    branchId: sheet.branchId ?? user.branchId,
    risk: "MEDIUM",
  })
  revalidatePath("/accounts")
  return { success: true }
}

/** The auditor's sign-off: the figures were checked against the papers. */
export async function signOffClose(formData: FormData) {
  const user = await requireUser()
  if (!(await can(user.role, "view.accounts")) || !canSignOff(user.role)) {
    return { error: "Only the Internal Auditor, the CEO or the main admin can sign off the books." }
  }
  const key = String(formData.get("key") ?? "")
  if (!key.startsWith(CLOSE_PREFIX)) return { error: "That close was not found." }
  const row = await prisma.setting.findUnique({ where: { key } })
  const close = row ? parseClose(row.key, row.value) : null
  if (!close) return { error: "That close was not found." }
  if (close.signedOff) return { error: `Already signed off by ${close.signedOff.name}.` }
  if (close.closedBy.id === user.id) {
    return { error: "The person who closed the books cannot sign them off too. Ask another person to check them." }
  }
  const note = String(formData.get("note") ?? "").trim().slice(0, 500)
  const signed: BooksClose = {
    ...close,
    signedOff: { id: user.id, name: user.name ?? user.email ?? "Staff", role: user.role, at: new Date().toISOString(), note },
  }
  const { key: _key, ...stored } = signed
  void _key
  await prisma.setting.update({ where: { key }, data: { value: JSON.stringify(stored) } })
  await writeAudit({
    userId: user.id,
    action: "APPROVE",
    entityType: "BooksClose",
    entityId: key,
    newValue: JSON.stringify({ signedOff: true, note }),
    branchId: close.branchId ?? user.branchId,
    risk: "MEDIUM",
  })
  revalidatePath("/accounts")
  return { success: true }
}
