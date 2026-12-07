"use server"

import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { requireUser } from "@/lib/session"
import { canReachBranch, OTHER_SHOP, resolveWritableShopId } from "@/lib/branch-scope"
import { canSeeAllBranches, canSendToSupplier } from "@/lib/rbac"
import { ConflictError, shiftStock } from "@/lib/concurrency"
import { shopError } from "@/lib/shop-speak"
import { isOpeningStockSupplierName } from "@/lib/upload-purchase"
import { backfillSupplierReturnLines, moneyEffectWords } from "@/lib/supplier-returns"
import { bookCameBack, sortComingBack } from "@/lib/unit-comeback"
import { cleanUnitCode, defaultIdentityFor, unitCodeProblem, unitIdentityColumns } from "@/lib/unit-identity"
import { readUnitCodes, replacementBillPlan, REPLACEMENT_SOURCE } from "@/lib/supplier-replacement"
import { formatCurrency, generateDocNumber, money } from "@/lib/utils"

const NOT_ALLOWED =
  "Receiving a replacement from a supplier is for the Vault Manager, the shop Manager, the CEO or the main admin."

/** The most new lines and numbers one replacement takes. */
const MAX_LINES = 30
const MAX_UNITS = 300

export type WaitingReturn = {
  id: string
  reference: string
  sentAt: string
  supplierId: string
  supplierName: string
  shop: string
  item: string
  productId: string
  imei: string
  cost: number
  moneyEffect: string
  effectWords: string
}

/**
 * Units sent back to a supplier that are still waiting for the supplier's
 * replacement, for the shops this person may see, newest first.
 */
export async function getWaitingReplacements() {
  const user = await requireUser()
  if (!canSendToSupplier(user.role)) return { allowed: false as const, rows: [] as WaitingReturn[] }
  await backfillSupplierReturnLines()
  const allShops = await canSeeAllBranches(user.role)
  const lines = await prisma.supplierReturnLine.findMany({
    where: {
      replacedAt: null,
      imei: { status: "RETURNED_TO_SUPPLIER" },
      ...(allShops ? {} : { branchId: user.branchId ?? "__none__" }),
    },
    include: {
      supplier: { select: { name: true } },
      branch: { select: { name: true } },
      product: { select: { name: true, storage: true } },
      imei: { select: { imei1: true } },
    },
    orderBy: { sentAt: "desc" },
    take: 1000,
  })
  const rows: WaitingReturn[] = lines
    .filter((line) => !isOpeningStockSupplierName(line.supplier.name))
    .map((line) => ({
      id: line.id,
      reference: line.reference,
      sentAt: line.sentAt.toISOString(),
      supplierId: line.supplierId,
      supplierName: line.supplier.name,
      shop: line.branch.name,
      item: [line.product.name, line.product.storage].filter(Boolean).join(" "),
      productId: line.productId,
      imei: line.imei.imei1,
      cost: money(line.cost),
      moneyEffect: line.moneyEffect,
      effectWords: moneyEffectWords(line.moneyEffect),
    }))
  return { allowed: true as const, rows }
}

export type ReplacementPayload = {
  supplierId: string
  /** SupplierReturnLine ids being replaced. */
  returnIds: string[]
  /** The shop the new goods go to. */
  branchId: string
  /** What the supplier charges on top of the goods returned. 0 when free. */
  extraCharge: number
  lines: Array<{ productId: string; codes?: string; quantity?: number }>
  note?: string
}

/**
 * Receive a replacement: the supplier's new goods for units we sent back.
 *
 * The new goods come in on their own bill (RPL-…) worth what was returned plus
 * any extra charge, so the supplier's account ends up owing exactly the extra
 * (see replacementBillPlan). The returned units are marked replaced, so they
 * are not replaced twice and their send-back can no longer be undone.
 */
