"use server"

import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { requireUser } from "@/lib/session"
import { can } from "@/lib/permissions"
import { isSuperAdmin } from "@/lib/roles"
import { viewBranchFilter } from "@/lib/branch-scope"
import { shiftStock } from "@/lib/concurrency"
import { findBookErrors, listAdjustments } from "@/lib/books-data"
import { isWatDayKey, watBounds, watDayKey } from "@/lib/lagos-day"
import { shopError } from "@/lib/shop-speak"
import { formatCurrency, money } from "@/lib/utils"
import {
  ADJUST_LABELS,
  ADJUST_PREFIX,
  ADJUST_REF_PREFIX,
  OWNER_IN_NOTE,
  OWNER_OUT_NOTE,
  parseAdjustment,
  type AdjustKind,
  type BooksAdjustment,
} from "@/lib/books-adjust"

/**
 * The System Administrator's tools for putting the books right at the source:
 * adjusting entries, stock count corrections, and the list of records the
 * system thinks were typed wrong. Everything here is written to Who did what
 * with the old figures and the reason, and nothing is ever deleted: a wrong
 * entry is reversed, a wrong count is counted again.
 */

function revalidateBooks() {
  revalidatePath("/accounts")
  revalidatePath("/accounts/balance-sheet")
  revalidatePath("/accounts/cash-flow")
  revalidatePath("/accounts/corrections")
  revalidatePath("/finance")
  revalidatePath("/dashboard")
  revalidatePath("/audit")
}

function whoIs(user: { id: string; name: string | null; email: string; role: string }) {
  return { id: user.id, name: user.name || user.email, role: user.role }
}

// ---------------------------------------------------------------------------
// Adjusting entries
// ---------------------------------------------------------------------------

export async function getAdjustments() {
  const user = await requireUser()
  if (!(await can(user.role, "view.accounts"))) return null
  const branchId = (await viewBranchFilter(user)) ?? null
  const [rows, shops, banks] = await Promise.all([
    listAdjustments(branchId),
    prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.bankAccount.findMany({
      where: { isActive: true, ...(branchId ? { branchId } : {}) },
      select: { id: true, bankName: true, accountNumber: true, branchId: true, branch: { select: { name: true } } },
      orderBy: [{ bankName: "asc" }, { accountNumber: "asc" }],
    }),
  ])
  return {
    rows,
    canPost: isSuperAdmin(user.role),
    shops: shops.filter((shop) => !branchId || shop.id === branchId),
    banks: banks.map((bank) => ({
      id: bank.id,
      branchId: bank.branchId,
      label: `${bank.bankName} ${bank.accountNumber} (${bank.branch.name})`,
    })),
  }
}

