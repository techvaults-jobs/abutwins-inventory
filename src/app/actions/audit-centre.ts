"use server"

import { prisma } from "@/lib/prisma"
import { can } from "@/lib/permissions"
import { requireUser } from "@/lib/session"
import { viewBranchFilter } from "@/lib/branch-scope"
import { verifyAuditChain, writeAudit } from "@/lib/audit"
import { findRedFlags } from "@/lib/red-flags"
import { isWatDayKey, orderedDayRange, shiftWatDay, watDayKey } from "@/lib/lagos-day"
import { formatRecordChange, recordKindLabel } from "@/lib/shop-speak"
import { money } from "@/lib/utils"
import { invoiceDue } from "@/lib/account-settled"

const naira = (amount: number) => `₦${Math.round(amount).toLocaleString("en-NG")}`

/**
 * The audit centre: exceptions found in the records (red flags), the whole
 * story of any one record (record trail), and a check that the sealed trail
 * of who did what has not been edited.
 */

async function auditor() {
  const user = await requireUser()
  return (await can(user.role, "view.audit")) ? user : null
}

export type FlagWindow = "7" | "30" | "90" | "month" | "custom"

export async function getRedFlagReport(params: { window?: string; from?: string; to?: string }) {
  const user = await auditor()
  if (!user) return null
  const today = watDayKey()
  const window = (["7", "30", "90", "month", "custom"].includes(params.window ?? "") ? params.window : "30") as FlagWindow
  let range: { from: string; to: string }
  if (window === "custom" && params.from && isWatDayKey(params.from)) {
    const ordered = orderedDayRange(params.from, params.to && isWatDayKey(params.to) ? params.to : today)
    range = { from: ordered.from, to: ordered.to || today }
  } else if (window === "month") {
    range = { from: `${today.slice(0, 8)}01`, to: today }
  } else {
    const days = window === "custom" ? 30 : Number(window)
    range = { from: shiftWatDay(today, -(days - 1)), to: today }
  }
  const branchId = (await viewBranchFilter(user)) ?? null
  const [report, shop] = await Promise.all([
    findRedFlags(range, branchId),
    branchId ? prisma.branch.findUnique({ where: { id: branchId }, select: { name: true } }) : null,
  ])
  return { window, range, scope: shop?.name ?? "Every shop", report }
}

// ---------------------------------------------------------------------------
// Record trail
// ---------------------------------------------------------------------------

export type TrailEvent = {
  at: string
  kind: "record" | "money" | "stock" | "trail" | "return"
  title: string
  detail: string | null
  who: string | null
  amount: number | null
  risk: string | null
  href: string | null
}

/**
 * Everything that ever happened to one record, in order: an invoice, an IMEI,
 * a return, a supplier bill, a bank reference. Built from the records
 * themselves and the sealed trail, so a dispute ("I paid", "that phone was
 * never sold") is answered in one place.
 */
