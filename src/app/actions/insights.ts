"use server"

import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { viewBranchFilter } from "@/lib/branch-scope"
import { requireUser } from "@/lib/session"
import { canSeeBusinessTotals, canSeeProfit, isShopOwner } from "@/lib/roles"
import { writeAudit } from "@/lib/audit"
import { customersOwing } from "@/lib/owed"
import { money } from "@/lib/utils"
import { lineValueAfterOrderDiscount, saleTenders } from "@/lib/sale-money"
import { dueAfterReturns, piecesStillSold, returnedSaleLineIds, returnedValueBySale } from "@/lib/returned-value"
import {
  isWatDayKey,
  reportPeriodWindow,
  comparisonWindow,
  shiftWatDay,
  watBounds,
  watDayKey,
  type ReportRange,
} from "@/lib/lagos-day"

/**
 * Business insights: the CEO's view of where the business is heading, not
 * just where it is today (that is Business today).
 *
 * Every figure here is counted from the record that made it, the same way the
 * Profit page counts it: a sale line earns what it fetched after the order
 * discount, less what it cost on the day it sold, and pieces that came back
 * for a refund or credit note are taken out. Two numbers are estimates and the
 * screen says so: the month-end forecast (this month's daily pace carried to
 * the end of the month) and days of stock (stock at cost over the cost sold
 * per day in the period).
 */

const TARGETS_KEY = "insights.targets"
const DAY_MS = 86_400_000

type Window = { from: string; to: string; start: Date; end: Date }

export type ShopTarget = { sales: number; profit: number }

/** Who may open insights: the business's totals and its profit together. */
function mayOpen(role: Parameters<typeof canSeeProfit>[0]) {
  return canSeeBusinessTotals(role) && canSeeProfit(role)
}

function daysIn(window: { from: string; to: string }) {
  const [fy, fm, fd] = window.from.split("-").map(Number)
  const [ty, tm, td] = window.to.split("-").map(Number)
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / DAY_MS) + 1
}

function itemName(product: { name: string; storage: string | null; color: string | null }) {
  return [product.name, product.storage, product.color].filter(Boolean).join(" · ")
}

function pct(part: number, whole: number) {
  return whole > 0 ? (part / whole) * 100 : 0
}

/** Change as a percentage of the earlier figure; null when there is nothing to compare with. */
function change(now: number, before: number) {
  if (Math.abs(before) < 0.005) return null
  return ((now - before) / Math.abs(before)) * 100
}

function round1(value: number) {
  return Math.round(value * 10) / 10
}

async function readTargets(): Promise<Record<string, ShopTarget>> {
  const row = await prisma.setting.findUnique({ where: { key: TARGETS_KEY } })
  if (!row) return {}
  try {
    const parsed = JSON.parse(row.value) as Record<string, Partial<ShopTarget>>
    const out: Record<string, ShopTarget> = {}
    for (const [branchId, target] of Object.entries(parsed ?? {})) {
      out[branchId] = { sales: Math.max(0, Number(target?.sales) || 0), profit: Math.max(0, Number(target?.profit) || 0) }
    }
    return out
  } catch {
    return {}
  }
}

// ---------------------------------------------------------------------------
// Sales in a window, as profit lines
// ---------------------------------------------------------------------------

async function loadSales(window: Window, branchId: string | null) {
  return prisma.sale.findMany({
    where: {
      status: "COMPLETED",
      saleDate: { gte: window.start, lt: window.end },
      ...(branchId ? { branchId } : {}),
    },
    select: {
      id: true,
      saleDate: true,
      subtotal: true,
      discount: true,
      totalAmount: true,
      paidAmount: true,
      creditNoteUsed: true,
      paymentMethod: true,
      customerId: true,
      branchId: true,
      branch: { select: { name: true } },
      user: { select: { id: true, name: true, role: true } },
      customer: { select: { id: true, name: true, phone: true } },
      payments: { select: { method: true, amount: true } },
      items: {
        select: {
          id: true,
          imeiId: true,
          quantity: true,
          unitPrice: true,
          totalPrice: true,
          costPrice: true,
          listPrice: true,
          priceReason: true,
          product: {
            select: {
              id: true,
              name: true,
              storage: true,
              color: true,
              costPrice: true,
              brand: { select: { name: true } },
              category: { select: { name: true } },
            },
          },
        },
      },
    },
  })
}

type SaleRows = Awaited<ReturnType<typeof loadSales>>
type Returned = Awaited<ReturnType<typeof returnedSaleLineIds>>

type Line = {
  saleId: string
  branchId: string
  userId: string
  productId: string
  item: string
  brand: string
  category: string
  pieces: number
  sell: number
  cost: number
  profit: number
  /** What the line would have fetched at the standard price, less what it fetched. */
  discount: number
  belowCost: boolean
  priceChanged: boolean
  returnedValue: number
}

