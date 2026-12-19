"use server"

import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { healCancelledDealerBills } from "@/lib/dealer-bill-cancel"
import { requireUser } from "@/lib/session"
import { can } from "@/lib/permissions"
import { canSeeCost } from "@/lib/rbac"
import { canReachBranch, OTHER_SHOP, resolveWritableShopId, viewBranchFilter } from "@/lib/branch-scope"
import { ConflictError, claimImei, drawStock, returnStock, settle, shiftCustomerBalance, type Tx } from "@/lib/concurrency"
import { belowCost, sellFloor } from "@/lib/pricing"
import { isBlockedFromSell } from "@/lib/phone-look"
import { displayPartyName } from "@/lib/party-key"
import { formatCurrency, generateDocNumber, money } from "@/lib/utils"
import { isSettled, outstanding, overCreditLimit, stillOut, takeProblem } from "@/lib/consignment"
import { reservedSwapImeiSet, reservedTransferImeiSet } from "@/app/actions/ops"
import { reservedPiecesOnTransfer } from "@/lib/transfer-reserve"

/**
 * Goods given to another dealer to sell on. See the Consignment model for why
 * where the goods are and what is owed are kept apart.
 *
 * Give:      shelf → dealer (DEALER_OUT). Not a sale, owes nothing.
 * Came back: dealer → shelf (DEALER_BACK).
 * Bill:      dealer keeps them → a normal credit invoice to the dealer.
 */

const MAX_LINES = 100

export type GiveLine = { productId: string; imeiId?: string | null; quantity: number; agreedPrice: number }

export type GiveInput = {
  branchId?: string
  customerId?: string
  newDealerName?: string
  newDealerPhone?: string
  dueDate?: string
  notes?: string
  lines: GiveLine[]
}

function refresh() {
  for (const path of ["/dealers", "/inventory", "/imei", "/pos", "/sales", "/customers", "/dashboard", "/owner", "/reports"]) {
    revalidatePath(path)
  }
}

/** What a dealer is holding of ours right now, across every open hand-over. */
async function heldByDealer(db: Tx | typeof prisma, customerId: string) {
  const lines = await db.consignmentLine.findMany({
    where: { consignment: { customerId, status: "OPEN" } },
    select: { quantity: true, returnedQty: true, billedQty: true, agreedPrice: true, costPrice: true },
  })
  return outstanding(lines.map((line) => ({ ...line, agreedPrice: money(line.agreedPrice), costPrice: money(line.costPrice) })))
}

/** Close the hand-over once nothing on it is still with the dealer. */
async function settleIfDone(tx: Tx, consignmentId: string) {
  const lines = await tx.consignmentLine.findMany({
    where: { consignmentId },
    select: { quantity: true, returnedQty: true, billedQty: true },
  })
  if (isSettled(lines)) {
    await tx.consignment.update({ where: { id: consignmentId }, data: { status: "SETTLED", settledAt: new Date() } })
  }
}

/**
 * Move units off a line, but only if nobody else moved them first. The counts
 * read are the counts written against, so two people pressing at once cannot
 * both take the last unit.
 */
async function takeFromLine(
  tx: Tx,
  line: { id: string; returnedQty: number; billedQty: number },
  change: { returnedQty?: number; billedQty?: number }
) {
  const { count } = await tx.consignmentLine.updateMany({
    where: { id: line.id, returnedQty: line.returnedQty, billedQty: line.billedQty },
    data: {
      returnedQty: line.returnedQty + (change.returnedQty ?? 0),
      billedQty: line.billedQty + (change.billedQty ?? 0),
    },
  })
  if (count !== 1) {
    throw new ConflictError("Someone else just updated this hand-over. Refresh to see what is still with the dealer.")
  }
}

export async function getDealerLookups() {
  const user = await requireUser()
  if (!(await can(user.role, "action.dealer"))) return null
  const shopFilter = await viewBranchFilter(user)
  const [branches, customers] = await Promise.all([
    prisma.branch.findMany({
      where: { isActive: true, ...(shopFilter ? { id: shopFilter } : {}) },
      select: { id: true, name: true, code: true },
      orderBy: [{ isHq: "desc" }, { name: "asc" }],
    }),
    prisma.customer.findMany({
      where: { isActive: true, ...(shopFilter ? { branchId: shopFilter } : {}) },
      select: { id: true, name: true, phone: true, currentBalance: true, creditLimit: true },
      orderBy: { updatedAt: "desc" },
      take: 2000,
    }),
  ])
  return {
    branches,
    // The header's shop when one is picked (the list holds only it), else the person's own.
    defaultBranchId: branches.find((branch) => branch.id === user.branchId)?.id ?? branches[0]?.id ?? "",
    customers: customers.map((row) => ({
      id: row.id,
      name: row.name,
      phone: row.phone,
      owed: money(row.currentBalance),
      creditLimit: money(row.creditLimit),
    })),
  }
}

