import type { PaperCompany } from "@/lib/letterhead"

export type ReportsPack = {
  company: PaperCompany
  scope: string
  preparedAt: string
  preparedBy: string
  statementRef: string
  periodLabel: string
  range: "day" | "week" | "month" | "custom"
  /**
   * What the stock figure is worth at. Cost for the CEO; at sell price for
   * everyone else, who may not see what items cost us.
   */
  stockBasis: "cost" | "sell"
  from: string
  to: string
  compare: {
    from: string
    to: string
    revenue: number
    collected: number
    expenses: number
  }
  /** Work on the Swap Deal and Returns screens not finished yet, and credit from this period's sales. */
  waiting: { swaps: number; swapBalance: number; returns: number; returnValue: number; periodDue: number }
  /**
   * Money in this period split: on this period's sales, and late payments on
   * earlier invoices (debts collected). `paidAfter` is money paid after the
   * period ended on its own invoices: in a later period's money in, not this one.
   */
  receipts: { onPeriodSales: number; debtsCollected: number; paidAfter?: { amount: number; count: number } }
  totals: {
    /** Gross: every invoice in the period, as written. */
    revenue: number
    /**
     * Value taken back on refunds and credit notes on this period's invoices,
     * whenever they were taken back, plus those on no invoice taken back in
     * the period. A return on an older invoice lowers that invoice's period.
     */
    salesReturns: number
    collected: number
    expenses: number
    stock: number
    invoices: number
    /** Everything customers owe now, whatever the period. */
    owing: number
    /** Of it: on invoices from before the period, and owed on no invoice. */
    owingBefore?: number
    /** Of it: still unpaid on invoices made in the period. */
    owingCurrent?: number
    /** Of it: on invoices made after the period ended. */
    owingLater?: number
    /** Trade-in value of swaps finished in the period. */
    swaps: number
    /** Money customers paid on top on those swaps. */
    swapBalance: number
    returns: number
  }
  /**
   * One row per shop. `cost` is what the items on those invoices cost us,
   * from the cost copied onto each line at checkout; 0 for anyone who may not
   * see cost (stockBasis "sell").
   */
  byShop: Array<{
    id: string
    code: string
    name: string
    /** Invoices in the period. */
    tickets: number
    /** Items on those invoices (pieces, phones count one each). */
    items: number
    /** Total sales: the invoices as written. */
    revenue: number
    /** Cost of everything on those invoices (0 for a role that may not see cost). */
    cost: number
    collected: number
    /** Refunds and credit notes on the period's invoices: what was taken back. */
    returns: number
    returnedItems: number
    /** What the returned items cost us when sold. */
    returnCost: number
  }>
  /** `before` + `current` + `later` = `amount`. See owingBefore, owingCurrent, owingLater. */
  debtors: Array<{ id: string; name: string; shop: string; amount: number; before?: number; current?: number; later?: number }>
  creditors: Array<{ id: string; invoice: string; supplier: string; shop: string; owed: number }>
  supplierCredits: Array<{ id: string; invoice: string; supplier: string; shop: string; owed: number }>
  lowStock: Array<{ id: string; product: string; shop: string; quantity: number; min: number }>
  /**
   * Sections this person's report leaves out (see reportReach): left off the
   * paper too, rather than printed as empty. Missing means every section.
   */
  shows?: { stock: boolean; expenses: boolean; customers: boolean; suppliers: boolean; purchases: boolean; swaps: boolean }
  /** Returns outward in the period, grouped by supplier. */
  supplierReturns?: Array<{
    supplier: string
    units: number
    value: number
    lines: Array<{ reference: string; item: string; imei: string; shop: string; value: number }>
  }>
}

export function reportsKpis(data: ReportsPack) {
  const shows = reportShows(data)
  return [
    { label: "Total sales", value: data.totals.revenue, money: true, on: true },
    { label: "Sales returns", value: data.totals.salesReturns, money: true, on: true },
    { label: "Net sales", value: data.totals.revenue - data.totals.salesReturns, money: true, on: true },
    { label: "Total payments received", value: data.totals.collected, money: true, on: true },
    { label: "Approved expenses", value: data.totals.expenses, money: true, on: shows.expenses },
    { label: data.stockBasis === "cost" ? "Stock at cost" : "Stock at sell price", value: data.totals.stock, money: true, on: shows.stock },
    { label: "Customers still owe, in total", value: data.totals.owing, money: true, on: shows.customers },
    { label: "Swap Deal value", value: data.totals.swaps, money: true, on: shows.swaps },
  ]
    .filter((row) => row.on)
    .map((row) => ({ label: row.label, value: row.value, money: row.money }))
}

/**
 * The summary lines the client asked for on paper: payments received split
 * into money for the period's invoices and late payments on earlier ones, and
 * what customers owe split into before the period, from it and after it.
 * Lines whose split is not in the pack (an older saved pack) are left out.
 */
export function reportSplits(data: ReportsPack) {
  const received = [
    { label: "Payments for this period's invoices", value: data.receipts.onPeriodSales },
    { label: "Late payments on earlier invoices", value: data.receipts.debtsCollected },
  ]
  const owing =
    data.totals.owingCurrent === undefined
      ? []
      : [
          { label: "Owed from before this period", value: data.totals.owingBefore ?? 0 },
          { label: "Owed from this period", value: data.totals.owingCurrent ?? 0 },
          ...((data.totals.owingLater ?? 0) > 0 ? [{ label: "Owed from after this period", value: data.totals.owingLater ?? 0 }] : []),
        ]
  return { received, owing }
}

/** The sections on this report's paper. See ReportsPack.shows. */
export function reportShows(data: ReportsPack) {
  return data.shows ?? { stock: true, expenses: true, customers: true, suppliers: true, purchases: true, swaps: true }
}

/**
 * Sales by shop, from the invoices to what really happened: the client asked
 * that what customers returned comes off, and that the cost is the cost of
 * those actual sales. Total sales less refunds and credit notes on those
 * invoices is the actual sales; the cost of what was sold less the cost of
 * what came back is the cost of the actual sales. One shop's line, or several
 * added up (the All shops line).
 */
export function shopActuals(rows: ReportsPack["byShop"]) {
  const sum = (pick: (row: ReportsPack["byShop"][number]) => number) => rows.reduce((total, row) => total + pick(row), 0)
  const revenue = sum((row) => row.revenue)
  const returns = sum((row) => row.returns ?? 0)
  const cost = sum((row) => row.cost)
  const returnCost = sum((row) => row.returnCost ?? 0)
  const actualSales = revenue - returns
  const actualCost = cost - returnCost
  return {
    invoices: sum((row) => row.tickets),
    items: sum((row) => row.items ?? 0),
    revenue,
    returns,
    returnedItems: sum((row) => row.returnedItems ?? 0),
    actualSales,
    cost,
    returnCost,
    actualCost,
    profit: actualSales - actualCost,
    collected: sum((row) => row.collected),
  }
}