function toLines(sales: SaleRows, returned: Returned): Line[] {
  return sales.flatMap((sale) =>
    sale.items.map((item) => {
      const kept = piecesStillSold(returned, sale.id, item)
      const fetched = lineValueAfterOrderDiscount(item.totalPrice, sale)
      const share = item.quantity > 0 ? kept / item.quantity : 0
      const unitCost = money(item.costPrice) || money(item.product.costPrice)
      const sell = fetched * share
      const cost = unitCost * kept
      const list = money(item.listPrice)
      return {
        saleId: sale.id,
        branchId: sale.branchId,
        userId: sale.user.id,
        productId: item.product.id,
        item: itemName(item.product),
        brand: item.product.brand.name,
        category: item.product.category.name,
        pieces: kept,
        sell,
        cost,
        profit: sell - cost,
        discount: list > 0 && kept > 0 ? Math.max(0, list * kept - sell) : 0,
        belowCost: kept > 0 && unitCost > 0 && sell < cost - 0.5,
        priceChanged: kept > 0 && Boolean(item.priceReason),
        returnedValue: item.quantity > 0 ? (fetched * Math.max(0, item.quantity - kept)) / item.quantity : 0,
      }
    })
  )
}

type Totals = {
  sales: number
  cost: number
  profit: number
  pieces: number
  invoices: number
  discount: number
  returnedValue: number
  belowCostLines: number
  belowCostLoss: number
  priceChangedLines: number
}

function emptyTotals(): Totals {
  return {
    sales: 0,
    cost: 0,
    profit: 0,
    pieces: 0,
    invoices: 0,
    discount: 0,
    returnedValue: 0,
    belowCostLines: 0,
    belowCostLoss: 0,
    priceChangedLines: 0,
  }
}

function addLine(totals: Totals, line: Line) {
  totals.sales += line.sell
  totals.cost += line.cost
  totals.profit += line.profit
  totals.pieces += line.pieces
  totals.discount += line.discount
  totals.returnedValue += line.returnedValue
  if (line.belowCost) {
    totals.belowCostLines += 1
    totals.belowCostLoss += line.cost - line.sell
  }
  if (line.priceChanged) totals.priceChangedLines += 1
}

/** Totals for the whole window and per key (shop, staff...), invoices counted once each. */
function group(lines: Line[], keyOf: (line: Line) => string) {
  const all = emptyTotals()
  const byKey = new Map<string, Totals>()
  const invoicesAll = new Set<string>()
  const invoicesByKey = new Map<string, Set<string>>()
  for (const line of lines) {
    const key = keyOf(line)
    const row = byKey.get(key) ?? emptyTotals()
    byKey.set(key, row)
    addLine(all, line)
    addLine(row, line)
    // An invoice that came back in full made no sale in the end.
    if (line.pieces > 0) {
      invoicesAll.add(line.saleId)
      const set = invoicesByKey.get(key) ?? new Set<string>()
      set.add(line.saleId)
      invoicesByKey.set(key, set)
    }
  }
  all.invoices = invoicesAll.size
  for (const [key, row] of byKey) row.invoices = invoicesByKey.get(key)?.size ?? 0
  return { all, byKey }
}

async function loadExpenses(window: Window, branchId: string | null) {
  return prisma.expense.findMany({
    where: {
      approvedAt: { not: null },
      date: { gte: window.start, lt: window.end },
      ...(branchId ? { branchId } : {}),
    },
    select: { amount: true, branchId: true, category: true },
  })
}

function sumBy<T>(rows: T[], keyOf: (row: T) => string, valueOf: (row: T) => number) {
  const out = new Map<string, number>()
  for (const row of rows) out.set(keyOf(row), (out.get(keyOf(row)) ?? 0) + valueOf(row))
  return out
}

/** One value per day of the window, oldest first. */
function dailySeries(sales: SaleRows, lines: Line[], window: Window) {
  const days = daysIn(window)
  const index = new Map<string, number>()
  const series = Array.from({ length: days }, (_, i) => {
    const day = shiftWatDay(window.from, i)
    index.set(day, i)
    return { day, sales: 0, profit: 0 }
  })
  const dayOfSale = new Map(sales.map((sale) => [sale.id, watDayKey(sale.saleDate)]))
  for (const line of lines) {
    const i = index.get(dayOfSale.get(line.saleId) ?? "")
    if (i === undefined) continue
    series[i].sales += line.sell
    series[i].profit += line.profit
  }
  return series
}

// ---------------------------------------------------------------------------
// The page's data
// ---------------------------------------------------------------------------

export type Attention = {
  tone: "danger" | "warning" | "good" | "info"
  title: string
  detail: string
  href?: string
}