export async function giveToDealer(input: GiveInput): Promise<{ error: string } | { success: true; number: string }> {
  const user = await requireUser()
  if (!(await can(user.role, "action.dealer"))) {
    return { error: "You are not allowed to give stock to a dealer. Ask the main admin." }
  }
  const shopGate = await resolveWritableShopId(user, input.branchId)
  if ("error" in shopGate) return { error: shopGate.error }
  const branchId = shopGate.shopId

  const lines = Array.isArray(input.lines) ? input.lines : []
  if (!lines.length) return { error: "Add at least one item the dealer is taking." }
  if (lines.length > MAX_LINES) return { error: `Give at most ${MAX_LINES} lines at once.` }

  // The dealer: one already on the list, or a new name and phone.
  const customerId = String(input.customerId || "").trim()
  const newName = displayPartyName(String(input.newDealerName || ""))
  const newPhone = String(input.newDealerPhone || "").trim()
  if (!customerId && (!newName || !newPhone)) {
    return { error: "Pick the dealer from the list, or type their name and phone." }
  }
  const dealer = customerId ? await prisma.customer.findUnique({ where: { id: customerId } }) : null
  if (customerId && !dealer) return { error: "We could not find that dealer. Pick them again." }
  if (!dealer) {
    const samePhone = await prisma.customer.findUnique({ where: { phone: newPhone } })
    if (samePhone) {
      return { error: `${newPhone} is already ${samePhone.name}. Pick them from the list instead.` }
    }
  } else if (!(await canReachBranch(user, dealer.branchId)) && dealer.branchId !== branchId) {
    return { error: OTHER_SHOP }
  }

  const dueRaw = String(input.dueDate || "").trim()
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(dueRaw) ? new Date(`${dueRaw}T12:00:00`) : null
  const notes = String(input.notes || "").trim().slice(0, 500) || null

  const products = await prisma.product.findMany({
    where: { id: { in: [...new Set(lines.map((line) => String(line.productId)))] } },
    include: { category: { select: { resellerMarkup: true } } },
  })
  const productById = new Map(products.map((row) => [row.id, row]))
  const imeiIds = lines.map((line) => String(line.imeiId || "")).filter(Boolean)
  if (new Set(imeiIds).size !== imeiIds.length) return { error: "The same phone is on the list twice." }
  const units = imeiIds.length
    ? await prisma.imeiRecord.findMany({ where: { id: { in: imeiIds } }, include: { product: { select: { condition: true } } } })
    : []
  const unitById = new Map(units.map((row) => [row.id, row]))
  const [onTransfer, onSwap] = await Promise.all([reservedTransferImeiSet(branchId), reservedSwapImeiSet(branchId)])

  // Under the dealer floor or under cost is the CEO's or main admin's call,
  // exactly as on the till.
  const mayGoUnder = await can(user.role, "action.override_floor")
  const clean: Array<GiveLine & { costPrice: number; label: string }> = []
  for (const raw of lines) {
    const product = productById.get(String(raw.productId))
    if (!product || !product.isActive) return { error: "One of the items is not on the active list. Refresh and try again." }
    const tracked = product.tracking !== "NONE"
    const agreedPrice = Math.round(Number(raw.agreedPrice) * 100) / 100
    if (!Number.isFinite(agreedPrice) || agreedPrice <= 0) {
      return { error: `Type what the dealer will pay for ${product.name}.` }
    }
    let label = product.name
    let quantity = Math.trunc(Number(raw.quantity))
    if (tracked) {
      const unit = raw.imeiId ? unitById.get(String(raw.imeiId)) : undefined
      if (!unit) return { error: `${product.name} needs its IMEI or serial. Scan the unit the dealer is taking.` }
      label = unit.imei1
      if (unit.productId !== product.id) return { error: `${unit.imei1} is not a ${product.name}.` }
      if (unit.status !== "IN_STOCK" || unit.branchId !== branchId) return { error: `${unit.imei1} is not In shop here.` }
      if (isBlockedFromSell({ cosmeticGrade: unit.cosmeticGrade, productCondition: unit.product.condition })) {
        return { error: `${unit.imei1} is marked Damaged. It cannot go out to a dealer.` }
      }
      if (onTransfer.has(unit.imei1)) return { error: `${unit.imei1} is on a shop-to-shop transfer waiting for an answer.` }
      if (onSwap.has(unit.imei1)) return { error: `${unit.imei1} is on a Swap Deal waiting for approval.` }
      quantity = 1
    } else {
      if (raw.imeiId) return { error: `${product.name} has no IMEI. Type how many instead.` }
      if (!Number.isInteger(quantity) || quantity < 1) return { error: `Type how many ${product.name} the dealer is taking.` }
    }
    const basis = {
      costPrice: money(product.costPrice),
      minimumPrice: money(product.minimumPrice),
      sellingPrice: money(product.sellingPrice),
      resellerMarkup: money(product.category.resellerMarkup),
    }
    const floor = sellFloor(basis, { reseller: true })
    if (!mayGoUnder && floor > 0 && agreedPrice < floor) {
      return { error: `${label} is under the lowest dealer price (${formatCurrency(floor)}). Raise it, or ask the CEO or main admin.` }
    }
    if (!mayGoUnder && belowCost(agreedPrice, basis.costPrice)) {
      return { error: `${label} is under what it cost us. Ask the CEO or main admin.` }
    }
    clean.push({ productId: product.id, imeiId: tracked ? String(raw.imeiId) : null, quantity, agreedPrice, costPrice: basis.costPrice, label })
  }

  // Pieces already promised to a waiting transfer cannot go to a dealer too.
  const pieces = clean.filter((line) => !line.imeiId)
  if (pieces.length) {
    const [promised, shelves] = await Promise.all([
      reservedPiecesOnTransfer(prisma, branchId, pieces.map((line) => line.productId)),
      prisma.inventory.findMany({ where: { branchId, productId: { in: pieces.map((line) => line.productId) } } }),
    ])
    for (const line of pieces) {
      const held = promised.get(line.productId) ?? 0
      const free = (shelves.find((row) => row.productId === line.productId)?.quantity ?? 0) - held
      if (held > 0 && line.quantity > free) {
        return { error: `${line.label}: only ${Math.max(0, free)} are free. ${held} are on a transfer waiting for an answer.` }
      }
    }
  }

  const adding = clean.reduce((sum, line) => sum + line.agreedPrice * line.quantity, 0)
  if (dealer && !mayGoUnder) {
    const held = await heldByDealer(prisma, dealer.id)
    if (overCreditLimit({ limit: money(dealer.creditLimit), owed: money(dealer.currentBalance), alreadyOut: held.atAgreed, adding })) {
      return {
        error: `${dealer.name} would go over their credit limit of ${formatCurrency(money(dealer.creditLimit))}. They owe ${formatCurrency(money(dealer.currentBalance))} and hold ${formatCurrency(held.atAgreed)} of our goods already.`,
      }
    }
  }

  const number = generateDocNumber("GIV")
  const posted = await settle(() =>
    prisma.$transaction(async (tx) => {
      const party = dealer ?? (await tx.customer.create({ data: { name: newName, phone: newPhone, branchId, notes: "Dealer" } }))
      const consignment = await tx.consignment.create({
        data: {
          number,
          branchId,
          customerId: party.id,
          userId: user.id,
          dueDate,
          notes,
          lines: {
            create: clean.map((line) => ({
              productId: line.productId,
              imeiId: line.imeiId,
              quantity: line.quantity,
              agreedPrice: line.agreedPrice.toFixed(2),
              costPrice: line.costPrice.toFixed(2),
            })),
          },
        },
      })
      const move = { kind: "DEALER_OUT" as const, reference: number, userId: user.id }
      for (const line of clean) {
        if (line.imeiId) {
          await claimImei(tx, { imeiId: line.imeiId, branchId, label: line.label, data: { status: "WITH_DEALER" } })
        }
        await drawStock(tx, { productId: line.productId, branchId, quantity: line.quantity, label: line.label, move })
      }
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "Consignment",
          entityId: number,
          newValue: JSON.stringify({
            dealer: party.name,
            units: clean.reduce((sum, line) => sum + line.quantity, 0),
            value: adding,
            lines: clean.map((line) => ({ item: line.label, qty: line.quantity, price: line.agreedPrice })),
          }),
          branchId,
        },
      })
      return consignment
    })
  )
  if ("error" in posted) return { error: posted.error }
  refresh()
  return { success: true, number }
}

