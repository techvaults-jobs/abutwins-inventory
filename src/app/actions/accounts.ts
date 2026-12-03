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
import { invoiceDues } from "@/lib/account-settled"
import { money } from "@/lib/utils"
import { openingStockPurchaseWhere, payablePurchaseWhere, purchaseBalance, SUPPLIER_PAYMENT_NOTE } from "@/lib/purchase-money"
import { listAdjustments } from "@/lib/books-data"
import { dueAfterReturns, returnedValueBySale } from "@/lib/returned-value"
import { getFinance, getProfitData } from "@/app/actions/finance"
import {
  comparisonWindow,
  isWatDayKey,
  reportPeriodWindow,
  shiftWatDay,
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

/** A day before any shop record, for "from the start" windows. */
const BOOKS_START = "2020-01-01"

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
    select: { quantity: true, branchId: true, product: { select: { costPrice: true, category: { select: { name: true } } } } },
  })
  const byCategory = new Map<string, number>()
  const byShop = new Map<string, number>()
  let total = 0
  let pieces = 0
  for (const row of rows) {
    const value = row.quantity * money(row.product.costPrice)
    total += value
    pieces += row.quantity
    byCategory.set(row.product.category.name, (byCategory.get(row.product.category.name) ?? 0) + value)
    byShop.set(row.branchId, (byShop.get(row.branchId) ?? 0) + value)
  }
  return {
    total,
    pieces,
    byShop,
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
    select: {
      quantity: true,
      productId: true,
      reference: true,
      businessDate: true,
      branch: { select: { name: true } },
      product: { select: { costPrice: true } },
    },
  })
  // Each move is valued at the unit cost its count saved on that item's line,
  // so the figure here is the one printed on the count report. Today's cost is
  // used only for a line that saved none (no difference on it any more).
  const suffixes = [...new Set(rows.map((row) => countRefOf(row.reference)).filter((ref): ref is string => Boolean(ref)))]
  const recons = suffixes.length
    ? await prisma.reconciliation.findMany({
        where: { OR: suffixes.map((ref) => ({ id: { endsWith: ref } })) },
        select: { id: true, approvedAt: true, items: { select: { productId: true, variance: true, varianceValue: true } } },
      })
    : []
  const reconOf = new Map(recons.map((row) => [row.id.slice(-6), row]))
  const unitCost = new Map<string, number>()
  for (const recon of recons) {
    for (const item of recon.items) {
      if (item.variance !== 0) unitCost.set(`${recon.id.slice(-6)}:${item.productId}`, money(item.varianceValue) / item.variance)
    }
  }
  let found = 0
  let lost = 0
  const byCount = new Map<string, { ref: string; reconId: string | null; shop: string; date: string; found: number; lost: number }>()
  for (const row of rows) {
    const ref = countRefOf(row.reference)
    const unit = (ref ? unitCost.get(`${ref}:${row.productId}`) : undefined) ?? money(row.product.costPrice)
    const value = row.quantity * unit
    const key = ref ?? `other:${row.businessDate}`
    const count = byCount.get(key) ?? {
      ref: ref ?? "",
      reconId: ref ? reconOf.get(ref)?.id ?? null : null,
      shop: row.branch.name,
      date: row.businessDate,
      found: 0,
      lost: 0,
    }
    if (row.businessDate < count.date) count.date = row.businessDate
    if (value >= 0) {
      found += value
      count.found += value
    } else {
      lost += -value
      count.lost += -value
    }
    byCount.set(key, count)
  }
  return {
    found,
    lost,
    net: found - lost,
    counts: [...byCount.values()].filter((row) => row.found >= 0.5 || row.lost >= 0.5).sort((a, b) => a.date.localeCompare(b.date)),
  }
}

/** "Stock count abc123" or "Stock count abc123 corrected" → "abc123". */
function countRefOf(reference: string | null) {
  const match = reference?.match(/^Stock count (\S{6})/)
  return match ? match[1] : null
}

/** Everything after the chosen day: its end, in West Africa Time. */
function afterDay(day: string) {
  return watBounds(day).end
}

/**
 * Stock on the shelf at the end of a past day: today's shelf, with every move
 * since put back. Valued at each item's cost today, like the shelf itself.
 */
