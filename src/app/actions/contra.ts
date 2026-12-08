"use server"

import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { requireUser } from "@/lib/session"
import { canReachBranch, OTHER_SHOP } from "@/lib/branch-scope"
import { canManageFinance, canSeeAllBranches, isShopOwner } from "@/lib/rbac"
import { ConflictError, shiftCustomerBalance } from "@/lib/concurrency"
import { shopError } from "@/lib/shop-speak"
import { healOpeningStockBills } from "@/lib/opening-stock-money"
import { isOpeningStockPurchase, payablePurchaseWhere, purchaseBalance } from "@/lib/purchase-money"
import { CONTRA_NOTE, CONTRA_PREFIX, contraOutcome, sameParty, spreadOverBills } from "@/lib/contra"
import { formatCurrency, generateDocNumber, money } from "@/lib/utils"

export type ContraSupplier = {
  id: string
  name: string
  phone: string
  /** Why it is suggested first: the same phone or the same name as the customer. */
  match: "phone" | "name" | null
  owed: number
  shops: Array<{ branchId: string; name: string; owed: number }>
}

export type ContraRow = {
  id: string
  reference: string
  at: string
  supplierId: string
  supplierName: string
  customerId: string
  customerName: string
  shop: string
  amount: number
  bills: string[]
  by: string
  note: string | null
  undoneAt: string | null
  undoReason: string | null
}

/** The bills we still owe on, per supplier and shop, for the shops this person may see. */
async function owedBills(user: { role: Parameters<typeof canSeeAllBranches>[0]; branchId: string | null }, supplierId?: string) {
  const allShops = await canSeeAllBranches(user.role)
  const rows = await prisma.purchase.findMany({
    where: {
      ...payablePurchaseWhere,
      ...(supplierId ? { supplierId } : {}),
      ...(allShops ? {} : { branchId: user.branchId ?? "__none__" }),
    },
    select: {
      id: true,
      invoiceNumber: true,
      notes: true,
      createdAt: true,
      branchId: true,
      supplierId: true,
      totalAmount: true,
      paidAmount: true,
      returnedAmount: true,
      shippingFee: true,
      openingStock: { select: { id: true } },
      supplier: { select: { name: true, phone: true } },
      branch: { select: { name: true } },
    },
    orderBy: { createdAt: "asc" },
  })
  return rows
    .filter((row) => !isOpeningStockPurchase(row))
    .map((row) => ({ row, owed: purchaseBalance(row).owed }))
    .filter((bill) => bill.owed > 0.005)
}

function toRow(offset: {
  id: string
  reference: string
  createdAt: Date
  supplierId: string
  customerId: string
  amount: unknown
  note: string | null
  undoneAt: Date | null
  undoReason: string | null
  supplier: { name: string }
  customer: { name: string }
  branch: { name: string }
  user: { name: string | null; email: string }
  bills: Array<{ purchase: { invoiceNumber: string } }>
}): ContraRow {
  return {
    id: offset.id,
    reference: offset.reference,
    at: offset.createdAt.toISOString(),
    supplierId: offset.supplierId,
    supplierName: offset.supplier.name,
    customerId: offset.customerId,
    customerName: offset.customer.name,
    shop: offset.branch.name,
    amount: money(offset.amount),
    bills: offset.bills.map((bill) => bill.purchase.invoiceNumber),
    by: offset.user.name || offset.user.email,
    note: offset.note,
    undoneAt: offset.undoneAt?.toISOString() ?? null,
    undoReason: offset.undoReason,
  }
}

/**
 * Who may make a contra. It clears a customer's debt with no money in hand,
 * so it is narrower than paying a supplier (which a till may do for shop
 * bills): the CEO, the main admin, accounts and a branch manager, each still
 * needing the finance permission.
 */
const CONTRA_ROLES = ["SUPER_ADMIN", "CEO", "ACCOUNTANT", "BRANCH_MANAGER"]
async function mayOffset(role: Parameters<typeof canManageFinance>[0]) {
  return CONTRA_ROLES.includes(role) && (await canManageFinance(role))
}

const offsetInclude = {
  supplier: { select: { name: true } },
  customer: { select: { name: true } },
  branch: { select: { name: true } },
  user: { select: { name: true, email: true } },
  bills: { select: { purchase: { select: { invoiceNumber: true } } } },
} as const

/**
 * For the customer's page: the suppliers we owe (the same person first), what
 * we owe each at every shop, and this customer's contras so far.
 */
