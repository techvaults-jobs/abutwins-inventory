"use server"

import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { requireUser } from "@/lib/session"
import { canManageFinance, canSeeAllBranches } from "@/lib/rbac"
import { ConflictError, settle, shiftCustomerBalance } from "@/lib/concurrency"
import { OTHER_SHOP } from "@/lib/branch-scope"
import { CREDIT_PAYOUT_PREFIX, creditPayoutNote } from "@/lib/credit-payout"
import { shopCashOnHand } from "@/lib/shop-cash"
import { formatCurrency, generateDocNumber, money } from "@/lib/utils"

/**
 * Pay a customer the credit we hold for them, in money.
 *
 * A credit note (a return, a swap, money paid ahead) used to be spendable only
 * at the till. A customer with no purchase coming and no layaway wanted their
 * money, and the only way to give it was outside the system: the till went
 * short and their account still read "we owe them".
 *
 * This takes the money out of the shop's till or a named bank and brings their
 * balance back towards nought by the same amount, so both sides of the books
 * move together. It is not a refund on a return (those hand back what was
 * paid and leave the balance alone): it settles what we owe on the account.
 * Never more than the credit: anything past it would be a loan.
 */
export async function payCustomerCredit(formData: FormData) {
  const user = await requireUser()
  if (!(await canManageFinance(user.role))) {
    return { error: "Only the accountant, the CEO or the main admin can pay money out to a customer." }
  }
  const customerId = String(formData.get("customerId") || "")
  const amount = money(Number(formData.get("amount") || 0) || 0)
  const from = String(formData.get("from") || "CASH") === "BANK" ? "BANK" : "CASH"
  const bankAccountIdRaw = String(formData.get("bankAccountId") || "").trim()
  const paymentReference = String(formData.get("paymentReference") || "").trim() || null
  const reason = String(formData.get("reason") || "").trim()

  if (!customerId || amount <= 0) return { error: "Type how much to pay the customer." }
  if (from === "BANK" && !bankAccountIdRaw) return { error: "Pick which bank account the money left from." }
  if (from === "BANK" && !paymentReference) return { error: "Type the transfer reference, so it can be matched to the bank statement." }
  if (reason.length < 3) return { error: "Say why the customer is being paid, e.g. Credit note from a return, no purchase coming." }

  const seesAllShops = await canSeeAllBranches(user.role)
  const ref = generateDocNumber(CREDIT_PAYOUT_PREFIX.replace(/-$/, ""))

  // The till is read before the posting: it adds up many tables, and a
  // transaction waiting on a second connection can deadlock the pool.
  const target = await prisma.customer.findUnique({ where: { id: customerId }, select: { branchId: true } })
  if (!target) return { error: "We could not find that customer." }
  if (from === "CASH") {
    const till = await shopCashOnHand(target.branchId)
    if (amount > till.available + 0.005) {
      return {
        error: `${till.branchName} has ${formatCurrency(Math.max(0, till.available))} in the till on the books, less than ${formatCurrency(amount)}. Pay by bank, or pay less.`,
      }
    }
  }

  const posted = await settle(() =>
    prisma.$transaction(async (tx) => {
      // Read the credit inside the posting: two people paying the same
      // customer at once must not both pay the whole of it.
      const customer = await tx.customer.findUnique({
        where: { id: customerId },
        select: { id: true, name: true, branchId: true, currentBalance: true },
      })
      if (!customer) throw new ConflictError("We could not find that customer.")
      if (!seesAllShops && user.branchId !== customer.branchId) throw new ConflictError(OTHER_SHOP)

      const credit = money(-money(customer.currentBalance))
      if (credit <= 0.005) throw new ConflictError(`We do not owe ${customer.name} anything, so there is no credit to pay out.`)
      if (amount > credit + 0.005) {
        throw new ConflictError(`We owe ${customer.name} ${formatCurrency(credit)}. Pay that much or less.`)
      }

      let bank: { id: string; label: string } | null = null
      if (from === "BANK") {
        const row = await tx.bankAccount.findFirst({
          where: { id: bankAccountIdRaw, isActive: true, branchId: customer.branchId },
          select: { id: true, bankName: true, accountNumber: true },
        })
        if (!row) throw new ConflictError("That bank account is not on the books for this customer's shop.")
        bank = { id: row.id, label: `${row.bankName} ${row.accountNumber}` }
      }

      const after = await shiftCustomerBalance(tx, customerId, amount)
      const next = money(after.currentBalance)
      // Above nought, someone paid them or spent their credit while this was typed.
      if (next > 0.005) {
        throw new ConflictError(`${customer.name}'s credit changed while you were typing. Open their page again to see what we owe them.`)
      }

      const channel = bank ? bank.label : "the till"
      await tx.ledgerEntry.create({
        data: {
          customerId,
          type: "ADJUSTMENT",
          amount: amount.toFixed(2),
          balance: next.toFixed(2),
          reference: ref,
          description: `Credit paid out to the customer from ${channel}${paymentReference ? ` · ref ${paymentReference}` : ""}. ${reason}`,
        },
      })
      await tx.financeEntry.create({
        data: {
          branchId: customer.branchId,
          account: from,
          type: "EXPENSE",
          amount: amount.toFixed(2),
          reference: ref,
          description: `${creditPayoutNote(customer.name)} from ${channel}${paymentReference ? ` · ref ${paymentReference}` : ""}`,
          bankAccountId: bank?.id ?? null,
        },
      })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "LedgerEntry",
          entityId: ref,
          newValue: JSON.stringify({ customerId, amount, from, bankAccountId: bank?.id ?? null, paymentReference, reason }),
          branchId: customer.branchId,
        },
      })
      return { name: customer.name, left: money(-next) }
    })
  )

  if ("error" in posted) return { error: posted.error }

  revalidatePath("/customers")
  revalidatePath(`/customers/${customerId}`)
  revalidatePath("/finance")
  revalidatePath("/dashboard")
  const { name, left } = posted.data
  return {
    success: true,
    message:
      left > 0.005
        ? `${formatCurrency(amount)} paid to ${name}. We still owe them ${formatCurrency(left)}.`
        : `${formatCurrency(amount)} paid to ${name}. Their account is settled.`,
  }
}
