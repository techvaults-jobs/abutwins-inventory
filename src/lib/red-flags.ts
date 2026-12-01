import { prisma } from "@/lib/prisma"
import { isAfterHours } from "@/lib/audit-meta"
import { watBounds, watDayKey } from "@/lib/lagos-day"
import { money } from "@/lib/utils"

/**
 * The exceptions an internal auditor looks for, found in the shop's own
 * records instead of by reading the whole log line by line.
 *
 * Each rule reads the records that prove it (the sale, the payment, the
 * return, the day close, the trail) for one period and one shop or all
 * shops, and says plainly what happened, who did it, what it cost and where
 * to look. A flag is a question to ask, not a verdict: most will have a good
 * answer. The ones without one are what the audit is for.
 */

export type FlagSeverity = "high" | "medium" | "low"

export type FlagRule =
  | "under-cost"
  | "price-changed"
  | "payment-reversed"
  | "supplier-payment-undone"
  | "sale-cancelled"
  | "debt-reduced"
  | "stock-no-bill"
  | "count-shortage"
  | "till-short"
  | "refund-quick"
  | "refund-self"
  | "expense-self-approved"
  | "after-hours"
  | "reference-reused"
  | "changed-after-close"
  | "access-changed"
  | "sign-in-attack"

export type RedFlag = {
  id: string
  rule: FlagRule
  severity: FlagSeverity
  title: string
  detail: string
  amount: number | null
  who: string | null
  whoId: string | null
  shop: string | null
  when: string
  href: string | null
  reference: string | null
}

export const RULES: Record<FlagRule, { label: string; why: string; area: "Sales" | "Money" | "Stock" | "Returns" | "Access" }> = {
  "under-cost": { label: "Sold below cost", area: "Sales", why: "Each one loses money outright. Check it was approved for a reason (damaged, old stock)." },
  "price-changed": { label: "Price or discount changed after the sale", area: "Sales", why: "The invoice was made smaller after the customer left. Confirm the customer really paid less." },
  "sale-cancelled": { label: "Sale cancelled", area: "Sales", why: "A cancelled sale puts goods back and takes money off the books. Confirm the goods really came back." },
  "payment-reversed": { label: "Customer payment undone", area: "Money", why: "Money recorded as received was taken off again. Match it to the bank statement or the till." },
  "supplier-payment-undone": { label: "Supplier payment undone", area: "Money", why: "A payment to a supplier was taken off. Confirm the money did not leave." },
  "debt-reduced": { label: "Customer debt reduced by hand", area: "Money", why: "An opening balance was changed, cutting what a customer owes with no payment. Needs the owner's say-so." },
  "till-short": { label: "Till short at closing", area: "Money", why: "Less cash was counted than the records expected at day close." },
  "reference-reused": { label: "Same bank reference on different sales", area: "Money", why: "One transfer slip shown for different customers, or hours apart. Could be one payment counted twice." },
  "expense-self-approved": { label: "Shop bill approved by the person who asked", area: "Money", why: "No second pair of eyes on money leaving." },
  "after-hours": { label: "Money recorded after shop hours", area: "Money", why: "Sales and payments between 10 pm and 6 am are unusual for a shop." },
  "stock-no-bill": { label: "Stock added with no supplier bill", area: "Stock", why: "Goods appeared on the shelf without a purchase behind them. Where did they come from?" },
  "count-shortage": { label: "Stock missing on a count", area: "Stock", why: "Fewer pieces counted than the records hold, at cost." },
  "refund-quick": { label: "Refund within 3 days of the sale", area: "Returns", why: "A fast sell-and-refund can hide cash taken out." },
  "refund-self": { label: "Refund handled by the same person who sold", area: "Returns", why: "The seller logged the return of their own sale: no separation of duties." },
  "changed-after-close": { label: "Changed after the day was closed", area: "Sales", why: "A sale or payment was changed after its shop closed that day, so the day's figures no longer match the close." },
  "access-changed": { label: "Access or sign-in changed", area: "Access", why: "Who can see or do what was changed. Every change should be expected." },
  "sign-in-attack": { label: "Many failed sign-ins", area: "Access", why: "Five or more wrong passwords for one account: someone may be guessing." },
}