export async function getContraSetup(customerId: string) {
  const user = await requireUser()
  const allowed = await mayOffset(user.role)
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, name: true, phone: true, branchId: true, currentBalance: true },
  })
  if (!customer || !(await canReachBranch(user, customer.branchId))) {
    return { allowed: false, canUndo: false, suppliers: [] as ContraSupplier[], history: [] as ContraRow[] }
  }
  const history = (
    await prisma.accountOffset.findMany({ where: { customerId }, include: offsetInclude, orderBy: { createdAt: "desc" }, take: 50 })
  ).map(toRow)
  if (!allowed) return { allowed, canUndo: false, suppliers: [] as ContraSupplier[], history }

  const bills = await owedBills(user)
  const bySupplier = new Map<string, ContraSupplier>()
  for (const { row, owed } of bills) {
    const entry =
      bySupplier.get(row.supplierId) ??
      ({
        id: row.supplierId,
        name: row.supplier.name,
        phone: row.supplier.phone,
        match: sameParty(customer, row.supplier),
        owed: 0,
        shops: [],
      } satisfies ContraSupplier)
    entry.owed = money(entry.owed + owed)
    const shop = entry.shops.find((item) => item.branchId === row.branchId)
    if (shop) shop.owed = money(shop.owed + owed)
    else entry.shops.push({ branchId: row.branchId, name: row.branch.name, owed: money(owed) })
    bySupplier.set(row.supplierId, entry)
  }
  const rank = (row: ContraSupplier) => (row.match === "phone" ? 0 : row.match === "name" ? 1 : 2)
  const suppliers = [...bySupplier.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
  return { allowed, canUndo: isShopOwner(user.role), suppliers, history }
}

/** For the supplier's page: every contra that paid their bills. */
export async function getSupplierContras(supplierId: string) {
  const user = await requireUser()
  if (!(await mayOffset(user.role)) && !isShopOwner(user.role)) return [] as ContraRow[]
  const allShops = await canSeeAllBranches(user.role)
  const rows = await prisma.accountOffset.findMany({
    where: { supplierId, ...(allShops ? {} : { branchId: user.branchId ?? "__none__" }) },
    include: offsetInclude,
    orderBy: { createdAt: "desc" },
    take: 50,
  })
  return rows.map(toRow)
}

/**
 * Contra: pay what a customer owes with what we owe them as a supplier.
 *
 * The supplier's unpaid bills at the chosen shop are marked paid, oldest
 * first, like Pay supplier on the account, but no money line is written: no
 * cash left the till and no transfer left the bank. The customer's balance
 * comes down by the same amount on one statement line, which clears their
 * open invoices oldest first (see invoiceDues); anything past what they owe
 * stays on their account as credit to spend at the till.
 */
