"use server"

import { prisma } from "@/lib/prisma"
import { requireUser } from "@/lib/session"
import { can } from "@/lib/permissions"
import { viewBranchFilter } from "@/lib/branch-scope"
import { dueAfterReturns, piecesStillSold, returnedSaleLineIds, returnedValueBySale } from "@/lib/returned-value"
import { lineValueAfterOrderDiscount } from "@/lib/sale-money"
import { isWatDayKey, reportPeriodWindow, watDayKey, type ReportRange } from "@/lib/lagos-day"
import { money } from "@/lib/utils"

/**
 * The summary sales report the shops' accountant writes by hand at month end,
 * one column per shop:
 *
 *   SALES (REVENUE)  less SALES RETURN  =  TOTAL SALES VALUE
 *   PAYMENT MODE     cash and each bank, what came in on these invoices
 *   CREDIT SALES VALUE  still owed on these invoices today
 *   REVENUE and COST OF SALES by category
 *   GROSS PROFIT (VALUE) and (MARGIN)
 *
 * Built from the same lines and rules as Profit & loss (what came back for a
 * refund or credit note is no longer a sale; a whole-order discount is shared
 * across the lines; each line's cost is the one kept on the day it sold), so
 * the gross profit here and there agree for the same shop and period.
 */

export type SummaryColumn = {
  key: string
  name: string
  invoices: number
  revenue: number
  returned: number
  totalSales: number
  payments: Array<{ label: string; amount: number }>
  received: number
  refunds: number
  stillOwed: number
  settledOther: number
  byCategory: Array<{ label: string; revenue: number; cost: number }>
  otherDifference: number
  categoryRevenue: number
  cost: number
  gross: number
  margin: number
}

function blankColumn(key: string, name: string): SummaryColumn {
  return {
    key,
    name,
    invoices: 0,
    revenue: 0,
    returned: 0,
    totalSales: 0,
    payments: [],
    received: 0,
    refunds: 0,
    stillOwed: 0,
    settledOther: 0,
    byCategory: [],
    otherDifference: 0,
    categoryRevenue: 0,
    cost: 0,
    gross: 0,
    margin: 0,
  }
}