async function stockMovedSince(branchId: string | null, day: string) {
  const rows = await prisma.stockMovement.findMany({
    where: { businessDate: { gt: day }, ...(branchId ? { branchId } : {}) },
    select: { quantity: true, branchId: true, product: { select: { costPrice: true, category: { select: { name: true } } } } },
  })
  const byCategory = new Map<string, number>()
  const byShop = new Map<string, number>()
  let value = 0
  let pieces = 0
  for (const row of rows) {
    const amount = row.quantity * money(row.product.costPrice)
    value += amount
    pieces += row.quantity
    byCategory.set(row.product.category.name, (byCategory.get(row.product.category.name) ?? 0) + amount)
    byShop.set(row.branchId, (byShop.get(row.branchId) ?? 0) + amount)
  }
  return { value, pieces, byCategory, byShop }
}

export type ShopTransferLine = { shopId: string; shop: string; received: number; sent: number; net: number; onRoad: number }

/**
 * Stock moved from shop to shop, at each item's cost today (the same price
 * the shelf is valued at), up to the end of the day picked.
 *
 * A transfer moves value only once the receiving shop accepts it: then the
 * sending shop's stock goes down and the receiving shop's goes up by the
 * same amount. A transfer still waiting, or rejected, moves nothing. Read
 * from the shelf moves themselves, so it can never disagree with the stock.
 *
 * Older transfers took stock off the sending shelf when sent; until the other
 * shop accepted, those goods were on the road. They still belong to the
 * sending shop, so they are kept on its sheet as "on the road", never lost.
 */
async function transfersBetweenShops(
  branchId: string | null,
  shops: Array<{ id: string; name: string }>,
  asOf?: string
) {
  const moves = await prisma.stockMovement.findMany({
    where: { kind: { in: ["TRANSFER_IN", "TRANSFER_OUT"] }, ...(asOf ? { businessDate: { lte: asOf } } : {}) },
    select: { quantity: true, branchId: true, reference: true, product: { select: { costPrice: true } } },
  })
  const refs = [...new Set(moves.map((row) => row.reference).filter((ref): ref is string => Boolean(ref)))]
  const transfers = refs.length
    ? await prisma.stockTransfer.findMany({
        where: { transferNumber: { in: refs } },
        select: { transferNumber: true, fromBranchId: true, toBranchId: true },
      })
    : []
  const byNumber = new Map(transfers.map((row) => [row.transferNumber, row]))

  // Value that moved on each transfer at each shop: minus off a shelf, plus onto one.
  const perTransfer = new Map<string, Map<string, number>>()
  const loose = new Map<string, { in: number; out: number }>()
  for (const row of moves) {
    const value = row.quantity * money(row.product.costPrice)
    if (row.reference && byNumber.has(row.reference)) {
      const at = perTransfer.get(row.reference) ?? new Map<string, number>()
      at.set(row.branchId, (at.get(row.branchId) ?? 0) + value)
      perTransfer.set(row.reference, at)
    } else {
      const shop = loose.get(row.branchId) ?? { in: 0, out: 0 }
      if (value >= 0) shop.in += value
      else shop.out += -value
      loose.set(row.branchId, shop)
    }
  }

  const tally = new Map<string, { received: number; sent: number; onRoad: number }>()
  const of = (id: string) => {
    const row = tally.get(id) ?? { received: 0, sent: 0, onRoad: 0 }
    tally.set(id, row)
    return row
  }
  let count = 0
  for (const [ref, at] of perTransfer) {
    const transfer = byNumber.get(ref)!
    const landed = at.get(transfer.toBranchId) ?? 0
    const left = -(at.get(transfer.fromBranchId) ?? 0)
    if (Math.abs(landed) < 0.5 && Math.abs(left) < 0.5) continue
    count += 1
    const onRoad = Math.max(0, left - Math.max(0, landed))
    of(transfer.toBranchId).received += landed
    of(transfer.fromBranchId).sent += left - onRoad
    of(transfer.fromBranchId).onRoad += onRoad
  }
  for (const [shopId, row] of loose) {
    of(shopId).received += row.in
    of(shopId).sent += row.out
  }

  const name = new Map(shops.map((shop) => [shop.id, shop.name]))
  const byShop: ShopTransferLine[] = [...tally.entries()]
    .filter(([shopId]) => !branchId || shopId === branchId)
    .map(([shopId, row]) => ({ shopId, shop: name.get(shopId) ?? "Closed shop", ...row, net: row.received - row.sent }))
    .filter((row) => Math.abs(row.received) >= 1 || Math.abs(row.sent) >= 1 || row.onRoad >= 1)
    .sort((a, b) => a.shop.localeCompare(b.shop))
  const received = byShop.reduce((sum, row) => sum + row.received, 0)
  const sent = byShop.reduce((sum, row) => sum + row.sent, 0)
  const onRoad = byShop.reduce((sum, row) => sum + row.onRoad, 0)
  return { received, sent, net: received - sent, onRoad, byShop, count }
}

