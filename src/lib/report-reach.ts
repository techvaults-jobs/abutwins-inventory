import type { UserRole } from "@prisma/client"
import { can } from "@/lib/permissions"
import { FLOOR_ROLES } from "@/lib/roles"

/**
 * How far Reports reaches for one person. The client asked for Reports to be
 * open to everyone, "decentralised to the limit of the account holder":
 *
 * - the shop: their own shop, unless they may see every shop (scopedBranchId,
 *   as everywhere else);
 * - the work: the till and the workshop (cashier, sales executive, engineer)
 *   see their own sales, returns, swaps, expenses and the money they took,
 *   not the shop's running totals (see FLOOR_ROLES);
 * - the sections: each one follows the page it comes from. Nobody reads
 *   supplier debts on Reports who cannot open Suppliers, or stock value who
 *   cannot open Shop stock. Those figures are left out on the server, not
 *   only hidden on the screen.
 *
 * Cost, profit and supplier bill values follow canSeeCost and
 * canSeeBillValues on top of this.
 */
export type ReportReach = {
  /** Only this person's own work. */
  mine: boolean
  /** Shop stock value, running low, opening stock. */
  stock: boolean
  expenses: boolean
  /** Customers who still owe us. */
  customers: boolean
  /** What we owe suppliers, and what they owe us. */
  suppliers: boolean
  /** Supplier bills: Bought by category, bought after opening, returns to suppliers. */
  purchases: boolean
  swaps: boolean
  /** Money in & out and Check the books, linked from Reports. */
  finance: boolean
  books: boolean
}

/** Nothing beyond what the person did themselves: for someone Reports is closed to. */
export const NO_REACH: ReportReach = {
  mine: true,
  stock: false,
  expenses: false,
  customers: false,
  suppliers: false,
  purchases: false,
  swaps: false,
  finance: false,
  books: false,
}

/** The till and the workshop: their own work on Reports. */
export const OWN_WORK_ROLES: readonly UserRole[] = [...FLOOR_ROLES, "ENGINEER"]

export async function reportReach(role: UserRole): Promise<ReportReach> {
  const [inventory, expenses, customers, suppliers, purchases, swaps, finance, audit] = await Promise.all([
    can(role, "view.inventory"),
    can(role, "view.expenses"),
    can(role, "view.customers"),
    can(role, "view.suppliers"),
    can(role, "view.purchases"),
    can(role, "view.swaps"),
    can(role, "view.finance"),
    can(role, "view.audit"),
  ])
  const mine = OWN_WORK_ROLES.includes(role)
  return {
    mine,
    // Stock value and supplier money are the shop's totals, never one person's work.
    stock: inventory && !mine,
    expenses,
    customers,
    suppliers: (suppliers || purchases) && !mine,
    purchases: purchases && !mine,
    swaps,
    finance,
    books: audit,
  }
}