/** The dealer brought some or all of a line back. It goes back on our shelf. */
export async function takeBackFromDealer(formData: FormData): Promise<{ error: string } | { success: true }> {
  const user = await requireUser()
  if (!(await can(user.role, "action.dealer"))) return { error: "You are not allowed to take goods back from a dealer." }
  const lineId = String(formData.get("lineId") || "")
  const take = Number(formData.get("quantity") || 1)
  const line = await prisma.consignmentLine.findUnique({
    where: { id: lineId },
    include: { consignment: true, product: { select: { name: true } }, imei: { select: { imei1: true } } },
  })
  if (!line || !(await canReachBranch(user, line.consignment.branchId))) return { error: "We could not find that line." }
  const problem = takeProblem(line, take)
  if (problem) return { error: problem }

  const { branchId, number } = line.consignment
  const label = line.imei?.imei1 ?? line.product.name
  const posted = await settle(() =>
    prisma.$transaction(async (tx) => {
      await takeFromLine(tx, line, { returnedQty: take })
      if (line.imeiId) {
        await claimImei(tx, { imeiId: line.imeiId, branchId, label, from: "WITH_DEALER", data: { status: "IN_STOCK" } })
      }
      await returnStock(tx, {
        productId: line.productId,
        branchId,
        quantity: take,
        move: { kind: "DEALER_BACK", reference: number, userId: user.id },
      })
      await settleIfDone(tx, line.consignmentId)
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Consignment",
          entityId: number,
          newValue: JSON.stringify({ cameBack: label, quantity: take }),
          branchId,
        },
      })
    })
  )
  if ("error" in posted) return { error: posted.error }
  refresh()
  return { success: true }
}