/**
 * What customers owed, and what credit they held, at the end of a past day,
 * from each customer's running statement (it matches every balance today to
 * the naira). Handed back as the change since, so today's figures (which
 * follow the one-shop rules of customersOwing) roll back exactly.
 */
async function customerBalancesSince(branchId: string | null, day: string) {
  const cutoff = afterDay(day)
  const moved = await prisma.ledgerEntry.findMany({
    where: { createdAt: { gte: cutoff }, ...(branchId ? { customer: { branchId } } : {}) },
    select: { customerId: true },
    distinct: ["customerId"],
  })
  const ids = moved.map((row) => row.customerId)
  if (ids.length === 0) return { owedChange: 0, creditChange: 0 }
  const [now, before] = await Promise.all([
    prisma.customer.findMany({ where: { id: { in: ids } }, select: { id: true, currentBalance: true } }),
    prisma.ledgerEntry.findMany({
      where: { customerId: { in: ids }, createdAt: { lt: cutoff } },
      orderBy: [{ customerId: "asc" }, { createdAt: "desc" }],
      distinct: ["customerId"],
      select: { customerId: true, balance: true },
    }),
  ])
  const thenById = new Map(before.map((row) => [row.customerId, money(row.balance)]))
  let owedChange = 0
  let creditChange = 0
  for (const person of now) {
    const nowBalance = money(person.currentBalance)
    const thenBalance = thenById.get(person.id) ?? 0
    owedChange += Math.max(0, nowBalance) - Math.max(0, thenBalance)
    creditChange += Math.max(0, -nowBalance) - Math.max(0, -thenBalance)
  }
  return { owedChange, creditChange }
}

/**
 * Supplier bills dated after a past day, and goods sent back after it on
 * earlier bills. Bills are dated as Money in & out dates their bank payment
 * (received, else entered), so the bank and what is owed roll back together.
 */
async function supplierMovesSince(branchId: string | null, day: string) {
  const cutoff = afterDay(day)
  const shop = branchId ? { branchId } : {}
  const [later, sentBack] = await Promise.all([
    prisma.purchase.findMany({
      where: {
        ...shop,
        ...payablePurchaseWhere,
        OR: [{ receivedDate: { gte: cutoff } }, { receivedDate: null, createdAt: { gte: cutoff } }],
      },
      select: { totalAmount: true, paidAmount: true, returnedAmount: true, shippingFee: true },
    }),
    prisma.supplierReturnLine.findMany({
      where: {
        sentAt: { gte: cutoff },
        moneyEffect: "bill",
        purchase: {
          ...shop,
          ...payablePurchaseWhere,
          OR: [{ receivedDate: { lt: cutoff } }, { receivedDate: null, createdAt: { lt: cutoff } }],
        },
      },
      select: { cost: true },
    }),
  ])
  let owedOnLater = 0
  let creditOnLater = 0
  let billedLater = 0
  for (const bill of later) {
    const balance = purchaseBalance(bill)
    owedOnLater += balance.owed
    creditOnLater += balance.surplus
    billedLater += money(bill.totalAmount) - money(bill.returnedAmount)
  }
  const sentBackLater = sentBack.reduce((sum, row) => sum + money(row.cost), 0)
  return { owedOnLater, creditOnLater, billedLater, sentBackLater }
}