export async function getBusinessInsights(range: ReportRange = "month", businessDate?: string, fromDate?: string) {
  const user = await requireUser()
  if (!mayOpen(user.role)) return null

  const today = watDayKey()
  const day = businessDate && isWatDayKey(businessDate) && businessDate <= today ? businessDate : today
  const window: Window = reportPeriodWindow(day, range, fromDate)
  const branchId = (await viewBranchFilter(user)) ?? null
  const shopWhere = branchId ? { branchId } : {}

  // The month the period ends in, for targets and the forecast. Measured up to
  // the period's last day, so a past month shows how it finished.
  const monthFrom = `${window.to.slice(0, 8)}01`
  const month: Window = { from: monthFrom, to: window.to, start: watBounds(monthFrom).start, end: watBounds(window.to).end }
  const [my, mm] = monthFrom.split("-").map(Number)
  const daysInMonth = new Date(Date.UTC(my, mm, 0)).getUTCDate()
  const monthDaysGone = Number(window.to.slice(8, 10))
  const lastMonthTo = shiftWatDay(monthFrom, -1)
  const lastMonthFrom = `${lastMonthTo.slice(0, 8)}01`
  const lastMonth: Window = {
    from: lastMonthFrom,
    to: lastMonthTo,
    start: watBounds(lastMonthFrom).start,
    end: watBounds(lastMonthTo).end,
  }
  const sameWindow = (a: Window, b: Window) => a.from === b.from && a.to === b.to

  const previous: Window = comparisonWindow(window, range)

  const [
    branches,
    returned,
    sales,
    prevSales,
    expenses,
    prevExpenses,
    stockRows,
    imeiInShop,
    lastSold,
    countAdjust,
    cancelled,
    targets,
  ] = await Promise.all([
    prisma.branch.findMany({
      where: { isActive: true, ...(branchId ? { id: branchId } : {}) },
      select: { id: true, name: true },
      orderBy: [{ isHq: "desc" }, { name: "asc" }],
    }),
    returnedSaleLineIds(prisma),
    loadSales(window, branchId),
    loadSales(previous, branchId),
    loadExpenses(window, branchId),
    loadExpenses(previous, branchId),
    prisma.inventory.findMany({
      where: { ...shopWhere, quantity: { gt: 0 } },
      select: {
        branchId: true,
        quantity: true,
        product: {
          select: {
            id: true,
            name: true,
            storage: true,
            color: true,
            tracking: true,
            costPrice: true,
            createdAt: true,
            category: { select: { name: true } },
          },
        },
      },
    }),
    // Phones on the shelf, each with the day it reached the system.
    prisma.imeiRecord.findMany({
      where: { status: "IN_STOCK", ...shopWhere },
      select: {
        id: true,
        imei1: true,
        createdAt: true,
        branchId: true,
        branch: { select: { name: true } },
        product: { select: { name: true, storage: true, color: true, costPrice: true } },
      },
    }),
    // The last time each item sold anywhere in scope, for items without an IMEI.
    prisma.saleItem.groupBy({
      by: ["productId"],
      where: { sale: { status: "COMPLETED", ...shopWhere } },
      _max: { createdAt: true },
    }),
    // Stock counts that found less (or more) than the shelf said.
    prisma.stockMovement.findMany({
      where: { kind: "COUNT_ADJUST", businessDate: { gte: window.from, lte: window.to }, ...shopWhere },
      select: { quantity: true, product: { select: { costPrice: true } } },
    }),
    prisma.sale.count({
      where: { status: "CANCELLED", saleDate: { gte: window.start, lt: window.end }, ...shopWhere },
    }),
    readTargets(),
  ])

  const monthSales = sameWindow(month, window) ? sales : await loadSales(month, branchId)
  const lastMonthSales = sameWindow(lastMonth, previous) ? prevSales : await loadSales(lastMonth, branchId)

  const lines = toLines(sales, returned)
  const prevLines = toLines(prevSales, returned)
  const monthLines = toLines(monthSales, returned)
  const lastMonthLines = toLines(lastMonthSales, returned)

  const byShop = group(lines, (line) => line.branchId)
  const prevByShop = group(prevLines, (line) => line.branchId)
  const monthByShop = group(monthLines, (line) => line.branchId)
  const lastMonthByShop = group(lastMonthLines, (line) => line.branchId)
  const now = byShop.all
  const before = prevByShop.all

  const expenseTotal = expenses.reduce((sum, row) => sum + money(row.amount), 0)
  const prevExpenseTotal = prevExpenses.reduce((sum, row) => sum + money(row.amount), 0)
  const expenseByShop = sumBy(expenses, (row) => row.branchId, (row) => money(row.amount))
  const expenseByCategory = [...sumBy(expenses, (row) => row.category, (row) => money(row.amount)).entries()]
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount)

  const periodDays = daysIn(window)

  // ---- Headline -----------------------------------------------------------
  const margin = pct(now.profit, now.sales)
  const prevMargin = pct(before.profit, before.sales)
  const net = now.profit - expenseTotal
  const prevNet = before.profit - prevExpenseTotal
  const avgSale = now.invoices ? now.sales / now.invoices : 0
  const prevAvgSale = before.invoices ? before.sales / before.invoices : 0
  const headline = {
    sales: { value: now.sales, change: change(now.sales, before.sales), before: before.sales },
    profit: { value: now.profit, change: change(now.profit, before.profit), before: before.profit },
    margin: { value: round1(margin), points: before.sales > 0 ? round1(margin - prevMargin) : null, before: round1(prevMargin) },
    expenses: { value: expenseTotal, change: change(expenseTotal, prevExpenseTotal), before: prevExpenseTotal },
    net: { value: net, change: change(net, prevNet), before: prevNet },
    invoices: { value: now.invoices, change: change(now.invoices, before.invoices), before: before.invoices },
    avgSale: { value: avgSale, change: change(avgSale, prevAvgSale), before: prevAvgSale },
    pieces: { value: now.pieces, change: change(now.pieces, before.pieces), before: before.pieces },
  }

  // ---- This period against the one before, day by day ----------------------
  const series = dailySeries(sales, lines, window)
  const prevSeries = dailySeries(prevSales, prevLines, previous)
  const compare = series.map((row, i) => ({
    day: row.day,
    sales: row.sales,
    profit: row.profit,
    before: prevSeries[i]?.sales ?? 0,
    beforeDay: prevSeries[i]?.day ?? "",
  }))

  // ---- Stock: value per shop, ageing, days of stock --------------------------
  const stockValueByShop = new Map<string, number>()
  for (const row of stockRows) {
    stockValueByShop.set(row.branchId, (stockValueByShop.get(row.branchId) ?? 0) + row.quantity * money(row.product.costPrice))
  }
  const stockValue = [...stockValueByShop.values()].reduce((sum, value) => sum + value, 0)

  const AGE_BANDS = [
    { label: "Under 30 days", min: 0, max: 30 },
    { label: "31–60 days", min: 31, max: 60 },
    { label: "61–90 days", min: 61, max: 90 },
    { label: "Over 90 days", min: 91, max: Infinity },
  ] as const
  const bandOf = (days: number) => AGE_BANDS.findIndex((band) => days >= band.min && days <= band.max)
  const ageing = AGE_BANDS.map((band) => ({ band: band.label, phones: 0, phoneValue: 0, other: 0, otherValue: 0 }))
  const nowMs = Date.now()

  const oldPhones = imeiInShop
    .map((row) => ({
      id: row.id,
      imei: row.imei1,
      item: itemName(row.product),
      shop: row.branch.name,
      days: Math.max(0, Math.floor((nowMs - row.createdAt.getTime()) / DAY_MS)),
      cost: money(row.product.costPrice),
    }))
    .sort((a, b) => b.days - a.days)
  for (const phone of oldPhones) {
    const band = ageing[bandOf(phone.days)]
    band.phones += 1
    band.phoneValue += phone.cost
  }

  // Items without an IMEI have no arrival date per piece, so their age is the
  // time since the item last sold (or since it was added, if it never has).
  const lastSoldAt = new Map(lastSold.map((row) => [row.productId, row._max.createdAt]))
  const slowItems: Array<{ item: string; category: string; inShop: number; value: number; days: number; neverSold: boolean }> = []
  const otherByProduct = new Map<string, (typeof slowItems)[number]>()
  for (const row of stockRows) {
    if (row.product.tracking === "IMEI") continue
    const last = lastSoldAt.get(row.product.id)
    const days = Math.max(0, Math.floor((nowMs - (last ?? row.product.createdAt).getTime()) / DAY_MS))
    const value = row.quantity * money(row.product.costPrice)
    const current = otherByProduct.get(row.product.id) ?? {
      item: itemName(row.product),
      category: row.product.category.name,
      inShop: 0,
      value: 0,
      days,
      neverSold: !last,
    }
    current.inShop += row.quantity
    current.value += value
    otherByProduct.set(row.product.id, current)
  }
  for (const row of otherByProduct.values()) {
    const band = ageing[bandOf(row.days)]
    band.other += row.inShop
    band.otherValue += row.value
    if (row.days > 60) slowItems.push(row)
  }
  slowItems.sort((a, b) => b.value - a.value)
  const agedValue = ageing[2].phoneValue + ageing[2].otherValue + ageing[3].phoneValue + ageing[3].otherValue
  const over90Value = ageing[3].phoneValue + ageing[3].otherValue

  // ---- Shop scorecard -----------------------------------------------------
  const shops = branches.map((branch) => {
    const row = byShop.byKey.get(branch.id) ?? emptyTotals()
    const prev = prevByShop.byKey.get(branch.id) ?? emptyTotals()
    const bills = expenseByShop.get(branch.id) ?? 0
    const shopStock = stockValueByShop.get(branch.id) ?? 0
    const costPerDay = row.cost / periodDays
    const shopMargin = pct(row.profit, row.sales)
    const prevShopMargin = pct(prev.profit, prev.sales)
    return {
      branchId: branch.id,
      shop: branch.name,
      sales: row.sales,
      salesChange: change(row.sales, prev.sales),
      profit: row.profit,
      margin: round1(shopMargin),
      marginPoints: prev.sales > 0 ? round1(shopMargin - prevShopMargin) : null,
      invoices: row.invoices,
      avgSale: row.invoices ? row.sales / row.invoices : 0,
      discount: row.discount,
      returnedValue: row.returnedValue,
      returnRate: round1(pct(row.returnedValue, row.sales + row.returnedValue)),
      bills,
      net: row.profit - bills,
      stockValue: shopStock,
      daysOfStock: costPerDay > 0 ? Math.round(shopStock / costPerDay) : null,
    }
  })
  shops.sort((a, b) => b.net - a.net)

  // ---- Targets and the month's pace -----------------------------------------
  const pace = branches.map((branch) => {
    const mtd = monthByShop.byKey.get(branch.id) ?? emptyTotals()
    const last = lastMonthByShop.byKey.get(branch.id) ?? emptyTotals()
    const target = targets[branch.id] ?? { sales: 0, profit: 0 }
    const forecastSales = monthDaysGone > 0 ? (mtd.sales / monthDaysGone) * daysInMonth : 0
    const forecastProfit = monthDaysGone > 0 ? (mtd.profit / monthDaysGone) * daysInMonth : 0
    const daysLeft = daysInMonth - monthDaysGone
    return {
      branchId: branch.id,
      shop: branch.name,
      salesSoFar: mtd.sales,
      profitSoFar: mtd.profit,
      forecastSales,
      forecastProfit,
      lastMonthSales: last.sales,
      lastMonthProfit: last.profit,
      targetSales: target.sales,
      targetProfit: target.profit,
      // What each remaining day has to bring in to reach the target.
      neededPerDay: target.sales > 0 && daysLeft > 0 ? Math.max(0, (target.sales - mtd.sales) / daysLeft) : 0,
      progress: target.sales > 0 ? round1(pct(mtd.sales, target.sales)) : null,
      onTrack: target.sales > 0 ? forecastSales >= target.sales : null,
    }
  })
  const paceTotals = pace.reduce(
    (sum, row) => ({
      salesSoFar: sum.salesSoFar + row.salesSoFar,
      profitSoFar: sum.profitSoFar + row.profitSoFar,
      forecastSales: sum.forecastSales + row.forecastSales,
      forecastProfit: sum.forecastProfit + row.forecastProfit,
      lastMonthSales: sum.lastMonthSales + row.lastMonthSales,
      targetSales: sum.targetSales + row.targetSales,
      targetProfit: sum.targetProfit + row.targetProfit,
    }),
    { salesSoFar: 0, profitSoFar: 0, forecastSales: 0, forecastProfit: 0, lastMonthSales: 0, targetSales: 0, targetProfit: 0 }
  )

  // ---- Staff scorecard ----------------------------------------------------
  const staffNames = new Map<string, { name: string; role: string; shop: string }>()
  for (const sale of sales) {
    if (!staffNames.has(sale.user.id)) staffNames.set(sale.user.id, { name: sale.user.name ?? "Unknown", role: sale.user.role, shop: sale.branch.name })
  }
  const byStaff = group(lines, (line) => line.userId)
  const staff = [...byStaff.byKey.entries()]
    .map(([userId, row]) => ({
      userId,
      name: staffNames.get(userId)?.name ?? "Unknown",
      role: staffNames.get(userId)?.role ?? "",
      shop: staffNames.get(userId)?.shop ?? "",
      sales: row.sales,
      profit: row.profit,
      margin: round1(pct(row.profit, row.sales)),
      invoices: row.invoices,
      pieces: row.pieces,
      avgSale: row.invoices ? row.sales / row.invoices : 0,
      discount: row.discount,
      discountShare: round1(pct(row.discount, row.sales + row.discount)),
      belowCostLines: row.belowCostLines,
      belowCostLoss: row.belowCostLoss,
      priceChangedLines: row.priceChangedLines,
      returnedValue: row.returnedValue,
    }))
    .sort((a, b) => b.sales - a.sales)

  // ---- Where the profit comes from ------------------------------------------
  function mix(keyOf: (line: Line) => string) {
    const grouped = group(lines, keyOf)
    return [...grouped.byKey.entries()]
      .map(([name, row]) => ({
        name,
        sales: row.sales,
        profit: row.profit,
        pieces: row.pieces,
        margin: round1(pct(row.profit, row.sales)),
        share: round1(pct(row.profit, now.profit)),
      }))
      .filter((row) => row.pieces > 0)
      .sort((a, b) => b.profit - a.profit)
  }
  const byBrand = mix((line) => line.brand)
  const byCategory = mix((line) => line.category)
  const byItem = mix((line) => line.item)

  // How few items make most of the profit.
  const positiveProfit = byItem.filter((row) => row.profit > 0)
  const positiveTotal = positiveProfit.reduce((sum, row) => sum + row.profit, 0)
  let running = 0
  let itemsFor80 = 0
  for (const row of positiveProfit) {
    running += row.profit
    itemsFor80 += 1
    if (running >= positiveTotal * 0.8) break
  }
  const losers = byItem.filter((row) => row.profit < 0).sort((a, b) => a.profit - b.profit).slice(0, 8)

  // ---- How customers paid -----------------------------------------------------
  const tender = { cash: 0, bank: 0, credit: 0, creditNote: 0 }
  for (const sale of sales) {
    const split = saleTenders(sale)
    tender.cash += split.cash
    tender.bank += split.bank
    tender.credit += split.credit
    tender.creditNote += split.creditNote
  }

  // ---- When the shops are busy (West Africa Time) ----------------------------
  const heat = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ invoices: 0, value: 0 })))
  for (const sale of sales) {
    const wat = new Date(sale.saleDate.getTime() + 60 * 60 * 1000)
    const weekday = (wat.getUTCDay() + 6) % 7 // Monday first
    const cell = heat[weekday][wat.getUTCHours()]
    cell.invoices += 1
    cell.value += money(sale.totalAmount)
  }

  // ---- Customers ---------------------------------------------------------------
  const named = sales.filter((sale) => sale.customerId)
  const buyerIds = [...new Set(named.map((sale) => sale.customerId as string))]
  const earlier = buyerIds.length
    ? await prisma.sale.groupBy({
        by: ["customerId"],
        where: { status: "COMPLETED", customerId: { in: buyerIds }, saleDate: { lt: window.start } },
        _count: { _all: true },
      })
    : []
  const cameBefore = new Set(earlier.map((row) => row.customerId))
  const salesPerBuyer = sumBy(named, (sale) => sale.customerId as string, () => 1)
  const lineValueBySale = sumBy(lines, (line) => line.saleId, (line) => line.sell)
  const spendByBuyer = sumBy(named, (sale) => sale.customerId as string, (sale) => lineValueBySale.get(sale.id) ?? 0)
  const repeatBuyers = buyerIds.filter((id) => cameBefore.has(id) || (salesPerBuyer.get(id) ?? 0) > 1).length
  const buyerInfo = new Map(named.map((sale) => [sale.customerId as string, sale.customer]))
  const topCustomers = [...spendByBuyer.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([id, spend]) => ({
      id,
      name: buyerInfo.get(id)?.name ?? "Customer",
      phone: buyerInfo.get(id)?.phone ?? "",
      spend,
      invoices: salesPerBuyer.get(id) ?? 0,
      returning: cameBefore.has(id),
    }))
  const walkIn = sales.filter((sale) => !sale.customerId).length
  const customers = {
    buyers: buyerIds.length,
    repeatBuyers,
    repeatShare: round1(pct(repeatBuyers, buyerIds.length)),
    newBuyers: buyerIds.length - buyerIds.filter((id) => cameBefore.has(id)).length,
    walkIn,
    walkInShare: round1(pct(walkIn, sales.length)),
    top: topCustomers,
  }

  // ---- Who owes us, by how long ---------------------------------------------
  // The total is the same one Reports shows (customersOwing). It is spread over
  // each customer's unpaid invoices newest first, on the usual reading that a
  // payment clears the oldest debt; whatever is left is on no invoice at all.
  const owing = await customersOwing(branchId)
  const owingIds = owing.map((row) => row.id)
  const openInvoices = owingIds.length
    ? await prisma.sale.findMany({
        where: {
          status: "COMPLETED",
          customerId: { in: owingIds },
          paidAmount: { lt: prisma.sale.fields.totalAmount },
          ...shopWhere,
        },
        select: { id: true, customerId: true, saleDate: true, totalAmount: true, paidAmount: true },
        orderBy: { saleDate: "desc" },
      })
    : []
  const returnedOnOpen = await returnedValueBySale(
    prisma,
    openInvoices.map((row) => row.id)
  )
  const DEBT_BANDS = ["0–30 days", "31–60 days", "61–90 days", "Over 90 days", "Not on an invoice"] as const
  const debtBands = DEBT_BANDS.map((band) => ({ band, amount: 0, customers: new Set<string>() }))
  const debtBandOf = (days: number) => (days <= 30 ? 0 : days <= 60 ? 1 : days <= 90 ? 2 : 3)
  const invoicesByCustomer = new Map<string, typeof openInvoices>()
  for (const row of openInvoices) {
    const list = invoicesByCustomer.get(row.customerId as string) ?? []
    list.push(row)
    invoicesByCustomer.set(row.customerId as string, list)
  }
  const debtors = owing.map((person) => {
    let left = person.owed
    let oldestDays = 0
    let onInvoice = false
    for (const invoice of invoicesByCustomer.get(person.id) ?? []) {
      if (left <= 0.005) break
      const due = dueAfterReturns(invoice, returnedOnOpen.get(invoice.id) ?? 0)
      if (due <= 0.005) continue
      const portion = Math.min(due, left)
      const days = Math.max(0, Math.floor((nowMs - invoice.saleDate.getTime()) / DAY_MS))
      const band = debtBands[debtBandOf(days)]
      band.amount += portion
      band.customers.add(person.id)
      oldestDays = Math.max(oldestDays, days)
      onInvoice = true
      left -= portion
    }
    if (left > 0.005) {
      debtBands[4].amount += left
      debtBands[4].customers.add(person.id)
    }
    return {
      id: person.id,
      name: person.name,
      phone: person.phone,
      shop: person.branch.name,
      owed: person.owed,
      oldestDays,
      onInvoice,
    }
  })
  const debt = {
    total: owing.reduce((sum, row) => sum + row.owed, 0),
    bands: debtBands.map((row) => ({ band: row.band, amount: row.amount, customers: row.customers.size })),
    over60: debtBands[2].amount + debtBands[3].amount,
    top: debtors.sort((a, b) => b.owed - a.owed).slice(0, 10),
  }

  // ---- Leakage ----------------------------------------------------------------
  const countLossUnits = countAdjust.filter((row) => row.quantity < 0).reduce((sum, row) => sum - row.quantity, 0)
  const countLossValue = countAdjust
    .filter((row) => row.quantity < 0)
    .reduce((sum, row) => sum - row.quantity * money(row.product.costPrice), 0)
  const countGainUnits = countAdjust.filter((row) => row.quantity > 0).reduce((sum, row) => sum + row.quantity, 0)
  const leakage = {
    discount: now.discount,
    discountShare: round1(pct(now.discount, now.sales + now.discount)),
    prevDiscount: before.discount,
    belowCostLines: now.belowCostLines,
    belowCostLoss: now.belowCostLoss,
    priceChangedLines: now.priceChangedLines,
    returnedValue: now.returnedValue,
    returnRate: round1(pct(now.returnedValue, now.sales + now.returnedValue)),
    countLossUnits,
    countLossValue,
    countGainUnits,
    cancelled,
  }

  // ---- What needs the CEO's attention ------------------------------------------
  const attention: Attention[] = []
  const naira = (n: number) => `₦${Math.round(n).toLocaleString("en-NG")}`
  const salesChange = headline.sales.change
  if (salesChange !== null && salesChange <= -10) {
    attention.push({
      tone: salesChange <= -25 ? "danger" : "warning",
      title: `Sales are down ${Math.abs(Math.round(salesChange))}% on the period before`,
      detail: `${naira(now.sales)} against ${naira(before.sales)} over the same number of days.`,
      href: "/reports",
    })
  } else if (salesChange !== null && salesChange >= 10) {
    attention.push({
      tone: "good",
      title: `Sales are up ${Math.round(salesChange)}% on the period before`,
      detail: `${naira(now.sales)} against ${naira(before.sales)} over the same number of days.`,
    })
  }
  for (const shop of shops) {
    if (shop.marginPoints !== null && shop.marginPoints <= -3 && shop.sales > 0) {
      attention.push({
        tone: "warning",
        title: `${shop.shop}'s margin fell ${Math.abs(shop.marginPoints)} points to ${shop.margin}%`,
        detail: "Look at the discounts and price changes on its sales below.",
        href: "/profits",
      })
    }
    if (shop.net < 0 && shop.bills > 0) {
      attention.push({
        tone: "danger",
        title: `${shop.shop}'s bills are more than its profit`,
        detail: `${naira(shop.bills)} in approved bills against ${naira(shop.profit)} kept on sales.`,
        href: "/expenses",
      })
    }
  }
  for (const row of pace) {
    if (row.onTrack === false && monthDaysGone < daysInMonth) {
      attention.push({
        tone: "warning",
        title: `${row.shop} is on course to miss its target by ${naira(row.targetSales - row.forecastSales)}`,
        detail: `It needs ${naira(row.neededPerDay)} a day for the rest of the month; it is doing ${naira(monthDaysGone ? row.salesSoFar / monthDaysGone : 0)}.`,
      })
    }
  }
  if (over90Value > 0) {
    attention.push({
      tone: "warning",
      title: `${naira(over90Value)} of stock has sat for more than 90 days`,
      detail: `${ageing[3].phones} phone${ageing[3].phones === 1 ? "" : "s"} and ${ageing[3].other} other piece${ageing[3].other === 1 ? "" : "s"}. Phones lose value every month they wait.`,
      href: "#ageing",
    })
  }
  if (debt.over60 > 0) {
    attention.push({
      tone: debtBands[3].amount > 0 ? "danger" : "warning",
      title: `${naira(debt.over60)} has been owed for more than 60 days`,
      detail: `${new Set([...debtBands[2].customers, ...debtBands[3].customers]).size} customer(s). The longer it waits, the less of it comes in.`,
      href: "/customers",
    })
  }
  if (now.belowCostLines > 0) {
    attention.push({
      tone: "danger",
      title: `${now.belowCostLines} sale line${now.belowCostLines === 1 ? "" : "s"} went under cost`,
      detail: `${naira(now.belowCostLoss)} lost on them. See who sold them in the staff table.`,
      href: "#staff",
    })
  }
  if (countLossUnits > 0) {
    attention.push({
      tone: "danger",
      title: `Stock counts found ${countLossUnits} piece${countLossUnits === 1 ? "" : "s"} missing`,
      detail: `${naira(countLossValue)} at cost, written off on stock counts in this period.`,
      href: "/reconciliation",
    })
  }
  if (leakage.discountShare >= 5) {
    attention.push({
      tone: "warning",
      title: `${leakage.discountShare}% came off the standard prices`,
      detail: `${naira(now.discount)} given away in discounts in this period.`,
      href: "#staff",
    })
  }
  const toneOrder = { danger: 0, warning: 1, info: 2, good: 3 } as const
  attention.sort((a, b) => toneOrder[a.tone] - toneOrder[b.tone])

  return {
    period: { from: window.from, to: window.to, days: periodDays },
    previous: { from: previous.from, to: previous.to },
    month: { from: monthFrom, to: window.to, daysGone: monthDaysGone, days: daysInMonth, lastFrom: lastMonthFrom, lastTo: lastMonthTo },
    allShops: !branchId,
    canSetTargets: isShopOwner(user.role),
    headline,
    compare,
    attention,
    shops,
    pace,
    paceTotals,
    staff,
    byBrand,
    byCategory,
    pareto: { itemsFor80, itemsWithProfit: positiveProfit.length, itemsSold: byItem.length },
    losers,
    tender,
    heat,
    customers,
    debt,
    stock: {
      value: stockValue,
      agedValue,
      over90Value,
      ageing,
      oldPhones: oldPhones.slice(0, 15),
      slowItems: slowItems.slice(0, 12),
      daysOfStock: now.cost > 0 ? Math.round(stockValue / (now.cost / periodDays)) : null,
    },
    expenseByCategory,
    leakage,
  }
}