/**
 * The dealer kept goods (sold them on, or wants them). Write one credit invoice
 * to the dealer at the agreed prices. The goods left our shelf on hand-over, so
 * nothing moves on the shelf now; the money side starts here.
 */
export async function billDealer(formData: FormData): Promise<{ error: string } | { success: true; invoiceNumber: string; saleId: string }> {
  const user = await requireUser()
  if (!(await can(user.role, "action.dealer"))) return { error: "You are not allowed to bill a dealer." }
  const consignmentId = String(formData.get("consignmentId") || "")
  let wanted: Array<{ lineId: string; quantity: number }>
  try {
    const raw = JSON.parse(String(formData.get("lines") || "[]"))
    wanted = Array.isArray(raw)
      ? raw.map((row) => ({ lineId: String(row?.lineId || ""), quantity: Number(row?.quantity) })).filter((row) => row.lineId)
      : []
  } catch {
    wanted = []
  }
  if (!wanted.length) return { error: "Pick what the dealer kept." }

  const consignment = await prisma.consignment.findUnique({
    where: { id: consignmentId },
    include: {
      customer: true,
      lines: { include: { product: { select: { name: true, warrantyDays: true } }, imei: { select: { imei1: true } } } },
    },
  })
  if (!consignment || !(await canReachBranch(user, consignment.branchId))) return { error: "We could not find that hand-over." }
  type Line = (typeof consignment.lines)[number]
  const lineById = new Map(consignment.lines.map((line) => [line.id, line]))
  const billing: Array<{ line: Line; quantity: number; price: number }> = []
  for (const row of wanted) {
    const line = lineById.get(row.lineId)
    if (!line) return { error: "One of those lines is not on this hand-over. Refresh and try again." }
    const problem = takeProblem(line, row.quantity)
    if (problem) return { error: `${line.imei?.imei1 ?? line.product.name}: ${problem}` }
    billing.push({ line, quantity: row.quantity, price: money(line.agreedPrice) })
  }
  const total = Math.round(billing.reduce((sum, row) => sum + row.price * row.quantity, 0) * 100) / 100
  const invoiceNumber = generateDocNumber("INV")
  const { branchId } = consignment

  const posted = await settle(() =>
    prisma.$transaction(async (tx) => {
      const sale = await tx.sale.create({
        data: {
          invoiceNumber,
          branchId,
          userId: user.id,
          customerId: consignment.customerId,
          consignmentId: consignment.id,
          saleType: "WHOLESALE",
          isWholesale: true,
          status: "COMPLETED",
          subtotal: total.toFixed(2),
          totalAmount: total.toFixed(2),
          paidAmount: "0.00",
          paymentMethod: "CREDIT",
          notes: `Dealer kept goods from ${consignment.number}`,
          items: {
            create: billing.map(({ line, quantity, price }) => ({
              productId: line.productId,
              imeiId: line.imeiId,
              quantity,
              unitPrice: price.toFixed(2),
              totalPrice: (price * quantity).toFixed(2),
              // The cost on the day it left our shelf, so profit is the deal's.
              costPrice: money(line.costPrice).toFixed(2),
              // The agreed price was the deal offered, so nothing was taken off it.
              listPrice: price.toFixed(2),
              warrantyDays: line.product.warrantyDays ?? 0,
            })),
          },
        },
      })
      for (const { line, quantity } of billing) {
        await takeFromLine(tx, line, { billedQty: quantity })
        if (line.imeiId) {
          await claimImei(tx, {
            imeiId: line.imeiId,
            branchId,
            label: line.imei?.imei1 ?? line.product.name,
            from: "WITH_DEALER",
            data: { status: "SOLD", saleId: sale.id, customerId: consignment.customerId },
          })
        }
      }
      const after = await shiftCustomerBalance(tx, consignment.customerId, total)
      await tx.ledgerEntry.create({
        data: {
          customerId: consignment.customerId,
          type: "SALE",
          amount: total.toFixed(2),
          balance: money(after.currentBalance).toFixed(2),
          reference: invoiceNumber,
          description: `Goods the dealer kept from ${consignment.number}`,
        },
      })
      await settleIfDone(tx, consignment.id)
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "Sale",
          entityId: invoiceNumber,
          newValue: JSON.stringify({ total, paid: 0, method: "CREDIT", from: consignment.number }),
          branchId,
        },
      })
      return sale
    })
  )
  if ("error" in posted) return { error: posted.error }
  refresh()
  return { success: true, invoiceNumber, saleId: posted.data.id }
}