export type EquityLine = { key: string; label: string; hint: string; amount: number; href?: string; children?: Array<{ label: string; amount: number }> }

const DAY_MS = 24 * 60 * 60 * 1000
const AGE_BANDS = ["0–30 days", "31–60 days", "61–90 days", "Over 90 days"] as const
const ageBand = (days: number) => (days <= 30 ? 0 : days <= 60 ? 1 : days <= 90 ? 2 : 3)

/**
 * The notes and ratios that go with the balance sheet, written for a phone
 * and gadget business: how fast stock turns into money, how long customers
 * take to pay, how long phones sit on the shelf, and who owes the most.
 */
async function sheetAnalysis(input: {
  branchId: string | null
  owing: Awaited<ReturnType<typeof customersOwing>>
  stock: number
  receivable: number
  payable: number
  cash: number
  creditors: Array<{ id: string; name: string; owed: number }>
}) {
  const { branchId, owing } = input
  const today = watDayKey()
  const from90 = shiftWatDay(today, -89)
  const now = Date.now()

  const [last90, bought90, units, openInvoices] = await Promise.all([
    profitAndLossFor({ from: from90, to: today, start: watBounds(from90).start, end: watBounds(today).end }, branchId),
    prisma.purchase.aggregate({
      where: { ...(branchId ? { branchId } : {}), ...payablePurchaseWhere, createdAt: { gte: watBounds(from90).start } },
      _sum: { totalAmount: true },
    }),
    // Phones and laptops on the shelf, each at what it cost: the money tied up
    // in stock that has not sold.
    prisma.imeiRecord.findMany({
      where: { status: "IN_STOCK", ...(branchId ? { branchId } : {}) },
      select: { imei1: true, createdAt: true, product: { select: { name: true, costPrice: true } }, branch: { select: { name: true } } },
    }),
    owing.length
      ? prisma.sale.findMany({
          where: {
            status: "COMPLETED",
            customerId: { in: owing.map((row) => row.id) },
            paidAmount: { lt: prisma.sale.fields.totalAmount },
            ...(branchId ? { branchId } : {}),
          },
          select: { id: true, customerId: true, status: true, totalAmount: true, paidAmount: true, saleDate: true },
        })
      : Promise.resolve([]),
  ])

  // Receivables by how long they have been owed. Each customer's balance sits
  // on their newest unpaid invoices first (older ones were cleared first);
  // what no invoice explains is debt carried in or left by an exchange.
  const dues = await invoiceDues(openInvoices)
  const byCustomer = new Map<string, typeof openInvoices>()
  for (const sale of openInvoices) {
    const list = byCustomer.get(sale.customerId as string) ?? []
    list.push(sale)
    byCustomer.set(sale.customerId as string, list)
  }
  const receivableAge = AGE_BANDS.map((band) => ({ band, amount: 0, customers: 0 }))
  let offInvoice = 0
  for (const person of owing) {
    let left = person.owed
    const seen = new Set<number>()
    const invoices = (byCustomer.get(person.id) ?? []).sort((a, b) => b.saleDate.getTime() - a.saleDate.getTime())
    for (const invoice of invoices) {
      if (left <= 0.005) break
      const due = dues.get(invoice.id)?.due ?? 0
      if (due <= 0.005) continue
      const portion = Math.min(due, left)
      const band = ageBand(Math.floor((now - invoice.saleDate.getTime()) / DAY_MS))
      receivableAge[band].amount += portion
      if (!seen.has(band)) receivableAge[band].customers += 1
      seen.add(band)
      left -= portion
    }
    if (left > 0.005) offInvoice += left
  }

  const stockAge = AGE_BANDS.map((band) => ({ band, amount: 0, units: 0 }))
  for (const unit of units) {
    const band = ageBand(Math.floor((now - unit.createdAt.getTime()) / DAY_MS))
    stockAge[band].amount += money(unit.product.costPrice)
    stockAge[band].units += 1
  }
  const oldestUnits = units
    .slice()
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .slice(0, 8)
    .map((unit) => ({
      label: unit.product.name,
      imei: unit.imei1,
      shop: unit.branch.name,
      days: Math.floor((now - unit.createdAt.getTime()) / DAY_MS),
      cost: money(unit.product.costPrice),
    }))

  const currentAssets = input.cash + input.receivable + input.stock
  const currentLiabilities = input.payable
  const ratio = (top: number, bottom: number) => (bottom > 0.5 ? top / bottom : null)
  const perDay = (amount: number) => amount / 90
  const days = (balance: number, flow: number) => (perDay(flow) > 0.5 ? balance / perDay(flow) : null)

  return {
    window: { from: from90, to: today },
    workingCapital: currentAssets - currentLiabilities,
    currentRatio: ratio(currentAssets, currentLiabilities),
    quickRatio: ratio(currentAssets - input.stock, currentLiabilities),
    cashRatio: ratio(input.cash, currentLiabilities),
    // How many days of sales the stock on the shelf would last, at cost.
    stockDays: days(input.stock, last90.cost),
    // How many days of sales customers owe us.
    debtorDays: days(input.receivable, last90.netSales),
    // How many days of buying we still owe suppliers for.
    creditorDays: days(input.payable, money(bought90._sum.totalAmount)),
    grossMargin90: last90.grossMargin,
    receivableAge,
    receivableOffInvoice: offInvoice,
    stockAge,
    phoneUnits: units.length,
    oldestUnits,
    topDebtors: owing
      .slice()
      .sort((a, b) => b.owed - a.owed)
      .slice(0, 8)
      .map((row) => ({ id: row.id, name: row.name, shop: row.branch?.name ?? "", amount: row.owed })),
    topCreditors: input.creditors
      .slice()
      .sort((a, b) => b.owed - a.owed)
      .slice(0, 8)
      .map((row) => ({ id: row.id, name: row.name, amount: row.owed })),
  }
}