export async function getSalesSummary(range: ReportRange = "month", businessDate?: string, fromDate?: string) {
  const user = await requireUser()
  if (!(await can(user.role, "view.accounts"))) return null
  const today = watDayKey()
  const day = businessDate && isWatDayKey(businessDate) && businessDate <= today ? businessDate : today
  const window = reportPeriodWindow(day, range, fromDate)
  const branchId = (await viewBranchFilter(user)) ?? null

  const [sales, returnedLines, shops] = await Promise.all([
    prisma.sale.findMany({
      where: { status: "COMPLETED", saleDate: { gte: window.start, lt: window.end }, ...(branchId ? { branchId } : {}) },
      select: {
        id: true,
        branchId: true,
        totalAmount: true,
        paidAmount: true,
        subtotal: true,
        discount: true,
        creditNoteUsed: true,
        items: {
          select: {
            id: true,
            imeiId: true,
            quantity: true,
            totalPrice: true,
            costPrice: true,
            product: { select: { costPrice: true, category: { select: { name: true } } } },
          },
        },
        payments: { select: { amount: true, method: true, bankAccount: { select: { bankName: true } } } },
      },
    }),
    returnedSaleLineIds(prisma),
    prisma.branch.findMany({ where: { isActive: true, ...(branchId ? { id: branchId } : {}) }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ])

  const saleIds = sales.map((sale) => sale.id)
  // Refunds are what really left a till or a bank on these invoices' returns.
  // A return saved as a Refund on a sale never paid moved no money; its value
  // only cleared the debt, which "still owed" already reflects.
  const [returnedBySale, refundReturns] = await Promise.all([
    returnedValueBySale(prisma, saleIds),
    saleIds.length
      ? prisma.stockReturn.findMany({
          where: { saleId: { in: saleIds }, status: "COMPLETED", outcome: "REFUND" },
          select: { saleId: true, returnNumber: true },
        })
      : Promise.resolve([]),
  ])
  const moneyOut = refundReturns.length
    ? await prisma.financeEntry.findMany({
        where: { type: "EXPENSE", account: { in: ["CASH", "BANK"] }, reference: { in: refundReturns.map((row) => row.returnNumber) } },
        select: { reference: true, amount: true },
      })
    : []
  const saleOfReturn = new Map(refundReturns.map((row) => [row.returnNumber, row.saleId]))
  const refundsBySale = new Map<string, number>()
  for (const row of moneyOut) {
    const saleId = row.reference ? saleOfReturn.get(row.reference) : null
    if (!saleId) continue
    refundsBySale.set(saleId, (refundsBySale.get(saleId) ?? 0) + money(row.amount))
  }

  // Working sums per shop, with categories and payment modes as maps.
  type Work = { col: SummaryColumn; cats: Map<string, { revenue: number; cost: number }>; pays: Map<string, number> }
  const work = new Map<string, Work>()
  for (const shop of shops) work.set(shop.id, { col: blankColumn(shop.id, shop.name), cats: new Map(), pays: new Map() })

  for (const sale of sales) {
    const bucket = work.get(sale.branchId)
    if (!bucket) continue
    const col = bucket.col
    col.invoices += 1
    col.revenue += money(sale.totalAmount)
    for (const item of sale.items) {
      const kept = piecesStillSold(returnedLines, sale.id, item)
      const fetched = lineValueAfterOrderDiscount(item.totalPrice, sale)
      if (item.quantity > 0) col.returned += (fetched * Math.max(0, item.quantity - kept)) / item.quantity
      if (kept <= 0) continue
      const sell = (fetched * kept) / item.quantity
      const cost = (money(item.costPrice) || money(item.product.costPrice)) * kept
      const label = item.product.category.name
      const cat = bucket.cats.get(label) ?? { revenue: 0, cost: 0 }
      cat.revenue += sell
      cat.cost += cost
      bucket.cats.set(label, cat)
    }
    let creditNotePaid = 0
    for (const payment of sale.payments) {
      const amount = money(payment.amount)
      if (amount <= 0 || payment.method === "CREDIT") continue
      const label =
        payment.method === "CASH"
          ? "Cash"
          : payment.method === "CREDIT_NOTE"
            ? "Customer credit note"
            : payment.bankAccount?.bankName?.trim() || "Transfer / POS (bank not named)"
      if (payment.method === "CREDIT_NOTE") creditNotePaid += amount
      bucket.pays.set(label, (bucket.pays.get(label) ?? 0) + amount)
    }
    // A credit note used at the till without its own payment line.
    const noteUsed = money(sale.creditNoteUsed)
    if (noteUsed > creditNotePaid + 0.5) {
      bucket.pays.set("Customer credit note", (bucket.pays.get("Customer credit note") ?? 0) + noteUsed - creditNotePaid)
    }
    col.refunds += refundsBySale.get(sale.id) ?? 0
    col.stillOwed += dueAfterReturns(sale, returnedBySale.get(sale.id) ?? 0)
  }

  const columns = [...work.values()]
    .map(({ col, cats, pays }) => {
      col.totalSales = col.revenue - col.returned
      col.payments = [...pays.entries()].map(([label, amount]) => ({ label, amount })).sort((a, b) => b.amount - a.amount)
      col.received = col.payments.reduce((sum, row) => sum + row.amount, 0)
      col.byCategory = [...cats.entries()].map(([label, row]) => ({ label, ...row })).sort((a, b) => b.revenue - a.revenue)
      col.categoryRevenue = col.byCategory.reduce((sum, row) => sum + row.revenue, 0)
      col.cost = col.byCategory.reduce((sum, row) => sum + row.cost, 0)
      // Tax, and invoices whose lines and total disagree: shown, never hidden.
      const other = col.totalSales - col.categoryRevenue
      col.otherDifference = Math.abs(other) >= 1 ? other : 0
      col.gross = col.categoryRevenue - col.cost
      col.margin = col.categoryRevenue > 0 ? (col.gross / col.categoryRevenue) * 100 : 0
      // What settled the rest: store credit given on returns, and rounding.
      const other2 = col.totalSales - (col.received - col.refunds) - col.stillOwed
      col.settledOther = Math.abs(other2) >= 1 ? other2 : 0
      return col
    })
    .filter((col) => col.invoices > 0 || shops.length === 1)

  let total: SummaryColumn | null = null
  if (columns.length > 1) {
    const sum = blankColumn("all", "All shops")
    const pays = new Map<string, number>()
    const cats = new Map<string, { revenue: number; cost: number }>()
    for (const col of columns) {
      for (const key of ["invoices", "revenue", "returned", "totalSales", "received", "refunds", "stillOwed", "settledOther", "otherDifference", "categoryRevenue", "cost", "gross"] as const) {
        sum[key] += col[key]
      }
      for (const row of col.payments) pays.set(row.label, (pays.get(row.label) ?? 0) + row.amount)
      for (const row of col.byCategory) {
        const cat = cats.get(row.label) ?? { revenue: 0, cost: 0 }
        cat.revenue += row.revenue
        cat.cost += row.cost
        cats.set(row.label, cat)
      }
    }
    sum.payments = [...pays.entries()].map(([label, amount]) => ({ label, amount })).sort((a, b) => b.amount - a.amount)
    sum.byCategory = [...cats.entries()].map(([label, row]) => ({ label, ...row })).sort((a, b) => b.revenue - a.revenue)
    sum.margin = sum.categoryRevenue > 0 ? (sum.gross / sum.categoryRevenue) * 100 : 0
    total = sum
  }

  return { from: window.from, to: window.to, allShops: !branchId, columns, total }
}

export type SalesSummary = NonNullable<Awaited<ReturnType<typeof getSalesSummary>>>