export type BusinessInsights = NonNullable<Awaited<ReturnType<typeof getBusinessInsights>>>

/**
 * Monthly targets per shop: sales, and optionally what the shop should keep.
 * The CEO and the main admin set them; they stand until changed.
 */
export async function saveShopTargets(formData: FormData) {
  const user = await requireUser()
  if (!isShopOwner(user.role)) return { error: "Only the CEO or the main admin can set targets." }

  const branches = await prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true } })
  const before = await readTargets()
  const next: Record<string, ShopTarget> = { ...before }
  for (const branch of branches) {
    const rawSales = String(formData.get(`sales:${branch.id}`) ?? "").replace(/[,₦\s]/g, "")
    const rawProfit = String(formData.get(`profit:${branch.id}`) ?? "").replace(/[,₦\s]/g, "")
    if (rawSales === "" && rawProfit === "") continue
    const sales = rawSales === "" ? 0 : Number(rawSales)
    const profit = rawProfit === "" ? 0 : Number(rawProfit)
    if (!Number.isFinite(sales) || sales < 0 || !Number.isFinite(profit) || profit < 0) {
      return { error: `${branch.name}: a target must be a number of naira, 0 or more.` }
    }
    if (sales > 0 && profit > sales) {
      return { error: `${branch.name}: the profit target cannot be more than the sales target.` }
    }
    next[branch.id] = { sales: Math.round(sales), profit: Math.round(profit) }
  }

  await prisma.setting.upsert({
    where: { key: TARGETS_KEY },
    update: { value: JSON.stringify(next) },
    create: {
      key: TARGETS_KEY,
      value: JSON.stringify(next),
      description: "Monthly sales and profit targets per shop, set by the CEO on Business insights.",
    },
  })
  await writeAudit({
    userId: user.id,
    action: "UPDATE",
    entityType: "Setting",
    entityId: TARGETS_KEY,
    oldValue: JSON.stringify(before),
    newValue: JSON.stringify(next),
    branchId: user.branchId,
  })
  revalidatePath("/owner/insights")
  return { success: true }
}