async function buildBalanceSheet(user: Viewer, asOfInput?: string) {
  const today = watDayKey()
  const asOf = asOfInput && isWatDayKey(asOfInput) && asOfInput < today ? asOfInput : today
  const past = asOf < today
  const cutoff = afterDay(asOf)
  const branchId = (await viewBranchFilter(user)) ?? null
  const [finance, owing, stockNow, shops, creditNoteRows, openingBills, supplierBills, profitToDate, counts, adjustments] = await Promise.all([
    getFinance({ withLedger: past }),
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
    past ? getProfitData("custom", asOf, BOOKS_START) : getProfitData("all"),
    countDifferences(branchId, past ? { from: BOOKS_START, to: asOf } : undefined),
    listAdjustments(branchId),
  ])

  // ---- Today's figures, then rolled back to the day picked ------------------
  const signedAfter = (entries: Array<{ date: Date; type: "IN" | "OUT"; amount: number }>) =>
    entries.filter((row) => row.date >= cutoff).reduce((sum, row) => sum + (row.type === "IN" ? row.amount : -row.amount), 0)
  const cash = finance.cashAccount.balance - (past ? signedAfter(finance.cashAccount.entries) : 0)
  const bank = finance.bankAccount.balance - (past ? signedAfter(finance.bankAccount.entries) : 0)

  const allShops = await prisma.branch.findMany({ select: { id: true, name: true, isActive: true } })
  const [[stockSince, customersSince, suppliersSince], moved] = await Promise.all([
    past
      ? Promise.all([stockMovedSince(branchId, asOf), customerBalancesSince(branchId, asOf), supplierMovesSince(branchId, asOf)])
      : Promise.resolve([null, null, null] as const),
    transfersBetweenShops(branchId, allShops, past ? asOf : undefined),
  ])

  const stockTotal = stockNow.total - (stockSince?.value ?? 0)
  const stockPieces = stockNow.pieces - (stockSince?.pieces ?? 0)
  const stockByCategory = stockNow.byCategory
    .map((row) => ({ label: row.label, amount: row.amount - (stockSince?.byCategory.get(row.label) ?? 0) }))
    .filter((row) => Math.abs(row.amount) >= 1)
    .sort((a, b) => b.amount - a.amount)

  // Each shop's stock at the end of the day, with what it sent and received
  // from the other shops, so a transfer shows as one shop down and one up.
  const movedByShop = new Map(moved.byShop.map((row) => [row.shopId, row]))
  const stockByShop = allShops
    .filter((shop) => !branchId || shop.id === branchId)
    .map((shop) => {
      const onShelf = (stockNow.byShop.get(shop.id) ?? 0) - (stockSince?.byShop.get(shop.id) ?? 0)
      const transfers = movedByShop.get(shop.id)
      return {
        shopId: shop.id,
        shop: shop.name,
        onShelf,
        received: transfers?.received ?? 0,
        sent: transfers?.sent ?? 0,
        net: transfers?.net ?? 0,
        onRoad: transfers?.onRoad ?? 0,
      }
    })
    .filter((row) => allShops.find((shop) => shop.id === row.shopId)?.isActive || Math.abs(row.onShelf) >= 1 || Math.abs(row.net) >= 1 || row.onRoad >= 1)
    .sort((a, b) => b.onShelf - a.onShelf)

  const receivable = owing.reduce((sum, row) => sum + row.owed, 0) - (customersSince?.owedChange ?? 0)
  const creditNotes = creditNoteRows.reduce((sum, row) => sum - money(row.currentBalance), 0) - (customersSince?.creditChange ?? 0)
  const supplierCredit = Math.max(0, finance.supplierCredits.reduce((sum, row) => sum + row.owed, 0) - (suppliersSince?.creditOnLater ?? 0))
  const payable = Math.max(
    0,
    finance.creditors.reduce((sum, row) => sum + row.owed, 0) - (suppliersSince?.owedOnLater ?? 0) + (suppliersSince?.sentBackLater ?? 0)
  )

  const bankChildren = past
    ? []
    : finance.bankAccounts.map((row) => ({
        label: `${row.bankName} ${row.accountNumber}`,
        amount: row.openingBalance + row.salesReceived + row.depositsReceived - row.refundsPaid - row.supplierPaid,
      }))
  if (!past && finance.supplierPaidNoBank > 0) {
    bankChildren.push({ label: "Paid to suppliers from a bank not named yet", amount: -finance.supplierPaidNoBank })
  }

  const assets: SheetLine[] = [
    {
      key: "cash",
      label: "Cash in the tills",
      hint: "Opening cash, plus cash taken, less shop bills, cash pay-outs and cash moved to the bank.",
      amount: cash,
      href: "/finance",
    },
    {
      key: "bank",
      label: "Money in the bank",
      hint: "Transfers and POS taken, plus cash paid in, less supplier payments and refunds by bank.",
      amount: bank,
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
      hint: `${stockPieces.toLocaleString("en-NG")} pieces, each at what it costs us today.`,
      amount: stockTotal,
      href: "/inventory",
      children: stockByCategory.length > 1 ? stockByCategory : undefined,
    },
  ]
  if (moved.onRoad >= 1) {
    assets.push({
      key: "stockOnRoad",
      label: "Stock on the road between shops",
      hint: "Sent from a shop on an older transfer and not yet accepted at the other shop. It is still the sending shop's.",
      amount: moved.onRoad,
      href: "/transfers",
    })
  }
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

  // ---- Owner's equity, built from the records --------------------------------
  // What the business started with, plus every naira of profit since, plus
  // stock found less stock lost, plus the owner's own money in and out, plus
  // corrections posted. Whatever is left to reach what the business actually
  // holds is shown as its own line, "Not explained yet", so the sheet always
  // adds up and the gap is never hidden inside another figure.
  const openingStock = money(openingBills._sum.totalAmount)
  const carriedDebts = await debtsOffInvoice(branchId, owing)
  const salesProfit = profitToDate.shopLines.reduce((sum, row) => sum + row.profit, 0)
  const sales = profitToDate.shopLines.reduce((sum, row) => sum + row.sell, 0)
  const costSold = profitToDate.shopLines.reduce((sum, row) => sum + row.cost, 0)
  const capital = finance.openingCash + finance.openingBank + openingStock + carriedDebts
  const kept = salesProfit - profitToDate.expenses
  const upToDay = adjustments.filter((row) => row.businessDate <= asOf && !row.reversed)
  const ownerIn = upToDay.filter((row) => row.kind === "OWNER_IN").reduce((sum, row) => sum + row.amount, 0)
  const ownerOut = upToDay.filter((row) => row.kind === "OWNER_OUT").reduce((sum, row) => sum + row.amount, 0)
  const corrections = upToDay.filter((row) => row.kind === "CORRECTION").reduce((sum, row) => sum + row.amount, 0)
  // Stock received from other shops less stock sent to them, once accepted.
  // Across every shop it comes to nothing: one shop's loss is another's gain.
  const transfersNet = moved.net
  const explained = capital + kept + counts.net + transfersNet + ownerIn - ownerOut + corrections
  const difference = worth - explained

  const equity: EquityLine[] = [
    {
      key: "capital",
      label: "Capital the business started with",
      hint: "What the shops held when this software started: cash, bank, stock and debts owed to them.",
      amount: capital,
      children: [
        { label: "Opening cash in the tills", amount: finance.openingCash },
        { label: "Opening money in the bank", amount: finance.openingBank },
        { label: "Opening stock, at cost", amount: openingStock },
        { label: "Customer debts carried in (on no invoice)", amount: carriedDebts },
      ],
    },
    {
      key: "kept",
      label: "Retained profit",
      hint: "Profit kept since the start: sales less what the goods cost, less approved shop bills, less any net stock shortage on counts. The same as Profit & loss over the whole time.",
      amount: kept - Math.max(0, -counts.net),
      href: "/accounts/profit-and-loss",
      children: [
        { label: "Sales, after returns", amount: sales },
        { label: "Less cost of the goods sold", amount: -costSold },
        { label: "Less approved shop bills", amount: -profitToDate.expenses },
        ...(counts.net < -0.5 ? [{ label: "Less net stock shortage on counts", amount: counts.net }] : []),
      ],
    },
  ]
  // A net excess on counts is not profit: it is stock found, added to the
  // inventory at cost and carried in equity as a stock surplus.
  if (counts.net > 0.5) {
    equity.push({
      key: "counts",
      label: "Stock surplus on counts",
      hint: "Stock found on approved counts beyond what went missing, at cost. It raised the stock on the shelf, so it is carried here, not as profit.",
      amount: counts.net,
      href: "/accounts/corrections#counts",
      children: [
        { label: "Stock excess on counts", amount: counts.found },
        { label: "Less stock shortage on counts", amount: -counts.lost },
      ],
    })
  }
  if (moved.count > 0) {
    equity.push({
      key: "transfers",
      label: branchId ? "Stock received from other shops less stock sent" : "Stock moved between shops",
      hint: branchId
        ? "Accepted transfers, at cost. Stock sent goes off this shop's stock; stock received comes onto it. A transfer still waiting or rejected moves nothing."
        : "Accepted transfers, at cost. Every naira sent by one shop is received by another, so across all shops it comes to nothing.",
      amount: transfersNet,
      href: "/transfers",
      children: [
        { label: "Received from other shops", amount: moved.received },
        { label: "Sent to other shops", amount: -moved.sent },
      ],
    })
  }
  if (ownerIn || ownerOut) {
    equity.push({
      key: "owner",
      label: "Owner's money put in less taken out",
      hint: "Capital introduced and drawings, posted as adjusting entries.",
      amount: ownerIn - ownerOut,
      href: "/accounts/corrections#adjust",
      children: [
        { label: "Put in", amount: ownerIn },
        { label: "Taken out", amount: -ownerOut },
      ],
    })
  }
  if (corrections) {
    equity.push({
      key: "corrections",
      label: "Corrections posted",
      hint: "Prior-period adjustments, each with a reason, on Corrections.",
      amount: corrections,
      href: "/accounts/corrections#adjust",
    })
  }
  const balanced = Math.abs(difference) <= Math.max(100, Math.abs(totalAssets) / 1_000_000)
  equity.push({
    key: "unexplained",
    label: "Not explained yet",
    hint: balanced
      ? "Nothing left to explain."
      : "Money or stock that moved with no record behind it. The checks below show where it sits and which records look wrong.",
    amount: difference,
  })

  // ---- Where the difference sits -----------------------------------------
  // Stock rolled forward from its papers: what the shops started with, plus
  // every supplier bill, less what was sold at its cost, plus or less the
  // counts. Stock on the shelf beyond that has no paper behind it; stock
  // short of it was billed but is not on the shelf. Whatever is left of the
  // difference is money that moved with no record.
  const billed = money(supplierBills._sum.totalAmount) - money(supplierBills._sum.returnedAmount) - (suppliersSince?.billedLater ?? 0)
  const stockFromPapers = openingStock + billed - costSold + counts.net + transfersNet
  const stockHeld = stockTotal + moved.onRoad
  const stockGap = stockHeld - stockFromPapers
  const moneyGap = difference - stockGap

  return {
    scope: scopeName(branchId, shops),
    branchId,
    asOf,
    past,
    asAt: past ? new Date(cutoff.getTime() - 1).toISOString() : new Date().toISOString(),
    assets,
    liabilities,
    equity,
    totalAssets,
    totalLiabilities,
    totalEquity: worth,
    worth,
    // Ratios and notes for today's sheet; a past date has no stock or debt ages to give.
    analysis: past
      ? null
      : await sheetAnalysis({ branchId, owing, stock: stockTotal, receivable, payable, cash: cash + bank, creditors: finance.creditors }),
    cashHeldForBills: past ? 0 : finance.cashHeldForBills,
    shopStock: {
      rows: stockByShop,
      transfers: moved.count,
      received: moved.received,
      sent: moved.sent,
      onRoad: moved.onRoad,
    },
    check: {
      explain: equity.filter((row) => row.key !== "unexplained").map((row) => ({ label: row.label, amount: row.amount })),
      expected: explained,
      worth,
      difference,
      // Within ₦1 per ₦1m held, or ₦100, it balances.
      balanced,
      stock: {
        opening: openingStock,
        billed,
        costSold,
        counts: counts.net,
        transfers: transfersNet,
        fromPapers: stockFromPapers,
        onShelf: stockTotal,
        onRoad: moved.onRoad,
        held: stockHeld,
        gap: stockGap,
      },
      moneyGap,
    },
    negative: [...assets.filter((row) => row.amount < -0.5).map((row) => row.label)],
  }
}