export async function getConsignments() {
  const user = await requireUser()
  if (!(await can(user.role, "view.dealers"))) return null
  const shopFilter = await viewBranchFilter(user)
  const showCost = canSeeCost(user.role)
  await healCancelledDealerBills()
  const rows = await prisma.consignment.findMany({
    where: shopFilter ? { branchId: shopFilter } : {},
    include: {
      branch: { select: { code: true, name: true } },
      customer: { select: { id: true, name: true, phone: true } },
      user: { select: { name: true } },
      lines: {
        include: {
          product: { select: { name: true, sku: true } },
          imei: { select: { id: true, imei1: true } },
        },
        orderBy: { createdAt: "asc" },
      },
      sales: { select: { id: true, invoiceNumber: true, totalAmount: true, paidAmount: true, saleDate: true, status: true } },
    },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 300,
  })
  const today = new Date()
  const mayAct = await can(user.role, "action.dealer")
  const list = rows.map((row) => {
    const valued = row.lines.map((line) => ({ ...line, agreedPrice: money(line.agreedPrice), costPrice: money(line.costPrice) }))
    const out = outstanding(valued)
    // A cancelled invoice is owed by nobody: it counts for nothing here.
    const live = row.sales.filter((sale) => sale.status !== "CANCELLED")
    const billed = live.reduce((sum, sale) => sum + money(sale.totalAmount), 0)
    const collected = live.reduce((sum, sale) => sum + money(sale.paidAmount), 0)
    return {
      id: row.id,
      number: row.number,
      status: row.status,
      shop: row.branch,
      dealer: row.customer,
      givenBy: row.user.name ?? "",
      createdAt: row.createdAt,
      dueDate: row.dueDate,
      overdue: row.status === "OPEN" && row.dueDate !== null && row.dueDate < today,
      notes: row.notes,
      out: { units: out.units, atAgreed: out.atAgreed, atCost: showCost ? out.atCost : null },
      money: { billed, collected, owed: Math.max(0, billed - collected) },
      bills: row.sales.map((sale) => ({
        id: sale.id,
        invoiceNumber: sale.invoiceNumber,
        total: money(sale.totalAmount),
        paid: money(sale.paidAmount),
        date: sale.saleDate,
        cancelled: sale.status === "CANCELLED",
      })),
      lines: valued.map((line) => ({
        id: line.id,
        item: line.product.name,
        sku: line.product.sku,
        unit: line.imei ? { id: line.imei.id, imei1: line.imei.imei1 } : null,
        quantity: line.quantity,
        returned: line.returnedQty,
        billed: line.billedQty,
        stillOut: stillOut(line),
        agreedPrice: line.agreedPrice,
      })),
    }
  })
  const open = list.filter((row) => row.status === "OPEN")
  return {
    canAct: mayAct,
    showCost,
    summary: {
      openCount: open.length,
      dealers: new Set(open.map((row) => row.dealer.id)).size,
      units: open.reduce((sum, row) => sum + row.out.units, 0),
      atAgreed: open.reduce((sum, row) => sum + row.out.atAgreed, 0),
      atCost: showCost ? open.reduce((sum, row) => sum + (row.out.atCost ?? 0), 0) : null,
      overdue: open.filter((row) => row.overdue).length,
      billedUnpaid: list.reduce((sum, row) => sum + row.money.owed, 0),
    },
    list,
  }
}