const WEIGHT: Record<FlagSeverity, number> = { high: 5, medium: 2, low: 1 }

function parse(value: string | null) {
  if (!value) return null
  try {
    return JSON.parse(value) as Record<string, unknown>
  } catch {
    const n = Number(value)
    return Number.isFinite(n) ? { amount: n } : null
  }
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : Number(value) || 0)

export async function findRedFlags(window: { from: string; to: string }, branchId: string | null) {
  const start = watBounds(window.from).start
  const end = watBounds(window.to).end
  const inWindow = { gte: start, lt: end }
  const shop = branchId ? { branchId } : {}

  const [
    underCost,
    cancelled,
    trail,
    counts,
    tills,
    refunds,
    expenses,
    lateSales,
    latePayments,
    refsInWindow,
    branches,
  ] = await Promise.all([
    prisma.saleItem.findMany({
      where: {
        costPrice: { gt: 0 },
        unitPrice: { lt: prisma.saleItem.fields.costPrice },
        sale: { status: "COMPLETED", saleDate: inWindow, ...shop },
      },
      select: {
        quantity: true,
        unitPrice: true,
        costPrice: true,
        product: { select: { name: true } },
        sale: { select: { id: true, invoiceNumber: true, saleDate: true, priceApprovedBy: true, user: { select: { id: true, name: true } }, branch: { select: { name: true } } } },
      },
    }),
    prisma.sale.findMany({
      where: { status: "CANCELLED", updatedAt: inWindow, ...shop },
      select: { id: true, invoiceNumber: true, totalAmount: true, updatedAt: true, notes: true, user: { select: { id: true, name: true } }, branch: { select: { name: true } } },
    }),
    prisma.auditLog.findMany({
      where: {
        createdAt: inWindow,
        AND: [
          // One shop: its own records, plus those that belong to no shop.
          ...(branchId ? [{ OR: [{ branchId }, { branchId: null }] }] : []),
          {
            OR: [
              { entityType: "Sale", action: "UPDATE" as const },
              { entityType: "Payment", action: "DELETE" as const },
              { entityType: "PurchasePayment", action: "DELETE" as const },
              { entityType: "Customer", action: "UPDATE" as const },
              { entityType: "Inventory", action: "UPDATE" as const },
              { entityType: "RolePermission" },
              { entityType: "User", action: { in: ["UPDATE" as const, "CREATE" as const, "DELETE" as const] } },
              { action: "LOGIN" as const, success: false },
            ],
          },
        ],
      },
      select: { id: true, action: true, entityType: true, entityId: true, oldValue: true, newValue: true, createdAt: true, success: true, user: { select: { id: true, name: true } } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.stockMovement.findMany({
      where: { kind: "COUNT_ADJUST", quantity: { lt: 0 }, createdAt: inWindow, ...shop },
      select: { id: true, quantity: true, reference: true, createdAt: true, product: { select: { name: true, costPrice: true } }, branch: { select: { name: true } }, userId: true },
    }),
    prisma.dayClose.findMany({
      where: { createdAt: inWindow, variance: { lt: -100 }, ...shop },
      select: { id: true, businessDate: true, variance: true, createdAt: true, notes: true, user: { select: { id: true, name: true } }, branch: { select: { name: true } } },
    }),
    prisma.stockReturn.findMany({
      where: { outcome: "REFUND", status: "COMPLETED", completedAt: inWindow, saleId: { not: null }, ...shop },
      select: { id: true, returnNumber: true, returnValue: true, refundAmount: true, completedAt: true, saleId: true, user: { select: { id: true, name: true } }, branch: { select: { name: true } } },
    }),
    prisma.expense.findMany({
      where: { approvedAt: inWindow, approvedBy: { not: null }, ...shop },
      select: { id: true, expenseNumber: true, amount: true, approvedAt: true, approvedBy: true, userId: true, description: true, user: { select: { name: true } }, branch: { select: { name: true } } },
    }),
    prisma.sale.findMany({
      where: { status: "COMPLETED", createdAt: inWindow, ...shop },
      select: { id: true, invoiceNumber: true, createdAt: true, totalAmount: true, user: { select: { id: true, name: true } }, branch: { select: { name: true } } },
    }),
    prisma.payment.findMany({
      where: { paidAt: inWindow, sale: shop },
      select: { id: true, amount: true, paidAt: true, method: true, reference: true, sale: { select: { id: true, invoiceNumber: true, customerId: true, branch: { select: { name: true } } } }, receivedByUser: { select: { id: true, name: true } } },
    }),
    prisma.payment.findMany({
      where: { paidAt: inWindow, reference: { not: null }, method: { not: "CASH" }, sale: shop },
      select: { reference: true },
      distinct: ["reference"],
    }),
    prisma.branch.findMany({ select: { id: true, name: true } }),
  ])
  const shopName = new Map(branches.map((row) => [row.id, row.name]))

  const flags: RedFlag[] = []
  const add = (flag: Omit<RedFlag, "id">) => flags.push({ ...flag, id: `${flag.rule}:${flags.length}` })

  for (const line of underCost) {
    const loss = (money(line.costPrice) - money(line.unitPrice)) * line.quantity
    if (loss < 1) continue
    add({
      rule: "under-cost",
      severity: line.sale.priceApprovedBy ? (loss >= 50_000 ? "medium" : "low") : loss >= 20_000 ? "high" : "medium",
      title: `${line.product.name} sold ${formatNaira(loss)} below cost`,
      detail: `${line.quantity} × ${formatNaira(money(line.unitPrice))} against a cost of ${formatNaira(money(line.costPrice))}${line.sale.priceApprovedBy ? `. Approved by ${line.sale.priceApprovedBy}` : ". No price approval on the sale"}.`,
      amount: loss,
      who: line.sale.user.name,
      whoId: line.sale.user.id,
      shop: line.sale.branch.name,
      when: line.sale.saleDate.toISOString(),
      href: `/sales/${line.sale.id}`,
      reference: line.sale.invoiceNumber,
    })
  }

  for (const sale of cancelled) {
    add({
      rule: "sale-cancelled",
      severity: money(sale.totalAmount) >= 100_000 ? "high" : "medium",
      title: `${sale.invoiceNumber} cancelled`,
      detail: (sale.notes ?? "").split("\n").reverse().find((line) => line.startsWith("Cancelled by ")) ?? "Sale cancelled.",
      amount: money(sale.totalAmount),
      who: sale.user.name,
      whoId: sale.user.id,
      shop: sale.branch.name,
      when: sale.updatedAt.toISOString(),
      href: `/sales/${sale.id}`,
      reference: sale.invoiceNumber,
    })
  }

  // Sales touched by the trail: their date and shop, for "changed after close".
  const invoiceNos = [...new Set(trail.filter((row) => row.entityId.startsWith("INV-")).map((row) => row.entityId))]
  const touched = invoiceNos.length
    ? await prisma.sale.findMany({
        where: { invoiceNumber: { in: invoiceNos } },
        select: { id: true, invoiceNumber: true, saleDate: true, branchId: true },
      })
    : []
  const saleByNo = new Map(touched.map((row) => [row.invoiceNumber, row]))
  const closes = touched.length
    ? await prisma.dayClose.findMany({
        where: { OR: touched.map((row) => ({ branchId: row.branchId, businessDate: watDayKey(row.saleDate) })) },
        select: { branchId: true, businessDate: true, createdAt: true },
      })
    : []
  const closedAt = new Map(closes.map((row) => [`${row.branchId}:${row.businessDate}`, row.createdAt]))
  const failedByAccount = new Map<string, { count: number; last: Date }>()

  for (const row of trail) {
    const before = parse(row.oldValue)
    const after = parse(row.newValue)
    const who = row.user?.name ?? null
    const whoId = row.user?.id ?? null
    const sale = saleByNo.get(row.entityId)
    const saleShop = sale ? shopName.get(sale.branchId) ?? null : null
    if (sale && (row.entityType === "Sale" || row.entityType === "Payment")) {
      const closed = closedAt.get(`${sale.branchId}:${watDayKey(sale.saleDate)}`)
      if (closed && closed < row.createdAt) {
        add({
          rule: "changed-after-close",
          severity: "high",
          title: `${row.entityId} changed after ${saleShop ?? "the shop"} closed ${watDayKey(sale.saleDate)}`,
          detail: `${row.entityType === "Payment" ? "A payment was undone" : "The invoice was changed"} ${daysBetween(closed, row.createdAt)} after the day close, so that day's figures no longer match what was counted.`,
          amount: null,
          who,
          whoId,
          shop: saleShop,
          when: row.createdAt.toISOString(),
          href: `/sales/${sale.id}`,
          reference: row.entityId,
        })
      }
    }
    if (row.entityType === "Sale" && row.action === "UPDATE" && before && after) {
      const cut = num(before.total) - num(after.total)
      if (cut > 0.5) {
        add({
          rule: "price-changed",
          severity: cut >= 20_000 ? "high" : "medium",
          title: `${row.entityId} cut by ${formatNaira(cut)} after the sale`,
          detail: `${after.item ? `${after.item}: ` : ""}total ${formatNaira(num(before.total))} → ${formatNaira(num(after.total))}${after.reason ? `. Reason given: “${String(after.reason)}”` : ""}.`,
          amount: cut,
          who,
          whoId,
          shop: saleShop,
          when: row.createdAt.toISOString(),
          href: sale ? `/sales/${sale.id}` : `/sales?q=${encodeURIComponent(row.entityId)}`,
          reference: row.entityId,
        })
      }
    } else if (row.entityType === "Payment" && row.action === "DELETE") {
      const amount = num(row.oldValue)
      add({
        rule: "payment-reversed",
        severity: "high",
        title: `${formatNaira(amount)} payment undone on ${row.entityId}`,
        detail: "A payment recorded as received was taken off the invoice.",
        amount,
        who,
        whoId,
        shop: saleShop,
        when: row.createdAt.toISOString(),
        href: sale ? `/sales/${sale.id}` : `/sales?q=${encodeURIComponent(row.entityId)}`,
        reference: row.entityId,
      })
    } else if (row.entityType === "PurchasePayment" && row.action === "DELETE") {
      const amount = num(row.oldValue)
      add({
        rule: "supplier-payment-undone",
        severity: "high",
        title: `${formatNaira(amount)} supplier payment undone on ${row.entityId}`,
        detail: "A payment to a supplier was taken off the bill.",
        amount,
        who,
        whoId,
        shop: null,
        when: row.createdAt.toISOString(),
        href: `/purchases?q=${encodeURIComponent(row.entityId)}`,
        reference: row.entityId,
      })
    } else if (row.entityType === "Customer" && row.action === "UPDATE" && after && num(after.change) < -0.5) {
      const amount = -num(after.change)
      add({
        rule: "debt-reduced",
        severity: amount >= 50_000 ? "high" : "medium",
        title: `Customer debt cut by ${formatNaira(amount)}`,
        detail: `Opening balance changed by hand${after.reason ? `. Reason given: “${String(after.reason)}”` : ""}${after.reference ? ` (${String(after.reference)})` : ""}.`,
        amount,
        who,
        whoId,
        shop: null,
        when: row.createdAt.toISOString(),
        href: `/customers/${row.entityId}`,
        reference: typeof after.reference === "string" ? after.reference : null,
      })
    } else if (row.entityType === "Inventory" && row.action === "UPDATE" && after?.noPurchaseRecorded) {
      add({
        rule: "stock-no-bill",
        severity: "medium",
        title: `${num(after.quantityAdded)} × ${String(after.product ?? "item")} added with no supplier bill`,
        detail: `Source: ${String(after.source ?? "added by hand")}.`,
        amount: null,
        who,
        whoId,
        shop: null,
        when: row.createdAt.toISOString(),
        href: "/inventory",
        reference: null,
      })
    } else if (row.entityType === "RolePermission" || (row.entityType === "User" && row.action !== "LOGIN")) {
      const passwordOnly = after && Object.keys(after).length === 1 && after.passwordChanged
      add({
        rule: "access-changed",
        severity: row.entityType === "RolePermission" || row.action === "CREATE" || row.action === "DELETE" ? "medium" : "low",
        title:
          row.entityType === "RolePermission"
            ? `What ${row.entityId.replace(/_/g, " ").toLowerCase()} staff can do was changed`
            : passwordOnly
              ? "A password was changed"
              : `Staff account ${row.action === "CREATE" ? "created" : row.action === "DELETE" ? "removed" : "changed"}`,
        detail: row.entityType === "RolePermission" ? "Open Staff access to see the current rights." : `Account: ${row.entityId}.`,
        amount: null,
        who,
        whoId,
        shop: null,
        when: row.createdAt.toISOString(),
        href: row.entityType === "RolePermission" ? "/staff/access" : "/staff",
        reference: null,
      })
    } else if (row.action === "LOGIN" && row.success === false) {
      const current = failedByAccount.get(row.entityId) ?? { count: 0, last: row.createdAt }
      current.count += 1
      current.last = row.createdAt
      failedByAccount.set(row.entityId, current)
    }
  }
  for (const [account, tries] of failedByAccount) {
    if (tries.count < 5) continue
    add({
      rule: "sign-in-attack",
      severity: tries.count >= 10 ? "high" : "medium",
      title: `${tries.count} failed sign-ins for ${account}`,
      detail: "Wrong passwords in this period. If it was not the staff member, change the password.",
      amount: null,
      who: null,
      whoId: null,
      shop: null,
      when: tries.last.toISOString(),
      href: `/audit?q=${encodeURIComponent(account)}&action=LOGIN&result=failed`,
      reference: null,
    })
  }

  for (const row of counts) {
    const value = -row.quantity * money(row.product.costPrice)
    add({
      rule: "count-shortage",
      severity: value >= 50_000 ? "high" : value >= 5_000 ? "medium" : "low",
      title: `${-row.quantity} × ${row.product.name} missing on a count`,
      detail: `Worth ${formatNaira(value)} at cost.`,
      amount: value,
      who: null,
      whoId: row.userId,
      shop: row.branch.name,
      when: row.createdAt.toISOString(),
      href: "/reconciliation",
      reference: row.reference,
    })
  }

  for (const close of tills) {
    const short = -money(close.variance)
    add({
      rule: "till-short",
      severity: short >= 10_000 ? "high" : "medium",
      title: `${close.branch.name} till ${formatNaira(short)} short on ${close.businessDate}`,
      detail: close.notes ? `Note at closing: “${close.notes}”.` : "No note was left at closing.",
      amount: short,
      who: close.user.name,
      whoId: close.user.id,
      shop: close.branch.name,
      when: close.createdAt.toISOString(),
      href: "/finance/close",
      reference: null,
    })
  }

  if (refunds.length) {
    const sold = await prisma.sale.findMany({
      where: { id: { in: refunds.map((row) => row.saleId!) } },
      select: { id: true, saleDate: true, userId: true, invoiceNumber: true },
    })
    const saleOf = new Map(sold.map((row) => [row.id, row]))
    for (const row of refunds) {
      const sale = saleOf.get(row.saleId!)
      if (!sale || !row.completedAt) continue
      const value = money(row.returnValue) || money(row.refundAmount)
      const days = (row.completedAt.getTime() - sale.saleDate.getTime()) / 86_400_000
      const base = {
        amount: value,
        who: row.user.name,
        whoId: row.user.id,
        shop: row.branch.name,
        when: row.completedAt.toISOString(),
        href: `/sales/${sale.id}`,
        reference: row.returnNumber,
      }
      if (sale.userId === row.user.id) {
        add({
          ...base,
          rule: "refund-self",
          // Small shops often sell and take the return themselves; it is the
          // large, fast ones that need a second look.
          severity: value >= 200_000 && days <= 7 ? "high" : value >= 50_000 ? "medium" : "low",
          title: `${row.user.name} refunded their own sale ${sale.invoiceNumber}`,
          detail: `${formatNaira(value)} refunded on ${row.returnNumber}, ${Math.max(0, Math.round(days))} days after the sale.`,
        })
      } else if (days <= 3) {
        add({
          ...base,
          rule: "refund-quick",
          severity: value >= 100_000 ? "medium" : "low",
          title: `${sale.invoiceNumber} refunded ${days < 1 ? "the same day" : `${Math.ceil(days)} day${Math.ceil(days) === 1 ? "" : "s"}`} after the sale`,
          detail: `${formatNaira(value)} on ${row.returnNumber}.`,
        })
      }
    }
  }

  for (const row of expenses) {
    if (row.approvedBy !== row.userId) continue
    add({
      rule: "expense-self-approved",
      severity: money(row.amount) >= 50_000 ? "high" : "medium",
      title: `${row.expenseNumber} approved by the person who asked for it`,
      detail: `${formatNaira(money(row.amount))}: ${row.description}`,
      amount: money(row.amount),
      who: row.user.name,
      whoId: row.userId,
      shop: row.branch.name,
      when: (row.approvedAt ?? new Date()).toISOString(),
      href: "/expenses",
      reference: row.expenseNumber,
    })
  }

  for (const sale of lateSales) {
    if (!isAfterHours(sale.createdAt)) continue
    add({
      rule: "after-hours",
      severity: "medium",
      title: `${sale.invoiceNumber} rung up at ${lagosTime(sale.createdAt)}`,
      detail: `A ${formatNaira(money(sale.totalAmount))} sale recorded outside shop hours.`,
      amount: money(sale.totalAmount),
      who: sale.user.name,
      whoId: sale.user.id,
      shop: sale.branch.name,
      when: sale.createdAt.toISOString(),
      href: `/sales/${sale.id}`,
      reference: sale.invoiceNumber,
    })
  }
  for (const pay of latePayments) {
    if (!isAfterHours(pay.paidAt)) continue
    add({
      rule: "after-hours",
      severity: "low",
      title: `${formatNaira(money(pay.amount))} taken on ${pay.sale.invoiceNumber} at ${lagosTime(pay.paidAt)}`,
      detail: `Payment by ${pay.method.toLowerCase()} recorded outside shop hours.`,
      amount: money(pay.amount),
      who: pay.receivedByUser?.name ?? null,
      whoId: pay.receivedByUser?.id ?? null,
      shop: pay.sale.branch.name,
      when: pay.paidAt.toISOString(),
      href: `/sales/${pay.sale.id}`,
      reference: pay.sale.invoiceNumber,
    })
  }

  // One transfer slip on sales to different customers, or hours apart. A
  // payment on a customer's account spread over their invoices shares one
  // reference by design, so that case is left out.
  const refs = refsInWindow.map((row) => row.reference!).filter((ref) => ref.trim().length >= 6)
  if (refs.length) {
    const uses = await prisma.payment.findMany({
      where: { reference: { in: refs }, method: { not: "CASH" } },
      select: { reference: true, amount: true, paidAt: true, sale: { select: { id: true, invoiceNumber: true, customerId: true, branch: { select: { name: true } } } }, receivedByUser: { select: { id: true, name: true } } },
      orderBy: { paidAt: "asc" },
    })
    const byRef = new Map<string, typeof uses>()
    for (const use of uses) {
      const list = byRef.get(use.reference!) ?? []
      list.push(use)
      byRef.set(use.reference!, list)
    }
    for (const [ref, list] of byRef) {
      const buyers = new Set(list.map((use) => use.sale.customerId ?? use.sale.id))
      const spread = list[list.length - 1].paidAt.getTime() - list[0].paidAt.getTime()
      if (list.length < 2 || (buyers.size < 2 && spread <= 2 * 3_600_000)) continue
      const last = list[list.length - 1]
      add({
        rule: "reference-reused",
        severity: "high",
        title: `Reference ${ref} used on ${new Set(list.map((use) => use.sale.invoiceNumber)).size} invoices`,
        detail: `${list.map((use) => `${use.sale.invoiceNumber} ${formatNaira(money(use.amount))}`).join(", ")}${buyers.size > 1 ? ", for different customers" : ", hours apart"}.`,
        amount: list.reduce((sum, use) => sum + money(use.amount), 0),
        who: last.receivedByUser?.name ?? null,
        whoId: last.receivedByUser?.id ?? null,
        shop: last.sale.branch.name,
        when: last.paidAt.toISOString(),
        href: `/sales?q=${encodeURIComponent(ref)}`,
        reference: ref,
      })
    }
  }

  const order: Record<FlagSeverity, number> = { high: 0, medium: 1, low: 2 }
  flags.sort((a, b) => order[a.severity] - order[b.severity] || (b.amount ?? 0) - (a.amount ?? 0) || (a.when < b.when ? 1 : -1))

  // Each person's share: a quick way to see whose work most needs a look.
  const people = new Map<string, { id: string; name: string; score: number; high: number; count: number; amount: number }>()
  for (const flag of flags) {
    if (!flag.whoId || !flag.who) continue
    const row = people.get(flag.whoId) ?? { id: flag.whoId, name: flag.who, score: 0, high: 0, count: 0, amount: 0 }
    row.score += WEIGHT[flag.severity]
    row.count += 1
    if (flag.severity === "high") row.high += 1
    row.amount += flag.amount ?? 0
    people.set(flag.whoId, row)
  }

  const byRule = (Object.keys(RULES) as FlagRule[])
    .map((rule) => {
      const rows = flags.filter((flag) => flag.rule === rule)
      return { rule, ...RULES[rule], count: rows.length, high: rows.filter((row) => row.severity === "high").length, amount: rows.reduce((sum, row) => sum + (row.amount ?? 0), 0) }
    })
    .filter((row) => row.count > 0)

  return {
    flags,
    byRule,
    people: [...people.values()].sort((a, b) => b.score - a.score),
    totals: {
      count: flags.length,
      high: flags.filter((flag) => flag.severity === "high").length,
      medium: flags.filter((flag) => flag.severity === "medium").length,
      amount: flags.reduce((sum, flag) => sum + (flag.amount ?? 0), 0),
    },
  }
}

export type RedFlagReport = Awaited<ReturnType<typeof findRedFlags>>

function formatNaira(amount: number) {
  return `₦${Math.round(amount).toLocaleString("en-NG")}`
}

function lagosTime(date: Date) {
  return date.toLocaleTimeString("en-NG", { timeZone: "Africa/Lagos", hour: "numeric", minute: "2-digit" })
}

function daysBetween(a: Date, b: Date) {
  const hours = Math.round((b.getTime() - a.getTime()) / 3_600_000)
  return hours < 24 ? `${Math.max(1, hours)} hour${hours === 1 ? "" : "s"}` : `${Math.round(hours / 24)} days`
}