export async function offsetCustomerWithSupplier(formData: FormData) {
  const user = await requireUser()
  if (!(await mayOffset(user.role))) {
    return { error: "A contra clears a debt with no money in hand, so it is for the CEO, the main admin, accounts or a branch manager." }
  }
  const customerId = String(formData.get("customerId") || "")
  const supplierId = String(formData.get("supplierId") || "")
  const branchId = String(formData.get("branchId") || "")
  const amount = Math.round(Number(formData.get("amount") || 0) * 100) / 100
  const note = String(formData.get("note") || "").trim().slice(0, 300) || null
  if (!customerId) return { error: "Customer missing. Open their page again." }
  if (!supplierId) return { error: "Pick the supplier account we owe this person on." }
  if (!branchId) return { error: "Pick the shop whose supplier bills this contra pays." }
  if (!Number.isFinite(amount) || amount <= 0) return { error: "Type the amount to offset, more than 0." }

  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, name: true, branchId: true, currentBalance: true },
  })
  if (!customer) return { error: "We could not find that customer." }
  if (!(await canReachBranch(user, customer.branchId))) return { error: OTHER_SHOP }
  if (!(await canReachBranch(user, branchId))) return { error: OTHER_SHOP }

  await healOpeningStockBills()
  const supplier = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true, name: true } })
  if (!supplier) return { error: "We could not find that supplier." }
  const bills = (await owedBills(user, supplierId)).filter((bill) => bill.row.branchId === branchId)
  const totalOwed = money(bills.reduce((sum, bill) => sum + bill.owed, 0))
  if (totalOwed <= 0.005) return { error: `We owe ${supplier.name} nothing at this shop, so there is nothing to offset.` }
  if (amount > totalOwed + 0.005) {
    return { error: `We owe ${supplier.name} ${formatCurrency(totalOwed)} at this shop. Offset that or less.` }
  }

  const { slices } = spreadOverBills(amount, bills)
  const reference = generateDocNumber(CONTRA_PREFIX.slice(0, -1))
  const outcome = contraOutcome(money(customer.currentBalance), amount)
  const billNumbers = slices.map((slice) => slice.bill.row.invoiceNumber)

  try {
    await prisma.$transaction(async (tx) => {
      for (const slice of slices) {
        const paid = await tx.purchase.update({
          where: { id: slice.bill.row.id },
          data: { paidAmount: { increment: slice.amount.toFixed(2) } },
          select: { paidAmount: true, totalAmount: true, returnedAmount: true, shippingFee: true, invoiceNumber: true },
        })
        if (money(paid.paidAmount) > purchaseBalance(paid).remaining + 0.005) {
          throw new ConflictError(`${paid.invoiceNumber} was paid by someone else while you were typing. Open the customer again to see what we still owe.`)
        }
      }
      await tx.accountOffset.create({
        data: {
          reference,
          customerId,
          supplierId,
          branchId,
          amount: amount.toFixed(2),
          note,
          userId: user.id,
          bills: { create: slices.map((slice) => ({ purchaseId: slice.bill.row.id, amount: slice.amount.toFixed(2) })) },
        },
      })
      const after = await shiftCustomerBalance(tx, customerId, -amount)
      await tx.ledgerEntry.create({
        data: {
          customerId,
          type: "PAYMENT",
          amount: (-amount).toFixed(2),
          balance: money(after.currentBalance).toFixed(2),
          reference,
          description: `${CONTRA_NOTE} ${supplier.name}, on ${billNumbers.join(", ")}. No money changed hands${note ? ` · ${note}` : ""}`,
        },
      })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "AccountOffset",
          entityId: reference,
          newValue: JSON.stringify({
            customer: customer.name,
            supplier: supplier.name,
            amount,
            bills: slices.map((slice) => ({ bill: slice.bill.row.invoiceNumber, amount: slice.amount })),
            customerDebtCleared: outcome.clears,
            leftAsCredit: outcome.credit,
            note: `${reference}: ${formatCurrency(amount)} we owed ${supplier.name} paid ${customer.name}'s account. No money moved.`,
          }),
          branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not record this contra. Nothing was changed.") }
  }

  refresh(customerId, supplierId, slices.map((slice) => slice.bill.row.id))
  return {
    success: true,
    message:
      `${formatCurrency(amount)} offset (${reference}): ${supplier.name}'s ${billNumbers.length === 1 ? "bill" : `${billNumbers.length} bills`} paid, ` +
      (outcome.credit > 0
        ? `${customer.name}'s debt of ${formatCurrency(outcome.clears)} cleared and ${formatCurrency(outcome.credit)} left as credit for the till.`
        : `${formatCurrency(outcome.clears)} off what ${customer.name} owes.`),
  }
}

/**
 * Undo a contra made by mistake (the CEO's and the main admin's): the
 * supplier's bills owe again and the customer's balance goes back up.
 */
export async function undoAccountOffset(formData: FormData) {
  const user = await requireUser()
  if (!isShopOwner(user.role)) return { error: "Only the CEO or the main admin can undo a contra." }
  const id = String(formData.get("id") || "")
  const why = String(formData.get("reason") || "").trim().slice(0, 300)
  if (why.length < 4) return { error: "Say why the contra is being undone, for Who did what." }

  const offset = await prisma.accountOffset.findUnique({
    where: { id },
    include: { bills: { include: { purchase: { select: { invoiceNumber: true } } } }, customer: { select: { name: true } }, supplier: { select: { name: true } } },
  })
  if (!offset) return { error: "We could not find that contra." }
  if (offset.undoneAt) return { error: `${offset.reference} was already undone.` }
  if (!(await canReachBranch(user, offset.branchId))) return { error: OTHER_SHOP }
  const amount = money(offset.amount)

  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.accountOffset.updateMany({
        where: { id, undoneAt: null },
        data: { undoneAt: new Date(), undoReason: why },
      })
      if (claimed.count !== 1) throw new ConflictError(`${offset.reference} was undone by someone else. Refresh to see it.`)
      for (const line of offset.bills) {
        const after = await tx.purchase.update({
          where: { id: line.purchaseId },
          data: { paidAmount: { decrement: money(line.amount).toFixed(2) } },
          select: { paidAmount: true },
        })
        if (money(after.paidAmount) < -0.005) {
          throw new ConflictError(`A payment on ${line.purchase.invoiceNumber} was already taken back, so this contra cannot be undone from it.`)
        }
      }
      const after = await shiftCustomerBalance(tx, offset.customerId, amount)
      await tx.ledgerEntry.create({
        data: {
          customerId: offset.customerId,
          type: "ADJUSTMENT",
          amount: amount.toFixed(2),
          balance: money(after.currentBalance).toFixed(2),
          reference: offset.reference,
          description: `Contra undone: ${offset.supplier.name}'s bills owe again · ${why}`,
        },
      })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "AccountOffset",
          entityId: offset.reference,
          oldValue: JSON.stringify({ amount, bills: offset.bills.map((line) => line.purchase.invoiceNumber) }),
          newValue: JSON.stringify({ undone: true, why, note: `${offset.reference} undone: ${offset.supplier.name}'s bills owe again and ${offset.customer.name}'s balance went back up.` }),
          branchId: offset.branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not undo this contra. Nothing was changed.") }
  }
  refresh(offset.customerId, offset.supplierId, offset.bills.map((line) => line.purchaseId))
  return { success: true, message: `${offset.reference} undone. ${offset.supplier.name}'s bills owe ${formatCurrency(amount)} again, and so does ${offset.customer.name}.` }
}

function refresh(customerId: string, supplierId: string, purchaseIds: string[]) {
  for (const path of ["/customers", `/customers/${customerId}`, "/suppliers", `/suppliers/${supplierId}`, "/purchases", "/finance", "/dashboard", "/reports", "/sales"]) {
    revalidatePath(path)
  }
  for (const id of new Set(purchaseIds)) revalidatePath(`/purchases/${id}`)
}