export type BalanceSheet = Awaited<ReturnType<typeof buildBalanceSheet>>

export async function getBalanceSheet(asOf?: string) {
  const user = await requireUser()
  if (!(await mayRead(user))) return null
  return buildBalanceSheet(user, asOf)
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
    // The client's rule for stock counts: excess and shortage are netted. A
    // net shortage is a loss and comes off the net profit; a net excess is
    // not profit: it raises the closing stock (inventory) as a stock surplus.
    countsFound: counts.found,
    countsLost: counts.lost,
    countsNet: counts.net,
    stockShortage: Math.max(0, -counts.net),
    stockSurplus: Math.max(0, counts.net),
    countList: counts.counts,
    operatingProfit: gross - operating,
    net: gross - operating - Math.max(0, -counts.net),
    netMargin: netSales > 0 ? ((gross - operating - Math.max(0, -counts.net)) / netSales) * 100 : 0,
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

type FlowGroup = "sales" | "debts" | "otherIn" | "suppliers" | "bills" | "refunds" | "otherOut" | "moved" | "opening" | "owner"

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
  owner: "Owner's own money",
}

function flowGroup(entry: { category: string; description: string; type: "IN" | "OUT" }): FlowGroup {
  const category = entry.category
  if (category.startsWith("Sales Revenue")) return "sales"
  if (category === "Collected on account" || category === "Paid on a replacement") return "debts"
  if (category === "Opening cash" || category === "Opening bank") return "opening"
  if (category === "Owner's money put in" || category === "Owner's money taken out") return "owner"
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
  const moneyIn = [line("sales", "in"), line("debts", "in"), line("otherIn", "in"), line("opening", "in"), { ...line("owner", "in"), label: "Owner's money put in" }]
  const moneyOut = [
    line("suppliers", "out"),
    line("bills", "out"),
    line("refunds", "out"),
    line("otherOut", "out"),
    { ...line("owner", "out"), label: "Owner's money taken out" },
  ]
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