export async function postAdjustment(formData: FormData) {
  const user = await requireUser()
  if (!isSuperAdmin(user.role)) return { error: "Only the System Administrator can post an adjusting entry." }

  const kind = String(formData.get("kind") || "") as AdjustKind
  if (!(kind in ADJUST_LABELS)) return { error: "Pick what kind of entry this is." }
  const day = String(formData.get("businessDate") || "") || watDayKey()
  if (!isWatDayKey(day) || day > watDayKey()) return { error: "Pick the day it happened, today or earlier." }
  const raw = Number(String(formData.get("amount") || "").replace(/,/g, ""))
  if (!Number.isFinite(raw) || raw === 0) return { error: "Type the amount." }
  const direction = String(formData.get("direction") || "add")
  const reason = String(formData.get("reason") || "").trim().slice(0, 500)
  if (reason.length < 10) return { error: "Say what happened and how it was checked (bank statement, receipt, count). At least a short sentence." }

  let amount = money(Math.abs(raw))
  let account: "CASH" | "BANK" | undefined
  let bankAccountId: string | null = null
  let branchId = String(formData.get("branchId") || "") || null

  if (kind === "CORRECTION") {
    if (direction === "take") amount = -amount
  } else {
    const where = String(formData.get("where") || "")
    if (where.startsWith("bank:")) {
      account = "BANK"
      bankAccountId = where.slice(5)
      const bank = await prisma.bankAccount.findUnique({ where: { id: bankAccountId }, select: { branchId: true, isActive: true } })
      if (!bank || !bank.isActive) return { error: "Pick a bank account that is still on the books." }
      branchId = bank.branchId
    } else if (where.startsWith("cash:")) {
      account = "CASH"
      branchId = where.slice(5)
    } else {
      return { error: "Pick the till or the bank the money went into or came out of." }
    }
  }
  if (!branchId) {
    // A correction for the whole business sits on head office.
    const hq = await prisma.branch.findFirst({ where: { isHq: true }, select: { id: true } })
    branchId = hq?.id ?? user.branchId ?? null
  }
  if (!branchId) return { error: "Pick the shop this belongs to." }

  const stamp = Date.now().toString(36).toUpperCase()
  const key = `${ADJUST_PREFIX}${day}.${stamp}`
  // On the day picked: today's entry at the moment it is posted, an earlier
  // day's at midday, so the till and bank on that day move with it.
  const when = day === watDayKey() ? new Date() : new Date(watBounds(day).start.getTime() + 12 * 3600 * 1000)

  try {
    await prisma.$transaction(async (tx) => {
      let financeEntryId: string | null = null
      if (account) {
        const entry = await tx.financeEntry.create({
          data: {
            branchId: branchId!,
            account,
            bankAccountId,
            type: kind === "OWNER_IN" ? "INCOME" : "EXPENSE",
            amount: amount.toFixed(2),
            reference: `${ADJUST_REF_PREFIX}${stamp}`,
            description: `${kind === "OWNER_IN" ? OWNER_IN_NOTE : OWNER_OUT_NOTE}${reason}`,
            createdAt: when,
          },
        })
        financeEntryId = entry.id
      }
      const row: Omit<BooksAdjustment, "key"> = {
        kind,
        businessDate: day,
        amount,
        account,
        bankAccountId,
        branchId,
        financeEntryId,
        reason,
        postedBy: whoIs(user),
        postedAt: new Date().toISOString(),
      }
      await tx.setting.create({
        data: { key, value: JSON.stringify(row), description: `${ADJUST_LABELS[kind]} on ${day}` },
      })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "BooksAdjustment",
          entityId: key,
          newValue: JSON.stringify({
            kind,
            day,
            amount,
            account: account ?? null,
            reason,
            note: `${ADJUST_LABELS[kind]}: ${formatCurrency(Math.abs(amount))}${amount < 0 ? " taken from equity" : ""} on ${day}. ${reason}`,
          }),
          branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not post this entry. Nothing was changed.") }
  }
  revalidateBooks()
  return { success: true }
}

/** Reverse an adjusting entry posted by mistake. It stays on the list, crossed out. */
export async function reverseAdjustment(formData: FormData) {
  const user = await requireUser()
  if (!isSuperAdmin(user.role)) return { error: "Only the System Administrator can reverse an adjusting entry." }
  const key = String(formData.get("key") || "")
  const reason = String(formData.get("reason") || "").trim().slice(0, 500)
  if (!key.startsWith(ADJUST_PREFIX)) return { error: "That entry was not found." }
  if (reason.length < 4) return { error: "Say why this entry is being reversed." }
  const stored = await prisma.setting.findUnique({ where: { key } })
  const row = stored ? parseAdjustment(stored.key, stored.value) : null
  if (!row) return { error: "That entry was not found." }
  if (row.reversed) return { error: `Already reversed by ${row.reversed.name}.` }

  const reversed = { ...row, reversed: { id: user.id, name: user.name || user.email, at: new Date().toISOString(), reason } }
  const { key: _key, ...value } = reversed
  void _key
  try {
    await prisma.$transaction(async (tx) => {
      // The money-ledger line goes, so every till and bank figure moves back.
      if (row.financeEntryId) await tx.financeEntry.deleteMany({ where: { id: row.financeEntryId } })
      await tx.setting.update({ where: { key }, data: { value: JSON.stringify(value) } })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "DELETE",
          entityType: "BooksAdjustment",
          entityId: key,
          oldValue: JSON.stringify({ kind: row.kind, day: row.businessDate, amount: row.amount, reason: row.reason }),
          newValue: JSON.stringify({ reversed: true, reason }),
          branchId: row.branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not reverse this entry. Nothing was changed.") }
  }
  revalidateBooks()
  return { success: true }
}

// ---------------------------------------------------------------------------
// Records the system thinks were typed wrong
// ---------------------------------------------------------------------------

export async function getBookErrors() {
  const user = await requireUser()
  if (!(await can(user.role, "view.accounts"))) return null
  return findBookErrors((await viewBranchFilter(user)) ?? null)
}

// ---------------------------------------------------------------------------
// Stock count corrections
// ---------------------------------------------------------------------------

export async function getCountLines() {
  const user = await requireUser()
  if (!(await can(user.role, "view.accounts"))) return null
  const branchId = (await viewBranchFilter(user)) ?? null
  const rows = await prisma.reconciliationItem.findMany({
    where: { variance: { not: 0 }, reconciliation: { status: "APPROVED", ...(branchId ? { branchId } : {}) } },
    select: {
      id: true,
      expectedQty: true,
      countedQty: true,
      variance: true,
      reason: true,
      product: { select: { name: true, storage: true, costPrice: true } },
      reconciliation: { select: { id: true, completedAt: true, approvedAt: true, branch: { select: { name: true } } } },
    },
    orderBy: { createdAt: "desc" },
    take: 300,
  })
  return {
    canCorrect: isSuperAdmin(user.role),
    rows: rows.map((row) => ({
      id: row.id,
      countRef: row.reconciliation.id.slice(-6),
      shop: row.reconciliation.branch.name,
      when: (row.reconciliation.completedAt ?? row.reconciliation.approvedAt)?.toISOString() ?? null,
      item: [row.product.name, row.product.storage].filter(Boolean).join(" "),
      expected: row.expectedQty,
      counted: row.countedQty,
      variance: row.variance,
      value: row.variance * money(row.product.costPrice),
      reason: row.reason,
    })),
  }
}

/**
 * Put a counted figure right after the count was approved. The shelf moves by
 * the difference between the wrong figure and the right one (not back to the
 * count, so sales since then stay), written as a stock count move so profit
 * and the balance sheet move with it.
 */
export async function correctCountLine(formData: FormData) {
  const user = await requireUser()
  if (!isSuperAdmin(user.role)) return { error: "Only the System Administrator can correct an approved stock count." }
  const id = String(formData.get("id") || "")
  const nextCounted = Number(formData.get("counted"))
  const reason = String(formData.get("reason") || "").trim().slice(0, 300)
  if (!Number.isInteger(nextCounted) || nextCounted < 0) return { error: "Type the right counted figure, a whole number." }
  if (reason.length < 4) return { error: "Say why the count is being corrected." }

  const line = await prisma.reconciliationItem.findUnique({
    where: { id },
    include: { product: { select: { name: true, costPrice: true } }, reconciliation: { select: { id: true, status: true, branchId: true } } },
  })
  if (!line) return { error: "That count line was not found." }
  if (line.reconciliation.status !== "APPROVED") return { error: "Only an approved count changed the shelf. Correct a waiting count on Stock count." }
  const delta = nextCounted - line.countedQty
  if (delta === 0) return { error: "That is already the counted figure." }

  if (delta < 0) {
    const shelf = await prisma.inventory.findUnique({
      where: { productId_branchId: { productId: line.productId, branchId: line.reconciliation.branchId } },
      select: { quantity: true },
    })
    if ((shelf?.quantity ?? 0) < -delta) {
      return { error: `Only ${shelf?.quantity ?? 0} of ${line.product.name} are on the shelf now, so ${-delta} cannot come off. Count the shelf again instead.` }
    }
  }

  const variance = nextCounted - line.expectedQty
  try {
    await prisma.$transaction(async (tx) => {
      await shiftStock(tx, {
        productId: line.productId,
        branchId: line.reconciliation.branchId,
        delta,
        move: { kind: "COUNT_ADJUST", reference: `Stock count ${line.reconciliation.id.slice(-6)} corrected`, userId: user.id },
      })
      await tx.reconciliationItem.update({
        where: { id: line.id },
        data: {
          countedQty: nextCounted,
          variance,
          varianceValue: (variance * money(line.product.costPrice)).toFixed(2),
          reason: `${line.reason ? `${line.reason} · ` : ""}Corrected from ${line.countedQty} to ${nextCounted}: ${reason}`.slice(0, 500),
        },
      })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "ReconciliationItem",
          entityId: line.id,
          oldValue: JSON.stringify({ item: line.product.name, counted: line.countedQty, variance: line.variance }),
          newValue: JSON.stringify({
            item: line.product.name,
            counted: nextCounted,
            variance,
            shelfMoved: delta,
            reason,
            note: `Stock count ${line.reconciliation.id.slice(-6)}: ${line.product.name} corrected from ${line.countedQty} to ${nextCounted}. Shelf ${delta > 0 ? "+" : ""}${delta}.`,
          }),
          branchId: line.reconciliation.branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not correct this count. Nothing was changed.") }
  }
  revalidateBooks()
  revalidatePath("/reconciliation")
  revalidatePath("/inventory")
  return { success: true }
}