export async function getRecordTrail(raw: string) {
  const user = await auditor()
  if (!user) return null
  const q = raw.trim().slice(0, 80)
  if (q.length < 3) return { q, found: null as string | null, status: null as string | null, events: [] as TrailEvent[] }
  const events: TrailEvent[] = []
  const push = (event: TrailEvent) => events.push(event)
  let found: string | null = null

  // An invoice: the sale, every payment, returns, the customer's account lines and the money lines.
  const sale = await prisma.sale.findFirst({
    where: { OR: [{ invoiceNumber: { equals: q, mode: "insensitive" } }, { id: q }] },
    include: {
      user: { select: { name: true } },
      customer: { select: { name: true } },
      branch: { select: { name: true } },
      items: { include: { product: { select: { name: true } }, imei: { select: { imei1: true } } } },
      payments: { include: { receivedByUser: { select: { name: true } } }, orderBy: { paidAt: "asc" } },
    },
  })
  const imei = sale
    ? null
    : await prisma.imeiRecord.findFirst({
        where: { OR: [{ imei1: q }, { imei2: q }, { serialNumber: q }] },
        include: { product: { select: { name: true } }, branch: { select: { name: true } }, supplier: { select: { name: true } } },
      })
  const ret = sale || imei ? null : await prisma.stockReturn.findFirst({ where: { returnNumber: { equals: q, mode: "insensitive" } }, select: { saleId: true, returnNumber: true } })

  const saleId = sale?.id ?? ret?.saleId ?? null
  const theSale = sale ?? (saleId ? await prisma.sale.findUnique({ where: { id: saleId }, include: { user: { select: { name: true } }, customer: { select: { name: true } }, branch: { select: { name: true } }, items: { include: { product: { select: { name: true } }, imei: { select: { imei1: true } } } }, payments: { include: { receivedByUser: { select: { name: true } } }, orderBy: { paidAt: "asc" } } } }) : null)
  const keys = new Set<string>([q])

  let status: string | null = null
  if (theSale) {
    found = `Invoice ${theSale.invoiceNumber} · ${theSale.customer?.name ?? "Walk-in"} · ${theSale.branch.name}`
    keys.add(theSale.invoiceNumber)
    // Where it stands now, read the same way as Sales: against the account too.
    const owed = await invoiceDue(theSale)
    status =
      theSale.status === "CANCELLED"
        ? "Cancelled: not counted anywhere"
        : owed.due > 0.005
          ? `Still owed ${naira(owed.due)}`
          : owed.onAccount > 0.005
            ? `Settled · ${naira(owed.onAccount)} cleared on ${theSale.customer?.name ?? "the buyer"}'s account`
            : "Settled"
    // Debts settled on the account (an opening balance, money paid on the
    // account) carry their own number, not the invoice's. Show the ones after
    // this sale, so how the invoice was cleared is on the same page.
    if (theSale.customerId) {
      const account = await prisma.ledgerEntry.findMany({
        where: {
          customerId: theSale.customerId,
          createdAt: { gte: theSale.createdAt },
          OR: [{ reference: { startsWith: "OBAL-" } }, { reference: { startsWith: "PAY-" } }, { reference: { startsWith: "CTR-" } }],
        },
        orderBy: { createdAt: "asc" },
        take: 20,
      })
      for (const row of account) if (row.reference) keys.add(row.reference)
    }
    push({
      at: theSale.createdAt.toISOString(),
      kind: "record",
      title: `Sold: ${theSale.invoiceNumber}`,
      detail: theSale.items.map((item) => `${item.quantity} × ${item.product.name}${item.imei ? ` (${item.imei.imei1})` : ""} at ₦${money(item.unitPrice).toLocaleString("en-NG")}`).join("; "),
      who: theSale.user.name,
      amount: money(theSale.totalAmount),
      risk: null,
      href: `/sales/${theSale.id}`,
    })
    for (const pay of theSale.payments) {
      push({
        at: pay.paidAt.toISOString(),
        kind: "money",
        title: `Paid by ${pay.method.toLowerCase().replace("_", " ")}`,
        detail: [pay.reference ? `Ref ${pay.reference}` : null, pay.notes].filter(Boolean).join(" · ") || null,
        who: pay.receivedByUser?.name ?? null,
        amount: money(pay.amount),
        risk: null,
        href: `/sales/${theSale.id}`,
      })
      if (pay.reference) keys.add(pay.reference)
    }
    const returns = await prisma.stockReturn.findMany({
      where: { saleId: theSale.id },
      include: { user: { select: { name: true } }, replacementImei: { select: { imei1: true } } },
      orderBy: { createdAt: "asc" },
    })
    for (const row of returns) {
      keys.add(row.returnNumber)
      push({
        at: (row.completedAt ?? row.createdAt).toISOString(),
        kind: "return",
        title: `${row.outcome === "REPLACEMENT" ? "Exchanged" : row.outcome === "REFUND" ? "Refunded" : row.outcome === "CREDIT_NOTE" ? "Credit note" : "Returned"}: ${row.returnNumber}`,
        detail: [row.replacementImei ? `Gave out ${row.replacementImei.imei1}` : null, row.notes].filter(Boolean).join(" · ") || null,
        who: row.user.name,
        amount: money(row.returnValue) || money(row.refundAmount),
        risk: null,
        href: `/sales/${theSale.id}`,
      })
    }
  } else if (imei) {
    found = `${imei.product.name} · ${imei.imei1} · ${imei.branch.name} · now ${imei.status.replace(/_/g, " ").toLowerCase()}`
    keys.add(imei.imei1)
    push({
      at: imei.createdAt.toISOString(),
      kind: "stock",
      title: "Taken into stock",
      detail: [imei.supplier ? `From ${imei.supplier.name}` : null, imei.branch.name].filter(Boolean).join(" · "),
      who: null,
      amount: null,
      risk: null,
      href: `/imei/${imei.id}`,
    })
    const lines = await prisma.saleItem.findMany({
      where: { imeiId: imei.id },
      include: { sale: { select: { id: true, invoiceNumber: true, createdAt: true, status: true, user: { select: { name: true } }, customer: { select: { name: true } } } } },
    })
    for (const line of lines) {
      keys.add(line.sale.invoiceNumber)
      push({
        at: line.sale.createdAt.toISOString(),
        kind: "record",
        title: `Sold on ${line.sale.invoiceNumber}${line.sale.status === "CANCELLED" ? " (later cancelled)" : ""}`,
        detail: line.sale.customer ? `To ${line.sale.customer.name}` : "Walk-in",
        who: line.sale.user.name,
        amount: money(line.totalPrice),
        risk: null,
        href: `/sales/${line.sale.id}`,
      })
    }
    const returns = await prisma.stockReturn.findMany({
      where: { OR: [{ imeiId: imei.id }, { replacementImeiId: imei.id }] },
      include: { user: { select: { name: true } } },
    })
    for (const row of returns) {
      keys.add(row.returnNumber)
      push({
        at: (row.completedAt ?? row.createdAt).toISOString(),
        kind: "return",
        title: row.replacementImeiId === imei.id ? `Given out as a replacement on ${row.returnNumber}` : `Came back on ${row.returnNumber} (${row.outcome.replace(/_/g, " ").toLowerCase()})`,
        detail: row.notes,
        who: row.user.name,
        amount: money(row.returnValue) || null,
        risk: null,
        href: `/imei/${imei.id}`,
      })
    }
  }

  // Money and account lines carrying any of these numbers, and the sealed trail.
  const refs = [...keys]
  const [ledger, finance, trail] = await Promise.all([
    prisma.ledgerEntry.findMany({ where: { reference: { in: refs } }, include: { customer: { select: { name: true } } }, orderBy: { createdAt: "asc" } }),
    prisma.financeEntry.findMany({ where: { reference: { in: refs } }, orderBy: { createdAt: "asc" } }),
    prisma.auditLog.findMany({
      where: {
        action: { not: "VIEW" },
        OR: [{ entityId: { in: refs } }, ...refs.map((ref) => ({ newValue: { contains: ref } })), ...refs.map((ref) => ({ oldValue: { contains: ref } }))],
      },
      include: { user: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
      take: 300,
    }),
  ])
  if (!found && (ledger.length || finance.length || trail.length)) found = `Records mentioning “${q}”`
  for (const row of ledger) {
    push({
      at: row.createdAt.toISOString(),
      kind: "money",
      title: `${row.customer.name}'s account: ${row.type.replace(/_/g, " ").toLowerCase()}`,
      detail: `${row.description ?? ""} · balance after ₦${money(row.balance).toLocaleString("en-NG")}`,
      who: null,
      amount: money(row.amount),
      risk: null,
      href: `/customers/${row.customerId}`,
    })
  }
  for (const row of finance) {
    push({
      at: row.createdAt.toISOString(),
      kind: "money",
      title: `${row.type === "INCOME" ? "Money in" : "Money out"} · ${row.account.toLowerCase()}`,
      detail: row.description,
      who: null,
      amount: money(row.amount) * (row.type === "INCOME" ? 1 : -1),
      risk: null,
      href: "/finance",
    })
  }
  for (const row of trail) {
    push({
      at: row.createdAt.toISOString(),
      kind: "trail",
      title: `${row.action.charAt(0)}${row.action.slice(1).toLowerCase()} · ${recordKindLabel(row.entityType)} ${row.entityId}`,
      detail: formatRecordChange(row.newValue ?? row.oldValue) || null,
      who: row.user?.name ?? null,
      amount: null,
      risk: row.risk,
      href: null,
    })
  }
  events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  return { q, found, status, events }
}

// ---------------------------------------------------------------------------
// Integrity
// ---------------------------------------------------------------------------

/** Re-check every sealed row, not only the newest. Writes its own trail line. */
export async function verifyWholeTrail() {
  const user = await auditor()
  if (!user) return { error: "You are not allowed to check the trail. Ask the main admin." }
  const total = await prisma.auditLog.count()
  const started = Date.now()
  const result = await verifyAuditChain(total + 10)
  await writeAudit({
    userId: user.id,
    action: "UPDATE",
    entityType: "AuditIntegrity",
    entityId: "full-check",
    newValue: JSON.stringify({ ok: result.ok, checked: result.checked, total }),
    branchId: user.branchId,
    risk: result.ok ? "LOW" : "HIGH",
  })
  return {
    success: true,
    message: result.ok
      ? `Every sealed record checked (${result.checked.toLocaleString("en-NG")} of ${total.toLocaleString("en-NG")}) in ${((Date.now() - started) / 1000).toFixed(1)}s. None was edited or removed.`
      : `A sealed record does not match its seal (record ${result.brokenAt}). Something in the trail was edited or removed: tell the main admin and the auditor.`,
  }
}