export async function receiveReplacement(payload: ReplacementPayload) {
  const user = await requireUser()
  if (!canSendToSupplier(user.role)) return { error: NOT_ALLOWED }

  const shopGate = await resolveWritableShopId(user, payload.branchId)
  if ("error" in shopGate) return { error: shopGate.error }
  const shop = await prisma.branch.findFirst({ where: { id: shopGate.shopId, isActive: true }, select: { id: true, name: true } })
  if (!shop) return { error: "That shop is not open. Pick an open shop." }

  const extraCharge = Number(payload.extraCharge || 0)
  if (!Number.isFinite(extraCharge) || extraCharge < 0) return { error: "The extra charge is a number, 0 or more. Type 0 when the replacement is free." }
  const note = String(payload.note || "").trim().slice(0, 500)

  // What was sent back and is being replaced now.
  const returnIds = [...new Set(payload.returnIds || [])]
  if (!returnIds.length) return { error: "Tick the units sent back that this replacement is for." }
  const returned = await prisma.supplierReturnLine.findMany({
    where: { id: { in: returnIds } },
    include: { supplier: { select: { id: true, name: true } }, imei: { select: { imei1: true, status: true } } },
  })
  if (returned.length !== returnIds.length) return { error: "Some of the ticked units are no longer on the list. Refresh and tick them again." }
  for (const line of returned) {
    if (line.supplierId !== payload.supplierId) return { error: "Every unit on one replacement must have gone back to the same supplier." }
    if (line.replacedAt) return { error: `${line.imei.imei1} was already replaced on ${line.replacementRef}. Refresh to see it.` }
    if (line.imei.status !== "RETURNED_TO_SUPPLIER") {
      return { error: `${line.imei.imei1} is back in the shop already, so it is not waiting for a replacement.` }
    }
    if (!(await canReachBranch(user, line.branchId))) return { error: OTHER_SHOP }
  }
  const supplier = returned[0].supplier
  if (isOpeningStockSupplierName(supplier.name)) {
    return { error: "These units went back under Opening stock, not a real supplier. Pick the units of a real supplier." }
  }

  // The new goods.
  const rawLines = (payload.lines || []).filter((line) => line.productId)
  if (!rawLines.length) return { error: "Add the new goods the supplier sent: pick the item, then its IMEIs, serials or quantity." }
  if (rawLines.length > MAX_LINES) return { error: `Put up to ${MAX_LINES} lines on one replacement.` }
  const products = await prisma.product.findMany({
    where: { id: { in: [...new Set(rawLines.map((line) => line.productId))] }, isActive: true },
    select: { id: true, name: true, tracking: true, tracksExpiry: true, costPrice: true },
  })
  const productById = new Map(products.map((row) => [row.id, row]))
  const seen = new Set<string>()
  const lines: Array<{ productId: string; name: string; tracked: boolean; kind: "IMEI" | "SERIAL"; codes: string[]; quantity: number; listCost: number }> = []
  for (const [index, raw] of rawLines.entries()) {
    const product = productById.get(raw.productId)
    const label = `Line ${index + 1}`
    if (!product) return { error: `${label}: that item is no longer on the list. Pick it again.` }
    if (product.tracksExpiry) return { error: `${label}: ${product.name} tracks expiry. Receive it on Upload stock with its batch and expiry.` }
    const tracked = product.tracking !== "NONE"
    const kind = defaultIdentityFor(product.tracking)
    if (tracked) {
      const codes = readUnitCodes(String(raw.codes || "")).map(cleanUnitCode)
      if (!codes.length) return { error: `${label}: type or scan the ${kind === "SERIAL" ? "serial number" : "IMEI"} of each ${product.name}.` }
      for (const code of codes) {
        const problem = unitCodeProblem(kind, code)
        if (problem) return { error: `${label}: ${problem}` }
        if (seen.has(code)) return { error: `${code} is typed more than once. Each unit has its own number.` }
        seen.add(code)
      }
      lines.push({ productId: product.id, name: product.name, tracked, kind, codes, quantity: codes.length, listCost: money(product.costPrice) })
    } else {
      const quantity = Number(raw.quantity || 0)
      if (!Number.isInteger(quantity) || quantity < 1) return { error: `${label}: type how many ${product.name} came, a whole number.` }
      lines.push({ productId: product.id, name: product.name, tracked, kind, codes: [], quantity, listCost: money(product.costPrice) })
    }
  }
  if (lines.reduce((sum, line) => sum + line.quantity, 0) > MAX_UNITS) {
    return { error: `Put up to ${MAX_UNITS} units on one replacement. Split a bigger one in two.` }
  }

  // A number still in a shop cannot come in twice. One that left (the same
  // phone repaired and sent back by the supplier, say) comes in on its own record.
  const { back, held } = await sortComingBack(prisma, [...seen])
  if (held.size) {
    const reasons = [...new Set(held.values())]
    return { error: reasons.slice(0, 3).join(" ") + (reasons.length > 3 ? ` And ${reasons.length - 3} more.` : "") + " Nothing was saved." }
  }
  const backUnits = new Set([...back.values()].map((unit) => unit.id))
  if (backUnits.size !== [...seen].filter((code) => back.has(code)).length) {
    return { error: "Two of the numbers typed are the same phone (its IMEI 1 and IMEI 2). Type each unit once." }
  }

  const plan = replacementBillPlan({
    returned: returned.map((line) => ({ cost: money(line.cost), moneyEffect: line.moneyEffect })),
    lines: lines.map((line) => ({ quantity: line.quantity, listCost: line.listCost })),
    extraCharge,
  })
  const invoiceNumber = generateDocNumber("RPL")
  const returnedList = returned.map((line) => line.imei.imei1)
  const forWhat = `Replacement from ${supplier.name} for ${returned.length} unit${returned.length === 1 ? "" : "s"} sent back (${[...new Set(returned.map((line) => line.reference))].join(", ")})`

  let purchaseId = ""
  try {
    await prisma.$transaction(
      async (tx) => {
        const claimed = await tx.supplierReturnLine.updateMany({
          where: { id: { in: returnIds }, replacedAt: null },
          data: { replacedAt: new Date(), replacementRef: invoiceNumber },
        })
        if (claimed.count !== returnIds.length) {
          throw new ConflictError("Someone else booked a replacement for some of these units just now. Refresh to see it.")
        }

        const owed = plan.owedOnBill
        const po = await tx.purchase.create({
          data: {
            invoiceNumber,
            supplierId: supplier.id,
            branchId: shop.id,
            userId: user.id,
            status: "RECEIVED",
            totalAmount: plan.billTotal.toFixed(2),
            paidAmount: "0",
            returnedAmount: plan.settledByReturn.toFixed(2),
            paymentMethod: owed > 0.005 ? "UNPAID" : null,
            source: REPLACEMENT_SOURCE,
            receivedDate: new Date(),
            notes: [
              `${forWhat}: ${returnedList.join(", ")}.`,
              `Goods sent back worth ${formatCurrency(plan.returnedValue)}${plan.extraCharge > 0 ? `, extra charge ${formatCurrency(plan.extraCharge)}` : ", no extra charge"}.`,
              plan.credited > 0
                ? `The ${formatCurrency(plan.credited)} that came off what we owe when they went back is owed again for these goods.`
                : null,
              plan.settledByReturn > 0
                ? `${formatCurrency(plan.settledByReturn)} is settled by goods sent back that were never owed (opening stock or no cost).`
                : null,
              owed > 0.005 ? `This bill adds ${formatCurrency(owed)} to what we owe ${supplier.name}.` : "Nothing is owed on this bill.",
              note || null,
            ]
              .filter(Boolean)
              .join(" "),
          },
        })
        purchaseId = po.id

        for (const [index, line] of lines.entries()) {
          await tx.purchaseItem.create({
            data: {
              purchaseId: po.id,
              productId: line.productId,
              quantity: line.quantity,
              receivedQty: line.quantity,
              costPrice: plan.unitCosts[index].toFixed(2),
              totalAmount: plan.lineTotals[index].toFixed(2),
            },
          })
          await shiftStock(tx, {
            productId: line.productId,
            branchId: shop.id,
            delta: line.quantity,
            move: { kind: "RECEIVED", reference: invoiceNumber, userId: user.id },
          })
          if (!line.tracked) continue
          const unitNote = `Replacement · ${invoiceNumber} · for ${returnedList.join(", ")}`
          const comingBack = new Map(line.codes.filter((code) => back.has(code)).map((code) => [back.get(code)!.id, back.get(code)!]))
          for (const unit of comingBack.values()) {
            await bookCameBack(tx, unit, {
              data: { productId: line.productId, branchId: shop.id, supplierId: supplier.id, purchaseId: po.id, status: "IN_STOCK", notes: unitNote },
              reference: invoiceNumber,
              userId: user.id,
            })
          }
          const fresh = line.codes.filter((code) => !back.has(code))
          if (fresh.length) {
            await tx.imeiRecord.createMany({
              data: fresh.map((code) => ({
                ...unitIdentityColumns({ kind: line.kind, imei1: code }),
                productId: line.productId,
                branchId: shop.id,
                supplierId: supplier.id,
                purchaseId: po.id,
                status: "IN_STOCK" as const,
                notes: unitNote,
              })),
            })
          }
        }

        await tx.auditLog.create({
          data: {
            userId: user.id,
            action: "CREATE",
            entityType: "Purchase",
            entityId: invoiceNumber,
            newValue: JSON.stringify({
              kind: "Supplier replacement",
              supplier: supplier.name,
              replaces: returned.map((line) => ({ reference: line.reference, unit: line.imei.imei1, cost: money(line.cost), moneyEffect: line.moneyEffect })),
              received: lines.map((line, index) => ({ item: line.name, quantity: line.quantity, units: line.codes, unitCost: plan.unitCosts[index] })),
              returnedValue: plan.returnedValue,
              extraCharge: plan.extraCharge,
              billTotal: plan.billTotal,
              owedOnBill: plan.owedOnBill,
              note: `${forWhat}. ${invoiceNumber} adds ${formatCurrency(plan.owedOnBill)} to what we owe.`,
            }),
            branchId: shop.id,
          },
        })
      },
      { timeout: 120_000, maxWait: 20_000 }
    )
  } catch (error) {
    return { error: shopError(error, "Could not book this replacement. Nothing was saved.") }
  }

  for (const path of ["/purchases", "/purchases/replacement", "/purchases/returns-history", "/suppliers", "/inventory", "/imei", "/products", "/pos", "/reports", "/dashboard"]) {
    revalidatePath(path)
  }
  revalidatePath(`/suppliers/${supplier.id}`)
  const units = lines.reduce((sum, line) => sum + line.quantity, 0)
  return {
    success: true,
    invoiceNumber,
    purchaseId,
    message:
      `${units} ${units === 1 ? "unit" : "units"} from ${supplier.name} on the shelf at ${shop.name} (${invoiceNumber}). ` +
      (plan.extraCharge > 0 ? `${formatCurrency(plan.extraCharge)} extra is now owed.` : "No extra is owed."),
  }
}
