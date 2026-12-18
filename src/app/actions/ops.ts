"use server"

import { revalidatePath } from "next/cache"
import { edition } from "@/lib/edition"
import {
  FaultClass,
  PaymentMethod,
  ProductCondition,
  RepairStatus,
  ReturnOutcome,
  ReturnReason,
  type Prisma,
} from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { mayDecideTransfer, transferDeciders } from "@/lib/transfer-rights"
import { requireUser } from "@/lib/session"
import { writeAudit } from "@/lib/audit"
import { canApprove, canChangeCost, canManageFinance, canSeeAllBranches, canSendToSupplier, isShopOwner, scopedBranchId } from "@/lib/rbac"
import { can } from "@/lib/permissions"
import { reservedPiecesOnTransfer } from "@/lib/transfer-reserve"
import { formatCurrency, generateDocNumber, money } from "@/lib/utils"
import { shopError } from "@/lib/shop-speak"
import { canReachBranch, OTHER_SHOP, resolveWritableShopId, viewBranchFilter } from "@/lib/branch-scope"
import { ConflictError, claimImei, claimImeis, drawStock, recordMovement, returnStock, shiftCustomerBalance } from "@/lib/concurrency"
import { warrantyState } from "@/lib/warranty"
import { statusLabel } from "@/lib/status"
import { cell, readTableFile } from "@/lib/table-file"
import { bucketImeiStatus, buildBillTrace, type SupplierBillTrace } from "@/lib/supplier-trace"
import { earlierReturnMoney, imeiReturnLimits, overLimit, refundSplit, returnedSoFar, returnQtyOf, returnValueLimit, saleReturnRoom } from "@/lib/return-limits"
import { watBounds, watDayKey } from "@/lib/lagos-day"
import { getAppSettings } from "@/lib/settings"
import { healOpeningStockBills } from "@/lib/opening-stock-money"
import { isOpeningStockPurchase, payablePurchaseWhere, purchaseBalance, SUPPLIER_PAYMENT_NOTE } from "@/lib/purchase-money"
import { isSupplierReturnableStatus, supplierReturnMoneyPlan } from "@/lib/vendor-return"
import { backfillSupplierReturnLines, recordSupplierReturnLine } from "@/lib/supplier-returns"
import { assertCashAvailable } from "@/lib/shop-cash"
import { resolveSupplierPayChannel } from "@/lib/supplier-pay"
import { lineValueAfterOrderDiscount, shopPayChannel } from "@/lib/sale-money"
import { parseShopCondition, shopConditionLabel } from "@/lib/conditions"
import { normalizeStorage } from "@/lib/item-specs"
import { makeOpeningSku } from "@/lib/opening-stock"
import { unitCodeProblem, unitIdentityColumns, type UnitIdentityKind } from "@/lib/unit-identity"
import { bookCameBack, sortComingBack } from "@/lib/unit-comeback"

function parseImeis(raw: string) {
  return [...new Set(raw.split(/[\s,;]+/).map((item) => item.trim()).filter((item) => item.length >= 14))]
}

/** IMEIs or serials, one unit each. Serial-only items (tablets, laptops) have short numbers. */
function parseUnitCodes(raw: string, tracking: string) {
  if (tracking !== "SERIAL") return parseImeis(raw)
  return [...new Set(raw.split(/[\s,;]+/).map((item) => item.trim()).filter((item) => item.length >= 4))]
}

/**
 * Numbers typed or scanned at the receiving shop. Unlike a transfer's notes
 * they carry no "IMEIs:" label, so they must not go through parseTransferIds:
 * once that stopped reading unlabelled text, every scanned phone list read as
 * empty and no transfer with phones could be accepted.
 */
function parseScannedCodes(raw: string) {
  return [...new Set(raw.split(/[\s,;]+/).map((item) => item.trim()).filter((item) => item.length >= 4))]
}

/** The numbers on one labelled line of a transfer's notes, such as "Arrived: a,b". */
function parseLabelledIds(raw: string, label: string) {
  const line = raw.split("\n").find((row) => row.startsWith(`${label}:`))
  return line ? parseScannedCodes(line.slice(label.length + 1)) : []
}

function parseTransferIds(raw: string) {
  const match = raw.match(/IMEIs:\s*(.+)/i)
  if (!match) return []
  const list = match[1]
  return [...new Set(list.split(/[\s,;]+/).map((item) => item.trim()).filter((item) => item.length >= 4 && !item.includes(":")))]
}

/** IMEIs on transfers still waiting for the other shop to accept or reject. */
export async function reservedTransferImeiSet(branchId?: string) {
  // Exported from a server-actions file, so callable on its own: signed in only.
  await requireUser()
  const rows = await prisma.stockTransfer.findMany({
    where: {
      status: "PENDING",
      ...(branchId ? { fromBranchId: branchId } : {}),
    },
    select: { notes: true },
  })
  return new Set(rows.flatMap((row) => parseTransferIds(row.notes ?? "")))
}

/** Shop devices on a Swap Deal still waiting for approval. Stock has not left yet. */
export async function reservedSwapImeiSet(branchId?: string) {
  await requireUser()
  const rows = await prisma.swap.findMany({
    where: {
      status: "PENDING",
      ...(branchId ? { branchId } : {}),
      newImeiId: { not: null },
    },
    select: { newImei: { select: { imei1: true, serialNumber: true } } },
  })
  const ids = new Set<string>()
  for (const row of rows) {
    if (row.newImei?.imei1) ids.add(row.newImei.imei1)
    if (row.newImei?.serialNumber) ids.add(row.newImei.serialNumber)
  }
  return ids
}

function cleanDeviceId(raw: string) {
  return String(raw || "").replace(/[\s-]/g, "").trim()
}

function looksLikeImei(value: string) {
  return /^\d{14,17}$/.test(value)
}

function refreshOps() {
  for (const path of [
    "/purchases",
    "/swaps",
    "/returns",
    "/transfers",
    "/repairs",
    "/imei",
    "/inventory",
    "/approvals",
    "/sales",
    "/customers",
    "/finance",
    "/reconciliation",
    "/audit",
    "/staff",
    "/suppliers",
    "/profits",
    "/reports",
    "/dashboard",
    "/audit/books",
  ]) {
    revalidatePath(path)
  }
  revalidatePath("/purchases", "layout")
  revalidatePath("/imei", "layout")
}

async function notify(userId: string, title: string, message: string, actionUrl: string, type: "APPROVAL_REQUEST" | "TRANSFER" | "RETURN" | "SYSTEM" = "SYSTEM") {
  await prisma.notification.create({
    data: { userId, type, title, message, actionUrl },
  })
}

async function attachImeisToPurchases() {
  const orphanCount = await prisma.imeiRecord.count({
    where: { purchaseId: null, notes: { not: null } },
  })
  if (orphanCount === 0) return
  const bills = await prisma.purchase.findMany({
    select: {
      id: true,
      invoiceNumber: true,
      incomingLots: { select: { lotNumber: true } },
    },
  })
  for (const bill of bills) {
    const needles = [bill.invoiceNumber, ...bill.incomingLots.map((lot) => lot.lotNumber)].filter(Boolean)
    if (!needles.length) continue
    await prisma.imeiRecord.updateMany({
      where: {
        purchaseId: null,
        OR: needles.map((needle) => ({ notes: { contains: needle } })),
      },
      data: { purchaseId: bill.id },
    })
  }
}

function trackingOf(value: string | undefined): "IMEI" | "SERIAL" | "NONE" {
  if (value === "SERIAL") return "SERIAL"
  if (value === "NONE") return "NONE"
  return "IMEI"
}

async function accessorySoldSince(productId: string, branchId: string, since: Date) {
  const today = watBounds(watDayKey())
  const [all, todayRows] = await Promise.all([
    prisma.saleItem.aggregate({
      where: {
        productId,
        imeiId: null,
        sale: {
          branchId,
          status: "COMPLETED",
          saleDate: { gte: since },
        },
      },
      _sum: { quantity: true },
    }),
    prisma.saleItem.aggregate({
      where: {
        productId,
        imeiId: null,
        sale: {
          branchId,
          status: "COMPLETED",
          saleDate: { gte: today.start, lt: today.end },
        },
      },
      _sum: { quantity: true },
    }),
  ])
  return {
    soldQty: all._sum.quantity ?? 0,
    soldToday: todayRows._sum.quantity ?? 0,
  }
}

const purchaseInclude = {
  supplier: true,
  branch: true,
  user: { select: { id: true, name: true, email: true, role: true, branchId: true } },
  items: { include: { product: true } },
  incomingLots: { select: { id: true, lotNumber: true, status: true, createdAt: true } },
  openingStock: { select: { id: true } },
  imeiRecords: {
    include: {
      branch: true,
      customer: true,
      sale: { select: { id: true, invoiceNumber: true, saleDate: true, status: true } },
      product: { select: { id: true, name: true, storage: true, color: true, condition: true, costPrice: true } },
    },
    orderBy: { createdAt: "asc" as const },
  },
}

function purchaseSearchWhere(q: string) {
  return {
    OR: [
      { invoiceNumber: { contains: q, mode: "insensitive" as const } },
      { originCity: { contains: q, mode: "insensitive" as const } },
      { originCountry: { contains: q, mode: "insensitive" as const } },
      { notes: { contains: q, mode: "insensitive" as const } },
      { supplier: { name: { contains: q, mode: "insensitive" as const } } },
      { items: { some: { product: { OR: [{ name: { contains: q, mode: "insensitive" as const } }, { sku: { contains: q, mode: "insensitive" as const } }] } } } },
      {
        imeiRecords: {
          some: {
            OR: [
              { imei1: { contains: q, mode: "insensitive" as const } },
              { imei2: { contains: q, mode: "insensitive" as const } },
              { serialNumber: { contains: q, mode: "insensitive" as const } },
            ],
          },
        },
      },
    ],
  }
}

export async function getPurchases(search?: string) {
  const user = await requireUser()
  const branchId = await viewBranchFilter(user)
  await healOpeningStockBills()
  await attachImeisToPurchases()
  const q = search?.trim() ?? ""
  const purchases = await prisma.purchase.findMany({
    where: {
      ...(branchId ? { branchId } : {}),
      ...(q.length >= 2 ? purchaseSearchWhere(q) : {}),
    },
    include: purchaseInclude,
    orderBy: { createdAt: "desc" },
  })

  const traces = await Promise.all(
    purchases.map(async (purchase) => {
      const item = purchase.items[0]
      const tracking = trackingOf(item?.product.tracking)
      const accessory =
        tracking === "NONE" && item
          ? {
              receivedQty: item.receivedQty,
              ...(await accessorySoldSince(item.productId, purchase.branchId, purchase.createdAt)),
            }
          : undefined
      const trace = buildBillTrace(
        item?.quantity ?? 0,
        tracking,
        purchase.imeiRecords.map((row) => ({ status: row.status, saleDate: row.sale?.saleDate ?? null })),
        accessory
      )
      return { ...purchase, trace }
    })
  )
  return traces
}

export async function getPurchase(id: string) {
  const user = await requireUser()
  await healOpeningStockBills()
  await attachImeisToPurchases()
  const purchase = await prisma.purchase.findUnique({
    where: { id },
    include: { ...purchaseInclude, incomingLots: true },
  })
  if (!purchase) return null
  // A supplier bill carries cost prices and the IMEIs it landed. It stays with
  // the shop that ordered it.
  if (!(await canReachBranch(user, purchase.branchId))) return null
  const item = purchase.items[0]
  // A bill can carry several items (an Upload stock carton often does). The
  // counts used to read the first line only, so a bill of 5 iPhones and 3
  // other phones said "5 on the bill" beside "8 scanned".
  const trackedLines = purchase.items.filter((line) => trackingOf(line.product.tracking) !== "NONE")
  const onlyPieces = trackedLines.length === 0
  const tracking = onlyPieces ? "NONE" : trackingOf(trackedLines[0].product.tracking)
  const accessory =
    onlyPieces && item && purchase.items.length === 1
      ? {
          receivedQty: item.receivedQty,
          ...(await accessorySoldSince(item.productId, purchase.branchId, purchase.createdAt)),
        }
      : onlyPieces
        ? {
            receivedQty: purchase.items.reduce((sum, line) => sum + line.receivedQty, 0),
            soldQty: 0,
          }
        : undefined
  const trace: SupplierBillTrace = buildBillTrace(
    onlyPieces
      ? purchase.items.reduce((sum, line) => sum + line.quantity, 0)
      : trackedLines.reduce((sum, line) => sum + line.quantity, 0),
    tracking,
    purchase.imeiRecords.map((row) => ({ status: row.status, saleDate: row.sale?.saleDate ?? null })),
    accessory
  )

  // What is on the bill, line by line, and where each line's units are now.
  const unitsByProduct = new Map<string, typeof purchase.imeiRecords>()
  for (const unit of purchase.imeiRecords) {
    const list = unitsByProduct.get(unit.productId) ?? []
    list.push(unit)
    unitsByProduct.set(unit.productId, list)
  }
  const lines = purchase.items.map((line) => {
    const units = unitsByProduct.get(line.productId) ?? []
    const tracked = trackingOf(line.product.tracking) !== "NONE"
    return {
      id: line.id,
      productId: line.productId,
      name: line.product.name,
      storage: line.product.storage,
      color: line.product.color,
      condition: line.product.condition,
      tracked,
      quantity: line.quantity,
      receivedQty: line.receivedQty,
      unitCost: money(line.costPrice),
      lineTotal: money(line.totalAmount) || money(line.costPrice) * line.quantity,
      scanned: units.length,
      inShop: units.filter((unit) => bucketImeiStatus(unit.status) === "inShop").length,
      sold: units.filter((unit) => unit.status === "SOLD").length,
    }
  })
  // Each unit's cost is its line's cost on this bill; a unit whose item has
  // no line here falls back to the item's cost on the price list.
  const costByProduct = new Map(lines.map((line) => [line.productId, line.unitCost]))
  const unitCost = (unit: (typeof purchase.imeiRecords)[number]) =>
    costByProduct.get(unit.productId) ?? money(unit.product.costPrice)

  return {
    ...purchase,
    trace,
    lines,
    imeiRecords: purchase.imeiRecords.map((unit) => ({ ...unit, unitCost: unitCost(unit) })),
  }
}

export async function createPurchase(formData: FormData) {
  const user = await requireUser()
  const supplierId = String(formData.get("supplierId"))
  const shopGate = await resolveWritableShopId(user, String(formData.get("branchId") || user.branchId || ""))
  if ("error" in shopGate) return { error: shopGate.error }
  const branchId = shopGate.shopId
  const productId = String(formData.get("productId"))
  const quantity = Number(formData.get("quantity") || 0)
  const costPrice = Number(formData.get("costPrice") || 0)
  if (!supplierId || !productId || quantity < 1) return { error: "Fill the form for the goods you are expecting." }

  const supplier = await prisma.supplier.findUnique({ where: { id: supplierId } })
  if (!supplier) return { error: "Pick a supplier from the list." }
  if (supplier.kind === "NEIGHBOR") {
    return { error: "Goods from a neighbouring shop are already in your hands. Put them on Upload stock, Supplier bill, with that shop as the supplier." }
  }

  const originCountry = String(formData.get("originCountry") || "").trim() || supplier.country
  const originCity = String(formData.get("originCity") || "").trim() || supplier.city
  const expectedRaw = String(formData.get("expectedDate") || "").trim()
  const expectedDate = expectedRaw ? new Date(`${expectedRaw}T12:00:00`) : null

  const purchase = await prisma.purchase.create({
    data: {
      invoiceNumber: generateDocNumber("PO"),
      supplierId,
      branchId,
      userId: user.id,
      status: "ORDERED",
      totalAmount: (quantity * costPrice).toFixed(2),
      notes: String(formData.get("notes") || "") || null,
      originCountry,
      originCity,
      expectedDate,
      items: {
        create: {
          productId,
          quantity,
          costPrice: costPrice.toFixed(2),
          totalAmount: (quantity * costPrice).toFixed(2),
        },
      },
    },
  })
  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "CREATE",
      entityType: "Purchase",
      entityId: purchase.invoiceNumber,
      newValue: JSON.stringify({ quantity, costPrice }),
      branchId,
    },
  })
  refreshOps()
  return { success: true, id: purchase.id, redirectTo: `/purchases/${purchase.id}` }
}

export async function receivePurchaseImeis(formData: FormData) {
  const user = await requireUser()
  if (!(await can(user.role, "action.intake"))) return { error: "You are not allowed to receive supplier goods. Ask the main admin." }
  const id = String(formData.get("id"))
  const purchase = await prisma.purchase.findUnique({
    where: { id },
    include: { items: { include: { product: true } }, supplier: true },
  })
  if (!purchase) return { error: "We could not find that supplier bill." }
  if (!(await canReachBranch(user, purchase.branchId))) return { error: OTHER_SHOP }
  if (purchase.status === "RECEIVED") return { error: "These goods have already been received and the bill is closed." }

  const item = purchase.items[0]
  if (!item) return { error: "That supplier bill has no items on it." }

  const costRaw = String(formData.get("costPrice") ?? "").trim()
  const unitCost = costRaw === "" ? money(item.costPrice) : Number(costRaw)
  if (!Number.isFinite(unitCost) || unitCost < 0) {
    return { error: "Enter a valid unit cost from the supplier paper before you receive." }
  }
  const costNote = String(formData.get("costNote") || "").trim()
  if (unitCost !== money(item.product.costPrice) && !costNote) {
    return { error: "The unit cost differs from the price list. Write a short note before you receive." }
  }

  async function applyCost(tx: Prisma.TransactionClient) {
    const next = unitCost.toFixed(2)
    const previous = money(item!.product.costPrice)
    if (previous !== unitCost) {
      await tx.product.update({ where: { id: item!.productId }, data: { costPrice: next } })
      await tx.priceHistory.create({
        data: {
          productId: item!.productId,
          oldPrice: previous.toFixed(2),
          newPrice: next,
          priceType: "COST_PRICE",
          reason: costNote || `Checked on receive ${purchase!.invoiceNumber}`,
          changedBy: user.id,
        },
      })
    }
    const lineTotal = (unitCost * item!.quantity).toFixed(2)
    await tx.purchaseItem.update({
      where: { id: item!.id },
      data: { costPrice: next, totalAmount: lineTotal },
    })
    await tx.purchase.update({
      where: { id: purchase!.id },
      data: { totalAmount: lineTotal },
    })
  }

  const settings = await getAppSettings()
  if (settings.dualControlIncoming) {
    return {
      error:
        "A second person must say yes before goods enter the shop. Book this bill as Coming, then use Preview and receive on Goods on the way.",
    }
  }

  const serialOnly = item.product.tracking === "SERIAL"
  const imeis = parseUnitCodes(String(formData.get("imeis") || ""), item.product.tracking)
  const remaining = item.quantity - item.receivedQty

  if (imeis.length === 0) {
    if (remaining < 1) return { error: "There is nothing left to receive on this bill." }
    try {
      await prisma.$transaction(async (tx) => {
        // Only book in against the count this screen was showing. Two people
        // receiving the same shipment used to add the goods to stock twice.
        const booked = await tx.purchaseItem.updateMany({
          where: { id: item.id, receivedQty: item.receivedQty },
          data: { receivedQty: item.quantity },
        })
        if (booked.count !== 1) {
          throw new ConflictError(`${purchase.invoiceNumber} was already received by someone else. Refresh to see it.`)
        }
        await applyCost(tx)
        await tx.purchase.update({
          where: { id },
          data: { status: "RECEIVED", receivedDate: new Date() },
        })
        await returnStock(tx, {
          productId: item.productId,
          branchId: purchase.branchId,
          quantity: remaining,
          move: { kind: "RECEIVED", reference: purchase.invoiceNumber, userId: user.id },
        })
      })
    } catch (error) {
      return { error: shopError(error, "Could not receive this shipment.") }
    }
    refreshOps()
    revalidatePath("/products")
    return { success: true }
  }

  const numberWord = serialOnly ? "serials" : "IMEIs"
  if (imeis.length > remaining) {
    return { error: `Only ${remaining} units are still expected. You pasted ${imeis.length} ${numberWord}.` }
  }

  // A phone that left the shop and came back on this shipment comes in on its
  // own record; one still in a shop is refused.
  const { back: cameBack, held } = await sortComingBack(prisma, imeis)
  if (held.size) {
    return { error: `Already in the shop: ${[...new Set(held.values())].join(" ")}` }
  }
  if (new Set([...cameBack.values()].map((unit) => unit.id)).size < cameBack.size) {
    return { error: "Two of the numbers you scanned belong to one phone (its IMEI 1 and IMEI 2). Scan one number per phone." }
  }

  const receivedQty = item.receivedQty + imeis.length
  const done = receivedQty >= item.quantity

  try {
  await prisma.$transaction(async (tx) => {
    // Claim the line against the count this screen was showing, before creating
    // anything. A second receive on the same shipment now stops here instead of
    // booking the same phones in twice.
    const booked = await tx.purchaseItem.updateMany({
      where: { id: item.id, receivedQty: item.receivedQty },
      data: { receivedQty },
    })
    if (booked.count !== 1) {
      throw new ConflictError(`${purchase.invoiceNumber} was received by someone else while you were scanning. Refresh and scan what is left.`)
    }
    for (const imei1 of imeis) {
      const back = cameBack.get(imei1)
      if (back) {
        await bookCameBack(tx, back, {
          data: {
            productId: item.productId,
            supplierId: purchase.supplierId,
            branchId: purchase.branchId,
            purchaseId: purchase.id,
            status: "IN_STOCK",
            notes: `Came back · Received on ${purchase.invoiceNumber}`,
          },
          reference: purchase.invoiceNumber,
          userId: user.id,
        })
        continue
      }
      await tx.imeiRecord.create({
        data: {
          imei1,
          serialNumber: serialOnly ? imei1 : null,
          productId: item.productId,
          supplierId: purchase.supplierId,
          branchId: purchase.branchId,
          purchaseId: purchase.id,
          status: "IN_STOCK",
          notes: `Received on ${purchase.invoiceNumber}`,
        },
      })
    }
    await applyCost(tx)
    await tx.purchase.update({
      where: { id },
      data: {
        status: done ? "RECEIVED" : "PARTIAL_RECEIVED",
        receivedDate: done ? new Date() : purchase.receivedDate,
      },
    })
    await returnStock(tx, {
      productId: item.productId,
      branchId: purchase.branchId,
      quantity: imeis.length,
      move: { kind: "RECEIVED", reference: purchase.invoiceNumber, userId: user.id },
    })
    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "IMPORT",
        entityType: "Purchase",
        entityId: purchase.invoiceNumber,
        newValue: JSON.stringify({
          imeis,
          receivedQty,
          unitCost,
          status: done ? "RECEIVED" : "PARTIAL_RECEIVED",
        }),
        branchId: purchase.branchId,
      },
    })
    for (const imei1 of imeis) {
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "IMEIRecord",
          entityId: imei1,
          newValue: JSON.stringify({ status: "IN_STOCK", purchase: purchase.invoiceNumber }),
          branchId: purchase.branchId,
        },
      })
    }
  })
  } catch (error) {
    return { error: shopError(error, "Could not receive these phones. Check that no IMEI is already on the system.") }
  }

  refreshOps()
  revalidatePath("/products")
  return { success: true }
}

export async function payPurchase(formData: FormData) {
  const user = await requireUser()
  if (!(await canManageFinance(user.role))) return { error: "You are not allowed to pay suppliers. Ask accounts." }
  const id = String(formData.get("id") || "")
  const amount = Number(formData.get("amount") || 0)
  if (!id || amount <= 0) return { error: "Enter the amount sent to the supplier." }
  // Transfer or cash only, and a transfer names the bank it left from.
  const channel = await resolveSupplierPayChannel(user, String(formData.get("method") || ""), String(formData.get("bankAccountId") || ""))
  if ("error" in channel) return { error: channel.error }
  const method = channel.method

  await healOpeningStockBills()
  const purchase = await prisma.purchase.findUnique({
    where: { id },
    include: { supplier: true, openingStock: true },
  })
  if (!purchase) return { error: "We could not find that supplier bill." }
  if (!(await canReachBranch(user, purchase.branchId))) return { error: OTHER_SHOP }
  if (isOpeningStockPurchase(purchase)) {
    return { error: "Opening stock is the value the shop started with. It is not a bill to pay." }
  }
  const due = purchaseBalance(purchase).owed
  if (due <= 0) {
    const surplus = purchaseBalance(purchase).surplus
    if (surplus > 0) {
      return { error: "This house already owes us after phones were sent back. Do not pay more on this bill." }
    }
    return { error: "This supplier bill is already fully paid." }
  }
  const sent = Math.min(amount, due)
  // Cash comes out of the till, so it must be there, as for a shop bill. A
  // cash payment to a supplier used to be let through on an empty till and
  // left the till below zero.
  if (channel.account === "CASH") {
    const cashGate = await assertCashAvailable(purchase.branchId, sent)
    if (!cashGate.ok) return { error: cashGate.error }
  }
  const payRef = generateDocNumber("SPAY")

  try {
  await prisma.$transaction(async (tx) => {
    // The database adds the payment on, so two clerks paying the same supplier
    // invoice at once cannot overwrite each other and lose one of the payments.
    const paid = await tx.purchase.update({
      where: { id },
      data: {
        paidAmount: { increment: sent },
        paymentMethod: method,
      },
      select: { paidAmount: true, totalAmount: true, returnedAmount: true, shippingFee: true, invoiceNumber: true },
    })
    const remaining = purchaseBalance(paid).remaining
    if (money(paid.paidAmount) > remaining + 0.005) {
      throw new ConflictError(`${paid.invoiceNumber} was already paid while you were typing. Open it again to see what is still owed.`)
    }
    await tx.financeEntry.create({
      data: {
        branchId: purchase.branchId,
        account: channel.account,
        bankAccountId: channel.bankAccountId,
        type: "EXPENSE",
        amount: sent.toFixed(2),
        reference: payRef,
        description: `${SUPPLIER_PAYMENT_NOTE}${purchase.invoiceNumber} · ${purchase.supplier.name}`,
      },
    })
    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "CREATE",
        entityType: "Purchase",
        entityId: purchase.invoiceNumber,
        newValue: JSON.stringify({ payRef, sent, method, paidFrom: channel.from, goodsUnchanged: true }),
        branchId: purchase.branchId,
      },
    })
  })
  } catch (error) {
    return { error: shopError(error, "Could not record this supplier payment.") }
  }

  refreshOps()
  revalidatePath(`/purchases/${id}`)
  return { success: true }
}

/**
 * Pay a supplier on their account, the way a customer pays on theirs.
 *
 * The client: "enable the payment model here at the suppliers interface, just
 * the customer account." Staff type cash, bank, or both, once, on the
 * supplier's page; the money is spread over that shop's unpaid bills, oldest
 * first, so nobody has to open each bill and split the money by hand.
 *
 * Each bill gets the same money line Pay supplier writes on that bill (bill
 * number first in the description), so Money in and out, the till, the bank,
 * Check the books and Undo on the bill all treat it exactly as before. Never
 * more than is owed: a supplier is not paid ahead on this screen.
 */
export async function paySupplierAccount(formData: FormData) {
  const user = await requireUser()
  if (!(await canManageFinance(user.role))) return { error: "You are not allowed to pay suppliers. Ask accounts." }
  const supplierId = String(formData.get("supplierId") || "")
  const branchId = String(formData.get("branchId") || "")
  const cash = Math.max(0, Math.round(Number(formData.get("cashAmount") || 0)))
  const bank = Math.max(0, Math.round(Number(formData.get("bankAmount") || 0)))
  const bankAccountId = String(formData.get("bankAccountId") || "")
  const reference = String(formData.get("paymentReference") || "").trim().slice(0, 120)
  if (!supplierId) return { error: "Supplier missing. Open their page again." }
  if (!branchId) return { error: "Pick the shop whose bills this payment is for." }
  if (!Number.isFinite(cash) || !Number.isFinite(bank) || cash + bank <= 0) {
    return { error: "Type the cash paid, the bank transfer, or both." }
  }
  if (!(await canReachBranch(user, branchId))) return { error: OTHER_SHOP }

  // A transfer must name the bank it left, and that bank must be this shop's.
  let bankChannel: { bankAccountId: string | null; from: string } | null = null
  if (bank > 0) {
    const channel = await resolveSupplierPayChannel(user, "TRANSFER", bankAccountId)
    if ("error" in channel) return { error: channel.error }
    const owner = await prisma.bankAccount.findUnique({ where: { id: channel.bankAccountId! }, select: { branchId: true } })
    if (owner?.branchId !== branchId) return { error: "That bank account belongs to another shop. Pick one of this shop's banks." }
    bankChannel = { bankAccountId: channel.bankAccountId, from: channel.from }
  }

  await healOpeningStockBills()
  const supplier = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true, name: true } })
  if (!supplier) return { error: "We could not find that supplier." }
  const bills = (
    await prisma.purchase.findMany({
      where: { ...payablePurchaseWhere, supplierId, branchId },
      include: { openingStock: true },
      orderBy: { createdAt: "asc" },
    })
  )
    .filter((row) => !isOpeningStockPurchase(row))
    .map((row) => ({ row, owed: purchaseBalance(row).owed }))
    .filter((bill) => bill.owed > 0.005)
  const totalOwed = bills.reduce((sum, bill) => sum + bill.owed, 0)
  if (totalOwed <= 0.005) return { error: "Nothing is owed to this supplier at this shop. There is no bill to pay." }
  if (cash + bank > totalOwed + 0.005) {
    return {
      error: `That is more than we owe ${supplier.name} at this shop. We owe ${formatCurrency(totalOwed)}: type that or less.`,
    }
  }
  // Cash leaves this shop's till, so it must be there.
  if (cash > 0) {
    const cashGate = await assertCashAvailable(branchId, cash)
    if (!cashGate.ok) return { error: cashGate.error }
  }

  // Oldest bill first: bank money, then cash, each bill filled before the next.
  const pots: Array<{ account: "BANK" | "CASH"; left: number }> = [
    { account: "BANK", left: bank },
    { account: "CASH", left: cash },
  ]
  const slices: Array<{ bill: (typeof bills)[number]["row"]; account: "BANK" | "CASH"; amount: number }> = []
  for (const bill of bills) {
    let room = bill.owed
    for (const pot of pots) {
      if (room <= 0.005) break
      if (pot.left <= 0.005) continue
      const take = Math.min(room, pot.left)
      slices.push({ bill: bill.row, account: pot.account, amount: Math.round(take * 100) / 100 })
      room -= take
      pot.left -= take
    }
  }
  const payRef = generateDocNumber("SPAY")
  const billsPaid = [...new Set(slices.map((slice) => slice.bill.invoiceNumber))]

  try {
    await prisma.$transaction(async (tx) => {
      for (const slice of slices) {
        const paid = await tx.purchase.update({
          where: { id: slice.bill.id },
          data: { paidAmount: { increment: slice.amount }, paymentMethod: slice.account === "CASH" ? "CASH" : "TRANSFER" },
          select: { paidAmount: true, totalAmount: true, returnedAmount: true, shippingFee: true, invoiceNumber: true },
        })
        if (money(paid.paidAmount) > purchaseBalance(paid).remaining + 0.005) {
          throw new ConflictError(`${paid.invoiceNumber} was paid by someone else while you were typing. Open the supplier again to see what is still owed.`)
        }
        await tx.financeEntry.create({
          data: {
            branchId,
            account: slice.account,
            bankAccountId: slice.account === "BANK" ? bankChannel?.bankAccountId ?? null : null,
            type: "EXPENSE",
            amount: slice.amount.toFixed(2),
            reference: payRef,
            description: `${SUPPLIER_PAYMENT_NOTE}${slice.bill.invoiceNumber} · ${supplier.name}${reference ? ` · ${reference}` : ""}`,
          },
        })
      }
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "SupplierAccountPayment",
          entityId: payRef,
          newValue: JSON.stringify({
            supplier: supplier.name,
            cash,
            bank,
            paidFrom: [cash > 0 ? "cash" : null, bankChannel?.from ?? null].filter(Boolean),
            reference: reference || null,
            spread: slices.map((slice) => ({ bill: slice.bill.invoiceNumber, account: slice.account, amount: slice.amount })),
          }),
          branchId,
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not record this supplier payment.") }
  }

  refreshOps()
  revalidatePath("/suppliers")
  revalidatePath(`/suppliers/${supplierId}`)
  for (const id of new Set(slices.map((slice) => slice.bill.id))) revalidatePath(`/purchases/${id}`)
  return {
    success: true,
    message: `${formatCurrency(cash + bank)} paid to ${supplier.name}, on ${billsPaid.length === 1 ? billsPaid[0] : `${billsPaid.length} bills, oldest first`}. It shows on Money in and out.`,
  }
}

/**
 * Set the shipping fee on a supplier bill already on the system.
 *
 * The fee is the part of the uploaded value that is not the supplier's money.
 * It comes off what is payable to them; the goods keep their full value.
 * Whoever loads the bill or pays suppliers may set it.
 */
export async function setPurchaseShippingFee(formData: FormData) {
  const user = await requireUser()
  if (!(await canManageFinance(user.role)) && !(await can(user.role, "action.upload"))) {
    return { error: "You are not allowed to change the shipping fee on a supplier bill. Ask accounts." }
  }
  const id = String(formData.get("id") || "")
  const raw = String(formData.get("shippingFee") ?? "").trim()
  const fee = raw === "" ? 0 : Number(raw)
  if (!id) return { error: "We could not find that supplier bill." }
  if (!Number.isFinite(fee) || fee < 0) return { error: "Type the shipping fee as an amount, or leave it empty for none." }

  await healOpeningStockBills()
  const purchase = await prisma.purchase.findUnique({
    where: { id },
    include: { supplier: true, openingStock: true },
  })
  if (!purchase) return { error: "We could not find that supplier bill." }
  if (!(await canReachBranch(user, purchase.branchId))) return { error: OTHER_SHOP }
  if (isOpeningStockPurchase(purchase)) {
    return { error: "Opening stock is the value the shop started with. Nothing on it is owed, so it has no shipping fee." }
  }
  if (purchase.status === "CANCELLED") return { error: "This bill was cancelled. It cannot be changed." }

  const before = purchaseBalance(purchase)
  const next = money(fee)
  if (Math.abs(next - before.shipping) < 0.005) return { error: "That is already the shipping fee on this bill." }
  if (next > before.billed + 0.005) {
    return { error: `The shipping fee cannot be more than the uploaded value of this bill (${formatCurrency(before.billed)}).` }
  }
  // Never let the fee push what is payable below what has already been paid
  // and sent back: that would turn a settled bill into money the supplier owes.
  const most = Math.max(0, before.billed - before.sentBack - before.paid)
  if (next > most + 0.005) {
    return {
      error: `${formatCurrency(before.paid)} is already paid on this bill${before.sentBack > 0 ? ` and ${formatCurrency(before.sentBack)} was sent back` : ""}. The shipping fee can be at most ${formatCurrency(most)}.`,
    }
  }

  try {
    await prisma.$transaction(async (tx) => {
      await tx.purchase.update({ where: { id }, data: { shippingFee: next.toFixed(2) } })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Purchase",
          entityId: purchase.invoiceNumber,
          oldValue: JSON.stringify({ shippingFee: before.shipping, payable: before.payable, owed: before.owed }),
          newValue: JSON.stringify({
            shippingFee: next,
            payable: Math.max(0, before.billed - next),
            note: `Shipping fee on ${purchase.invoiceNumber} (${purchase.supplier.name}) changed from ${formatCurrency(before.shipping)} to ${formatCurrency(next)}. The value of the goods is unchanged.`,
          }),
          branchId: purchase.branchId,
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not save the shipping fee.") }
  }

  refreshOps()
  revalidatePath(`/purchases/${id}`)
  revalidatePath("/suppliers")
  revalidatePath(`/suppliers/${purchase.supplierId}`)
  return { success: true }
}

/**
 * Correct the unit cost typed on one line of a supplier bill.
 *
 * Made for a cost typed with a wrong digit (₦6,533,600 for ₦653,360). The
 * line and the bill total move to the right figure, and so does everything
 * that copied the wrong cost: the item on the price list when it still holds
 * it, the cost kept on sales of this line's units (so profit is right), and
 * units of this line sent back to the supplier. Nothing paid changes; if the
 * bill was already paid past its corrected value, the supplier owes us the
 * difference, as with any overpaid bill. Every change goes to Who did what.
 */
export async function correctBillLineCost(formData: FormData) {
  const user = await requireUser()
  if (!canChangeCost(user.role)) {
    return { error: "Only the CEO, the main admin or a branch manager can correct what an item cost us." }
  }
  const lineId = String(formData.get("lineId") || "")
  const nextCost = money(Number(formData.get("unitCost")))
  const reason = String(formData.get("reason") || "").trim()
  if (!lineId) return { error: "Pick the line to correct." }
  if (!Number.isFinite(nextCost) || nextCost < 0) return { error: "Type the right cost of one unit." }
  if (reason.length < 4) return { error: "Say why the cost is being corrected, for Who did what." }

  const line = await prisma.purchaseItem.findUnique({
    where: { id: lineId },
    include: { product: true, purchase: { include: { supplier: true, openingStock: true } } },
  })
  if (!line) return { error: "We could not find that line." }
  const bill = line.purchase
  if (!(await canReachBranch(user, bill.branchId))) return { error: OTHER_SHOP }
  if (isOpeningStockPurchase(bill)) {
    return { error: "This is opening stock. Correct its costs on Correct and close opening stock." }
  }
  if (bill.status === "CANCELLED") return { error: "This bill was cancelled. It cannot be changed." }
  const oldCost = money(line.costPrice)
  if (Math.abs(oldCost - nextCost) < 0.005) return { error: "That is already the cost on this line." }

  const delta = money((nextCost - oldCost) * line.quantity)
  const nextTotal = money(money(bill.totalAmount) + delta)
  if (nextTotal < 0) return { error: "That would take the bill below zero. Check the figure." }
  if (money(bill.shippingFee) > nextTotal + 0.005) {
    return { error: `The shipping fee on this bill (${formatCurrency(money(bill.shippingFee))}) would be more than the corrected bill. Lower the shipping fee first.` }
  }

  try {
    await prisma.$transaction(async (tx) => {
      await tx.purchaseItem.update({
        where: { id: line.id },
        data: { costPrice: nextCost.toFixed(2), totalAmount: (nextCost * line.quantity).toFixed(2) },
      })

      // Units of this line sent back to the supplier went at the old cost.
      const sentBack = await tx.supplierReturnLine.findMany({
        where: { purchaseId: bill.id, productId: line.productId, cost: oldCost.toFixed(2) },
        select: { id: true, moneyEffect: true },
      })
      const offBill = sentBack.filter((row) => row.moneyEffect === "bill").length
      if (sentBack.length) {
        await tx.supplierReturnLine.updateMany({
          where: { id: { in: sentBack.map((row) => row.id) } },
          data: { cost: nextCost.toFixed(2) },
        })
      }
      const returnedNext = Math.max(0, money(money(bill.returnedAmount) + offBill * (nextCost - oldCost)))
      await tx.purchase.update({
        where: { id: bill.id },
        data: { totalAmount: nextTotal.toFixed(2), returnedAmount: returnedNext.toFixed(2) },
      })

      // The price list, only while it still holds the wrong figure.
      let priceListFixed = false
      if (Math.abs(money(line.product.costPrice) - oldCost) < 0.005) {
        await tx.product.update({ where: { id: line.productId }, data: { costPrice: nextCost.toFixed(2) } })
        await tx.priceHistory.create({
          data: {
            productId: line.productId,
            oldPrice: oldCost.toFixed(2),
            newPrice: nextCost.toFixed(2),
            priceType: "COST_PRICE",
            reason: `Corrected on supplier bill ${bill.invoiceNumber}: ${reason}`,
            changedBy: user.id,
          },
        })
        priceListFixed = true
      }

      // Sales of this line's units kept the wrong cost, so their profit was wrong.
      const soldUnits = await tx.imeiRecord.findMany({
        where: { purchaseId: bill.id, productId: line.productId, saleId: { not: null } },
        select: { id: true },
      })
      const salesFixed = soldUnits.length
        ? (
            await tx.saleItem.updateMany({
              where: { imeiId: { in: soldUnits.map((row) => row.id) }, costPrice: oldCost.toFixed(2) },
              data: { costPrice: nextCost.toFixed(2) },
            })
          ).count
        : 0

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Purchase",
          entityId: bill.invoiceNumber,
          oldValue: JSON.stringify({ item: line.product.name, unitCost: oldCost, billTotal: money(bill.totalAmount) }),
          newValue: JSON.stringify({
            item: line.product.name,
            unitCost: nextCost,
            billTotal: nextTotal,
            priceListFixed,
            salesFixed,
            sentBackFixed: sentBack.length,
            reason,
            note: `Cost of ${line.product.name} on ${bill.invoiceNumber} (${bill.supplier.name}) corrected from ${formatCurrency(oldCost)} to ${formatCurrency(nextCost)}. Bill now ${formatCurrency(nextTotal)}.`,
          }),
          branchId: bill.branchId,
        },
      })
      if (priceListFixed) {
        // A cost change on the price list is also logged as one, so the CEO is told.
        await tx.auditLog.create({
          data: {
            userId: user.id,
            action: "UPDATE",
            entityType: "Product",
            entityId: line.productId,
            oldValue: JSON.stringify({ costPrice: oldCost }),
            newValue: JSON.stringify({ costPrice: nextCost, reason, note: `Cost corrected on supplier bill ${bill.invoiceNumber}: ${line.product.name}.` }),
            branchId: bill.branchId,
          },
        })
      }
    })
  } catch (error) {
    return { error: shopError(error, "Could not correct this cost. Nothing was changed.") }
  }

  refreshOps()
  revalidatePath(`/purchases/${bill.id}`)
  revalidatePath("/suppliers")
  revalidatePath(`/suppliers/${bill.supplierId}`)
  revalidatePath("/products")
  revalidatePath("/profits")
  return { success: true }
}

const RETURN_REASONS = ["FAULTY", "WARRANTY", "CUSTOMER_DISSATISFACTION", "DAMAGED", "SUPPLIER_RETURN", "WRONG_PRODUCT", "EXCHANGE"] as const

/**
 * Edit a finished return: what happened (refund or credit note), its value,
 * why it came back and the notes. The CEO's and the main admin's fix for a
 * return saved the wrong way.
 *
 * The usual case: a return saved as a Refund when no money was handed back.
 * Making it a Credit note cancels the refund in the books (the bank gets the
 * money back on Money in and out) and gives the buyer the credit instead,
 * spendable at the till. A credit note can become a refund too, paid from a
 * named bank, as long as the buyer has not spent the credit. A refund that
 * really paid money out keeps that money: its value cannot move it.
 *
 * Every change goes to Who did what with the old figures and the reason.
 */
export async function correctReturnValue(formData: FormData) {
  const user = await requireUser()
  if (user.role !== "CEO" && user.role !== "SUPER_ADMIN") {
    return { error: "Only the CEO or the main admin can edit a finished return." }
  }
  const id = String(formData.get("id") || "")
  const nextValue = money(Number(formData.get("returnValue")))
  const why = String(formData.get("editReason") ?? formData.get("reason") ?? "").trim()
  if (!id) return { error: "We could not find that return." }
  if (!Number.isFinite(nextValue) || nextValue < 0) return { error: "Type the right value of the return." }
  if (why.length < 4) return { error: "Say why the return is being edited, for Who did what." }

  const record = await prisma.stockReturn.findUnique({ where: { id }, include: { customer: { select: { name: true } } } })
  if (!record) return { error: "We could not find that return." }
  if (!(await canReachBranch(user, record.branchId))) return { error: OTHER_SHOP }
  if (record.status !== "COMPLETED") return { error: "Only a finished return can be edited. Apply it first." }
  if (record.outcome !== "CREDIT_NOTE" && record.outcome !== "REFUND") {
    return { error: "Only a refund or a credit note can be edited here. A repair, replacement or send-back moved a phone; ask for help with those." }
  }
  const outcomeRaw = String(formData.get("outcome") || record.outcome)
  if (outcomeRaw !== "CREDIT_NOTE" && outcomeRaw !== "REFUND") return { error: "Pick Refund or Credit note." }
  const nextOutcome = outcomeRaw as "CREDIT_NOTE" | "REFUND"
  const reasonRaw = String(formData.get("returnReason") || record.reason)
  if (!(RETURN_REASONS as readonly string[]).includes(reasonRaw)) return { error: "Pick why it came back." }
  const nextReason = reasonRaw as ReturnReason
  const notesRaw = formData.get("notes")
  const nextNotes = notesRaw == null ? record.notes : String(notesRaw).trim() || null

  const sale = record.saleId ? await prisma.sale.findUnique({ where: { id: record.saleId }, include: { items: true } }) : null
  if (record.saleId && !sale) return { error: "We could not find the invoice behind this return." }

  const oldValue = money(record.returnValue) || money(record.refundAmount)
  const nothingMoves = Math.abs(oldValue - nextValue) < 0.005 && nextOutcome === record.outcome
  if (nothingMoves && nextReason === record.reason && nextNotes === record.notes) {
    return { error: "Nothing was changed on this return." }
  }
  // With no invoice there is nothing to check a higher figure against.
  if (!sale && nextValue > oldValue + 0.005) {
    return { error: "This return is not tied to an invoice, so its value can only be lowered here." }
  }

  // A credit note from before the till could spend it never reached the
  // balance; editing it now would move only part of it.
  if (record.outcome === "CREDIT_NOTE" && !nothingMoves) {
    const notCounted = await prisma.ledgerEntry.findFirst({ where: { reference: record.returnNumber, type: "CREDIT_NOTE", amount: 0 }, select: { id: true } })
    const broughtIn = await prisma.ledgerEntry.findFirst({ where: { reference: record.returnNumber, type: "ADJUSTMENT", description: { startsWith: "Credit note now counts" } }, select: { id: true } })
    if (notCounted && !broughtIn) {
      return { error: "This credit note is from before credit notes counted in the balance. Bring the old credit notes in first, then edit it." }
    }
  }

  // Never more than the returned pieces sold for, less other returns.
  const line = !sale
    ? undefined
    : record.saleItemId
      ? sale.items.find((row) => row.id === record.saleItemId)
      : record.imeiId
        ? sale.items.find((row) => row.imeiId === record.imeiId)
        : undefined
  if (sale && line && nextValue > oldValue + 0.005) {
    const already = await returnedSoFar(prisma, { saleId: sale.id, saleItemId: line.id, excludeReturnId: record.id })
    const cap = returnValueLimit({ sale, line, quantity: record.saleItemId ? Math.min(returnQtyOf(record), line.quantity) : 1, already })
    if (overLimit(nextValue, cap.limit)) {
      return { error: `The most this return can be worth is ${formatCurrency(cap.limit)}: what it sold for, less other returns on the invoice.` }
    }
  }

  // What really left the bank on this return, from the books.
  const payouts = await prisma.financeEntry.findMany({
    where: { reference: record.returnNumber, type: "EXPENSE", amount: { gt: 0 } },
    select: { id: true, amount: true, bankAccountId: true },
  })
  const paidOut = money(payouts.reduce((sum, row) => sum + money(row.amount), 0))

  const earlier = sale ? await earlierReturnMoney(prisma, sale.id, record.id) : { value: 0, cashOut: 0 }
  const before = refundSplit({ asked: oldValue, outcome: record.outcome, sale, earlier })
  const after = refundSplit({ asked: nextValue, outcome: nextOutcome, sale, earlier })
  const creditOf = (split: typeof before, outcome: string) =>
    outcome === "CREDIT_NOTE" ? Math.max(0, split.value - split.debtRelief) : split.creditBack

  // Money that has to leave now: a credit note turned into a refund.
  let refundBank: { id: string; label: string } | null = null
  if (nextOutcome === "REFUND") {
    if (record.outcome === "REFUND" && Math.abs(after.cashOut - paidOut) > 0.005) {
      return {
        error: `${formatCurrency(paidOut)} was paid out on this refund. A new value would change money that has already left, so it cannot be done here.`,
      }
    }
    if (record.outcome === "CREDIT_NOTE" && after.cashOut > 0.005) {
      const bankId = String(formData.get("bankAccountId") || "")
      if (!bankId) return { error: "Pick the bank account the refund is paid from." }
      const bank = await prisma.bankAccount.findFirst({ where: { id: bankId, isActive: true }, select: { id: true, bankName: true, accountNumber: true, branchId: true } })
      if (!bank) return { error: "That bank account is no longer on the list. Pick another." }
      if (!(await canReachBranch(user, bank.branchId))) return { error: OTHER_SHOP }
      refundBank = { id: bank.id, label: `${bank.bankName} ${bank.accountNumber}` }
    }
  }
  const cancelPayout = record.outcome === "REFUND" && nextOutcome === "CREDIT_NOTE" && paidOut > 0
  const cashNow = record.outcome === "CREDIT_NOTE" && nextOutcome === "REFUND" ? after.cashOut : 0
  // Above zero the buyer owes more (or we owe them less); below zero, the other way.
  const shift = money(before.debtRelief - after.debtRelief + creditOf(before, record.outcome) - creditOf(after, nextOutcome))

  // Credit already spent at the till cannot also be handed back as money.
  if (shift > 0.005 && record.outcome === "CREDIT_NOTE") {
    const holder = await prisma.customer.findUnique({ where: { id: record.customerId }, select: { currentBalance: true } })
    const unspent = Math.max(0, -money(holder?.currentBalance))
    if (shift > unspent + 0.005) {
      return {
        error: `${record.customer.name} has only ${formatCurrency(unspent)} of credit left; the rest was spent at the till. That much cannot be taken back.`,
      }
    }
  }

  try {
    await prisma.$transaction(async (tx) => {
      await tx.stockReturn.update({
        where: { id: record.id },
        data: {
          outcome: nextOutcome,
          reason: nextReason,
          notes: nextNotes,
          returnValue: after.value.toFixed(2),
          refundAmount: after.value.toFixed(2),
        },
      })
      if (cancelPayout) {
        // The refund never happened: it no longer comes off the bank. The
        // lines stay, at nothing, with why, so the trail is not lost.
        for (const row of payouts) {
          await tx.financeEntry.update({
            where: { id: row.id },
            data: { amount: "0.00", description: `Cancelled: ${record.returnNumber} was a credit note, no money was paid out. Was ${formatCurrency(money(row.amount))}` },
          })
        }
        const lines = await tx.ledgerEntry.findMany({ where: { reference: record.returnNumber, type: "REFUND" }, select: { id: true, amount: true } })
        for (const row of lines) {
          await tx.ledgerEntry.update({
            where: { id: row.id },
            data: { type: "ADJUSTMENT", amount: "0.00", description: `Cancelled: no refund was paid out (was ${formatCurrency(Math.abs(money(row.amount)))}). Made a credit note instead` },
          })
        }
      }
      let balanceNow: number | null = null
      if (Math.abs(shift) > 0.005) {
        const moved = await shiftCustomerBalance(tx, record.customerId, shift)
        balanceNow = money(moved.currentBalance)
        await tx.ledgerEntry.create({
          data: {
            customerId: record.customerId,
            type: shift < 0 ? "CREDIT_NOTE" : "ADJUSTMENT",
            amount: shift.toFixed(2),
            balance: balanceNow.toFixed(2),
            reference: record.returnNumber,
            description:
              nextOutcome === "CREDIT_NOTE" && record.outcome !== "CREDIT_NOTE"
                ? `Return made a credit note: ${formatCurrency(-shift)} to use on a later purchase`
                : record.outcome === "CREDIT_NOTE" && nextOutcome === "REFUND"
                  ? `Credit note turned into a refund: ${formatCurrency(shift)} of credit taken back`
                  : `Return edited from ${formatCurrency(oldValue)} to ${formatCurrency(after.value)}`,
          },
        })
      }
      if (cashNow > 0.005 && refundBank) {
        await tx.financeEntry.create({
          data: {
            branchId: record.branchId,
            account: "BANK",
            type: "EXPENSE",
            amount: cashNow.toFixed(2),
            reference: record.returnNumber,
            description: `Refund to ${record.customer.name} from ${refundBank.label}`,
            bankAccountId: refundBank.id,
          },
        })
        const holder = balanceNow ?? money((await tx.customer.findUnique({ where: { id: record.customerId }, select: { currentBalance: true } }))?.currentBalance)
        await tx.ledgerEntry.create({
          data: {
            customerId: record.customerId,
            type: "REFUND",
            amount: (-cashNow).toFixed(2),
            balance: holder.toFixed(2),
            reference: record.returnNumber,
            description: "Refund paid to the customer by bank. Does not change what they owe",
          },
        })
      }
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Return",
          entityId: record.returnNumber,
          oldValue: JSON.stringify({ outcome: record.outcome, returnValue: oldValue, reason: record.reason, notes: record.notes, paidOut }),
          newValue: JSON.stringify({
            outcome: nextOutcome,
            returnValue: after.value,
            reason: nextReason,
            notes: nextNotes,
            refundCancelled: cancelPayout ? paidOut : null,
            refundPaid: cashNow || null,
            balanceMoved: shift,
            why,
            note: `Return ${record.returnNumber} (${record.customer.name}) edited by ${user.name || user.email}: ${record.outcome} ${formatCurrency(oldValue)} → ${nextOutcome} ${formatCurrency(after.value)}.`,
          }),
          branchId: record.branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not edit this return. Nothing was changed.") }
  }

  refreshOps()
  revalidatePath(`/customers/${record.customerId}`)
  return { success: true }
}

export async function getReturns() {
  const user = await requireUser()
  const branchId = await viewBranchFilter(user)
  const rows = await prisma.stockReturn.findMany({
    where: branchId ? { branchId } : undefined,
    include: {
      customer: true,
      imei: { include: { product: true } },
      replacementImei: { include: { product: true } },
      saleItem: { include: { product: true } },
      branch: true,
      user: { select: { id: true, name: true, email: true, role: true, branchId: true } },
    },
    orderBy: { createdAt: "desc" },
  })
  const invoices = await prisma.sale.findMany({
    where: { id: { in: rows.map((row) => row.saleId).filter((id): id is string => Boolean(id)) } },
    select: { id: true, invoiceNumber: true, totalAmount: true, paidAmount: true },
  })
  return rows.map((row) => ({
    ...row,
    invoice: invoices.find((sale) => sale.id === row.saleId) ?? null,
  }))
}

/**
 * Phones a customer can bring back: sold ones, and ones handed out on a Swap
 * Deal that was approved but never settled (those carry no invoice yet).
 */
const RETURNABLE_UNIT: Prisma.ImeiRecordWhereInput = {
  customerId: { not: null },
  OR: [{ status: "SOLD" }, { status: "SWAPPED", swapsNew: { some: { status: "APPROVED" } } }],
}

export async function getSoldImeis() {
  const user = await requireUser()
  const branchId = await scopedBranchId(user.role, user.branchId)
  const rows = await prisma.imeiRecord.findMany({
    where: { ...RETURNABLE_UNIT, ...(branchId ? { branchId } : {}) },
    include: {
      product: true,
      customer: true,
      sale: { include: { items: true } },
      branch: true,
    },
    orderBy: { updatedAt: "desc" },
    take: 300,
  })
  const limits = await imeiReturnLimits(prisma, rows)
  return rows.map((row) => ({ ...row, returnLimit: limits.get(row.id) ?? 0 }))
}

/** Find one sold phone by IMEI or serial when it is not in the recent list. */
export async function findSoldImei(code: string) {
  const user = await requireUser()
  if (!(await can(user.role, "action.return"))) {
    return { error: "You are not allowed to record a return. Ask the main admin." }
  }
  const cleaned = code.replace(/[\s-]/g, "").trim()
  if (!cleaned) return { error: "Scan or type the sold IMEI first." }
  const branchId = await scopedBranchId(user.role, user.branchId)
  const row = await prisma.imeiRecord.findFirst({
    where: {
      AND: [
        RETURNABLE_UNIT,
        { OR: [{ imei1: cleaned }, { imei2: cleaned }, { serialNumber: cleaned }, { imei1: { endsWith: cleaned } }] },
      ],
      ...(branchId ? { branchId } : {}),
    },
    include: {
      product: true,
      customer: true,
      sale: { include: { items: true } },
      branch: true,
    },
  })
  if (!row) return { error: await whyNotReturnable(cleaned, branchId) }
  const limits = await imeiReturnLimits(prisma, [row])
  return { sold: { ...row, returnLimit: limits.get(row.id) ?? 0 } }
}

/**
 * Why a typed IMEI is not on the return list, in the shop's words. One message
 * used to cover a phone never sold, one already brought back, one sold in the
 * other shop and one sold with no buyer name, so staff could not tell which
 * to fix.
 */
async function whyNotReturnable(code: string, branchId?: string | null) {
  const unit = await prisma.imeiRecord.findFirst({
    where: { OR: [{ imei1: code }, { imei2: code }, { serialNumber: code }, { imei1: { endsWith: code } }] },
    include: {
      product: { select: { name: true } },
      branch: { select: { name: true } },
      sale: { select: { invoiceNumber: true, customer: { select: { name: true } } } },
    },
  })
  if (!unit) return `No phone with IMEI ${code} is on the system. Check the digits against the box or the receipt.`
  const name = `${unit.product.name} (${unit.imei1})`
  const now = statusLabel(unit.status)
  // Back already: say so first, with who logged it and when. Staff who did
  // not see the first save go looking for the phone again, and "wrong shop"
  // sent them off after the wrong problem.
  const out = unit.status === "SOLD" || unit.status === "SWAPPED"
  const lastBack = out
    ? null
    : await prisma.stockReturn.findFirst({
        where: { imeiId: unit.id },
        orderBy: { createdAt: "desc" },
        select: { returnNumber: true, createdAt: true, user: { select: { name: true, email: true } } },
      })
  if (lastBack) {
    const when = lastBack.createdAt.toLocaleString("en-GB", {
      timeZone: "Africa/Lagos",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    })
    const who = lastBack.user?.name || lastBack.user?.email || "staff"
    return `${name} has already come back: ${lastBack.returnNumber}, logged by ${who} on ${when}. It is now ${now} in ${unit.branch.name}, so there is nothing left to return. Open the return under Returns to see or edit it.`
  }
  if (branchId && unit.branchId !== branchId) {
    return `${name} is booked to ${unit.branch.name}. Log the return in that shop, or ask someone who can see every shop.`
  }
  if (unit.status === "SOLD" && !unit.customerId) {
    return unit.sale
      ? `${name} was sold on ${unit.sale.invoiceNumber} with no buyer name on the phone. Open ${unit.sale.invoiceNumber} under Sales and put the buyer's name on it, then find the phone again.`
      : `${name} is marked sold, but no invoice or buyer is linked to it. Ask the main admin to check it.`
  }
  return `${name} has not been sold: it is ${now} in ${unit.branch.name}. Only a sold phone can come back on a return.`
}

/**
 * Look up a completed sale by invoice number so staff can pick which line item
 * to return. Used for accessories, cords, and other non-IMEI goods.
 */
export async function findSaleByInvoice(invoiceNumber: string) {
  const user = await requireUser()
  if (!(await can(user.role, "action.return"))) {
    return { error: "You are not allowed to record a return. Ask the main admin." }
  }
  const cleaned = invoiceNumber.trim().toUpperCase()
  if (!cleaned) return { error: "Type the invoice number first." }
  const branchId = await scopedBranchId(user.role, user.branchId)

  const sale = await prisma.sale.findFirst({
    where: {
      invoiceNumber: { equals: cleaned },
      status: "COMPLETED",
      ...(branchId ? { branchId } : {}),
    },
    include: {
      customer: true,
      branch: true,
      items: {
        include: {
          product: { include: { category: true } },
          imei: true,
        },
      },
    },
  })

  if (!sale) {
    // Try a case-insensitive partial match to help with minor typos
    const partial = await prisma.sale.findFirst({
      where: {
        invoiceNumber: { contains: cleaned, mode: "insensitive" },
        status: "COMPLETED",
        ...(branchId ? { branchId } : {}),
      },
      include: {
        customer: true,
        branch: true,
        items: {
          include: {
            product: { include: { category: true } },
            imei: true,
          },
        },
      },
    })
    if (!partial) {
      return { error: `Invoice ${cleaned} was not found in this shop as a completed sale. Check the number and try again.` }
    }
    if (!partial.customerId) {
      return { error: `Invoice ${partial.invoiceNumber} has no buyer name. Attach the customer on the invoice before logging a return.` }
    }
    return { sale: partial, room: await saleReturnRoom(prisma, partial) }
  }

  if (!sale.customerId) {
    return { error: `Invoice ${sale.invoiceNumber} has no buyer name. Attach the customer on the invoice before logging a return.` }
  }

  // What can still come back on each line, so the form shows and holds the limit.
  return { sale, room: await saleReturnRoom(prisma, sale) }
}

/** In shop units staff may give out on a Replace return. */
export async function getInStockForReplace() {
  const user = await requireUser()
  const branchId = await scopedBranchId(user.role, user.branchId)
  // A replacement must come from the return's own shop. Taking the newest 200
  // across every shop meant someone who sees all shops (the CEO, the main
  // admin) could find their shop's list empty, so it is read shop by shop.
  const shopIds = branchId
    ? [branchId]
    : // Every shop, closed ones too: a closed shop can still have returns to apply.
      (await prisma.branch.findMany({ select: { id: true } })).map((row) => row.id)
  const perShop = await Promise.all(
    shopIds.map((shopId) =>
      prisma.imeiRecord.findMany({
        where: {
          // In shop is sellable, the same as Sell now (see getPosLookups).
          status: "IN_STOCK",
          branchId: shopId,
        },
        include: { product: true },
        orderBy: { updatedAt: "desc" },
        take: 150,
      })
    )
  )
  return perShop.flat()
}

/**
 * The replacement going out on a return, found by the IMEI or serial typed or
 * scanned at the counter. The list on the form holds only the newest units of
 * each shop, so a phone in hand may not be in it; this reads the whole stock
 * and says plainly why a unit cannot go out (sold, another shop, faulty).
 */
export async function findReplacementUnit(code: string, returnBranchId?: string | null) {
  const user = await requireUser()
  if (!(await can(user.role, "action.return"))) {
    return { error: "You are not allowed to record a return. Ask the main admin." }
  }
  const cleaned = code.replace(/[\s-]/g, "").trim()
  if (!cleaned) return { error: "Type or scan the IMEI of the item going out." }
  const scoped = await scopedBranchId(user.role, user.branchId)
  const shopId = returnBranchId || scoped
  if (scoped && shopId !== scoped) return { error: "The replacement must be in the same shop as the return." }

  const rows = await prisma.imeiRecord.findMany({
    where: { OR: [{ imei1: cleaned }, { imei2: cleaned }, { serialNumber: cleaned }, { imei1: { endsWith: cleaned } }] },
    include: { product: true, branch: { select: { name: true, code: true } } },
    take: 20,
  })
  if (!rows.length) {
    return { error: `${cleaned} is not on the system. Add the phone to stock first, then give it out.` }
  }
  // An exact code beats a match on the last digits; the return's shop and In shop come first.
  const exact = rows.filter((row) => row.imei1 === cleaned || row.imei2 === cleaned || row.serialNumber === cleaned)
  const pool = exact.length ? exact : rows
  const usable = (row: (typeof rows)[number]) =>
    row.status === "IN_STOCK" && row.cosmeticGrade !== "FAULTY" && row.product.condition !== "FAULTY"
  const here = pool.filter((row) => !shopId || row.branchId === shopId)
  const ready = here.filter(usable)
  if (ready.length > 1) return { error: "More than one item ends with those digits. Type or scan the full IMEI." }
  const hit = ready[0]
  if (hit) {
    return {
      unit: {
        id: hit.id,
        imei1: hit.imei1,
        serialNumber: hit.serialNumber,
        branchId: hit.branchId,
        product: { name: hit.product.name, sellingPrice: money(hit.product.sellingPrice) },
      },
    }
  }
  const seen = here[0] ?? pool[0]
  if (shopId && seen.branchId !== shopId) {
    return { error: `${seen.imei1} (${seen.product.name}) is in ${seen.branch.name}, not this shop. Move it here first.` }
  }
  if (seen.status !== "IN_STOCK") {
    return { error: `${seen.imei1} (${seen.product.name}) is ${statusLabel(seen.status)}, not In shop, so it cannot go out.` }
  }
  return { error: `${seen.imei1} (${seen.product.name}) is marked Faulty, so it cannot go out as a replacement.` }
}

/** The reasons a return inward from the shop floor may give. */
const INWARD_RETURN_REASONS: ReturnReason[] = ["FAULTY", "CUSTOMER_DISSATISFACTION", "EXCHANGE"]

const RESTOCK_OUTCOME = "RESTOCK"
const RESTOCK_NOTE = "Put back on the shelf: nothing back to the customer"

/**
 * Put back on the shelf gives the customer nothing back, so it only undoes
 * what they still owe. Anything they paid toward this value would be the
 * shop's to give back, which is a refund or a credit note, not this.
 */
async function restockRefusal(
  sale: { id: string; totalAmount: unknown; paidAmount: unknown; creditNoteUsed?: unknown },
  value: number
) {
  const earlier = await earlierReturnMoney(prisma, sale.id, "")
  const split = refundSplit({ asked: value, outcome: "CREDIT_NOTE", sale, earlier })
  const owedBack = split.value - split.debtRelief
  if (owedBack <= 0.005) return null
  return `They paid toward this, so ${formatCurrency(owedBack)} of it is theirs. Pick Refund or Credit note, or lower the value to ${formatCurrency(split.debtRelief)}, what they still owe.`
}

export async function createReturn(formData: FormData) {
  const user = await requireUser()
  if (!(await can(user.role, "action.return"))) return { error: "You are not allowed to record a return. Ask the main admin." }

  const reason = String(formData.get("reason")) as ReturnReason
  // "Put back on the shelf": the phone goes back In shop and the customer gets
  // nothing back. Saved as a credit note worth only what they still owe on the
  // invoice, so the sale is undone and no money or credit goes out.
  const restock = String(formData.get("outcome")) === RESTOCK_OUTCOME
  const outcome = (restock ? "CREDIT_NOTE" : String(formData.get("outcome"))) as ReturnOutcome
  // A return goes back into the shop's sellable stock unless someone with full
  // control says otherwise. Defaulting to faulty kept returned phones (and every
  // accessory refunded by a manager, whose form has no condition box) off the
  // shelf, so returns never showed in Shop stock or on Sell now.
  let faultClass = String(formData.get("faultClass") || "GOOD_STOCK") as FaultClass
  if (!(Object.values(FaultClass) as string[]).includes(faultClass)) faultClass = "GOOD_STOCK"
  if (restock) faultClass = "GOOD_STOCK"
  const notesRaw = [restock ? RESTOCK_NOTE : null, String(formData.get("notes") || "").trim() || null].filter(Boolean).join(" · ")
  if (!(Object.values(ReturnReason) as string[]).includes(reason)) return { error: "Pick why it is coming back." }
  if (!(Object.values(ReturnOutcome) as string[]).includes(outcome)) return { error: "Pick what happens next." }

  // A cashier's return is a return inward: it comes back into the shop, as a
  // replacement from our stock, a refund or a credit note on the customer's
  // account (the owners asked for the credit note at the till). Anything
  // beyond the shop (back to the supplier, repair) is for the Vault Manager,
  // the shop Manager, the CEO or the main admin, who take it from there.
  if (!canSendToSupplier(user.role)) {
    if (restock) return { error: "Putting a return back on the shelf with nothing back to the customer is for a manager." }
    if (!INWARD_RETURN_REASONS.includes(reason)) {
      return { error: "Pick Faulty, Dissatisfaction / change of mind, or Replacement." }
    }
    if (outcome !== "REPLACEMENT" && outcome !== "REFUND" && outcome !== "CREDIT_NOTE") {
      return { error: "A return from the shop floor is a replacement from our stock, a refund or a credit note. A manager decides anything else." }
    }
    // From the shop floor every return goes straight back on the shelf, ready
    // to sell, as the owners asked. A manager can mark a broken one Damaged on
    // its phone page in one tap.
    faultClass = "GOOD_STOCK"
  }
  const returnRaw = formData.get("returnValue") ?? formData.get("refundAmount")
  const returnMode = String(formData.get("returnMode") || "imei") // "imei" | "invoice"

  // ── INVOICE-ITEM PATH (accessories, cords, no-number items) ──────────────
  if (returnMode === "invoice") {
    const saleItemId = String(formData.get("saleItemId") || "").trim()
    const quantityRaw = Number(formData.get("returnQty") || 1)
    const returnQty = Math.max(1, Math.floor(quantityRaw))

    if (!saleItemId) return { error: "Pick the item from the invoice that is being returned." }

    const saleItem = await prisma.saleItem.findUnique({
      where: { id: saleItemId },
      include: {
        product: true,
        sale: {
          include: {
            customer: true,
            branch: true,
            items: true,
          },
        },
      },
    })
    if (!saleItem) return { error: "That sale line was not found. Reload the invoice and try again." }
    if (!saleItem.sale) return { error: "The sale for that item was not found." }
    if (!saleItem.sale.customerId) return { error: "This sale has no buyer name. Add the buyer before you start the return." }
    if (saleItem.imeiId) {
      return { error: "That line has an IMEI. Use the IMEI tab to return a phone or laptop." }
    }

    // Check for existing open return on this exact sale item
    const openItemReturn = await prisma.stockReturn.findFirst({
      where: { saleItemId, status: { in: ["PENDING", "APPROVED"] } },
    })
    if (openItemReturn) {
      return { error: `${saleItem.product.name} from that invoice already has a return that is not finished. Open it on Returns and finish it.` }
    }

    // Quantity and value are both limited by the invoice, counting what
    // earlier returns on it already took. Only an open return on the line was
    // checked before, so a finished one could be returned again, and the
    // value had no ceiling at all.
    const already = await returnedSoFar(prisma, { saleId: saleItem.saleId, saleItemId })
    const qtyLeft = Math.max(0, saleItem.quantity - already.lineQty)
    if (qtyLeft <= 0) {
      return { error: `Every ${saleItem.product.name} on ${saleItem.sale.invoiceNumber} has already been returned.` }
    }
    if (returnQty > qtyLeft) {
      return {
        error:
          already.lineQty > 0
            ? `Only ${qtyLeft} ${saleItem.product.name} can still be returned on ${saleItem.sale.invoiceNumber}: the invoice has ${saleItem.quantity} and ${already.lineQty} already came back.`
            : `You can return at most ${saleItem.quantity} ${saleItem.product.name}. The invoice only has that many.`,
      }
    }

    const cap = returnValueLimit({ sale: saleItem.sale, line: saleItem, quantity: returnQty, already })
    const returnValue =
      returnRaw !== null && String(returnRaw).trim() !== "" ? Number(returnRaw) : cap.limit
    if (!Number.isFinite(returnValue) || returnValue < 0) {
      return { error: "Enter the return item value." }
    }
    if (restock) {
      const refused = await restockRefusal(saleItem.sale, returnValue)
      if (refused) return { error: refused }
    }
    if (overLimit(returnValue, cap.limit)) {
      return {
        error: `The return value cannot be more than ${formatCurrency(cap.limit)}. ${returnQty} × ${saleItem.product.name} sold for ${formatCurrency(cap.unitSold * returnQty)} on ${saleItem.sale.invoiceNumber}${
          already.saleValue > 0 ? `, and ${formatCurrency(already.saleValue)} has already been returned on that invoice` : ""
        }. It can be less, never more.`,
      }
    }

    let replacementImeiId: string | null = null
    let replacementValue: number | null = null
    let balanceAmount: number | null = null

    if (outcome === "REPLACEMENT") {
      replacementImeiId = String(formData.get("replacementImeiId") || "").trim() || null
      const replacementValueRaw = formData.get("replacementValue")
      if (!replacementImeiId) return { error: "Pick the shop item to give out as the replacement." }
      const fresh = await prisma.imeiRecord.findUnique({
        where: { id: replacementImeiId },
        include: { product: true },
      })
      if (!fresh || fresh.status !== "IN_STOCK") return { error: "That replacement is not In shop." }
      if (fresh.branchId !== saleItem.sale.branchId) return { error: "The replacement must be in the same shop as the return." }
      replacementValue =
        replacementValueRaw !== null && String(replacementValueRaw).trim() !== ""
          ? Number(replacementValueRaw)
          : money(fresh.product.sellingPrice)
      if (!Number.isFinite(replacementValue) || replacementValue < 0) {
        return { error: "Enter the value of the replacement given out." }
      }
      balanceAmount = replacementValue - returnValue
    }

    const record = await prisma.stockReturn.create({
      data: {
        returnNumber: generateDocNumber("RTN"),
        status: "APPROVED",
        approvedBy: user.id,
        approvedAt: new Date(),
        customerId: saleItem.sale.customerId,
        saleId: saleItem.saleId,
        saleItemId: saleItem.id,
        branchId: saleItem.sale.branchId,
        userId: user.id,
        reason,
        outcome,
        faultClass,
        notes: [
          `Item: ${saleItem.product.name}`,
          returnQty > 1 ? `Qty: ${returnQty}` : null,
          notesRaw || null,
        ].filter(Boolean).join(" · ") || null,
        quantity: returnQty,
        returnValue: returnValue.toFixed(2),
        refundAmount: returnValue.toFixed(2),
        replacementImeiId,
        replacementValue: replacementValue != null ? replacementValue.toFixed(2) : null,
        balanceAmount: balanceAmount != null ? balanceAmount.toFixed(2) : null,
      },
    })

    // Two saves of the same return landing together (a double tap, a slow
    // connection) both pass the checks above before either is written. Count
    // again now that this one is: if the line is over, this one loses.
    const afterSave = await returnedSoFar(prisma, { saleId: saleItem.saleId, saleItemId })
    if (afterSave.lineQty > saleItem.quantity || overLimit(afterSave.saleValue, money(saleItem.sale.totalAmount))) {
      await prisma.stockReturn.deleteMany({ where: { id: record.id, status: { not: "COMPLETED" } } })
      return { error: `${saleItem.product.name} on ${saleItem.sale.invoiceNumber} was just returned by another save. Nothing more was returned.` }
    }

    return settleNewReturn(user, record.id, formData)
  }

  // ── IMEI PATH (phones, laptops, serial items) ─────────────────────────────
  const imei1 = String(formData.get("imei1") ?? "").trim()
  let imei = await prisma.imeiRecord.findUnique({
    where: { imei1 },
    include: { sale: { include: { items: true } }, customer: true, product: true },
  })
  // A phone we gave out on a Swap Deal that was approved but never settled is
  // "swapped", not sold: it has no invoice, so the return could not find a
  // sale for it. Settle that swap first, which writes its invoice (anything
  // the customer still owed on it goes on their account), then return it.
  if (imei && imei.status === "SWAPPED") {
    const swap = await prisma.swap.findFirst({
      where: { newImeiId: imei.id, status: "APPROVED" },
      select: { id: true, swapNumber: true, balanceAmount: true },
    })
    if (!swap) return { error: `${imei1} went out on a Swap Deal that is not open any more. Check it on Swap Deals.` }
    const owedToCustomer = Math.max(0, -money(swap.balanceAmount))
    if (owedToCustomer > 0) {
      return {
        error: `${imei1} went out on Swap Deal ${swap.swapNumber}, which still owes the customer ${owedToCustomer.toLocaleString("en-NG")} naira. Settle and invoice it on Swap Deals first (say how that money was paid), then log the return.`,
      }
    }
    const settle = new FormData()
    settle.set("id", swap.id)
    settle.set("method", "CASH")
    settle.set("paidAmount", "0")
    const settled = await finishSwap(user, settle)
    if (settled && "error" in settled && settled.error) {
      return { error: `Swap Deal ${swap.swapNumber} could not be settled first: ${settled.error}` }
    }
    imei = await prisma.imeiRecord.findUnique({
      where: { imei1 },
      include: { sale: { include: { items: true } }, customer: true, product: true },
    })
  }
  if (!imei || imei.status !== "SOLD") return { error: "That IMEI was never sold, so it cannot be returned." }
  if (!imei.customerId) return { error: "This sale has no buyer name. Add the buyer before you start the return." }
  const open = await prisma.stockReturn.findFirst({
    where: { imeiId: imei.id, status: { in: ["PENDING", "APPROVED"] } },
  })
  if (open) return { error: `${imei1} already has an open return.` }

  if (reason === "WARRANTY") {
    const cover = warrantyState(imei.sale?.saleDate, imei.product.warrantyDays)
    if (!cover.active) return { error: cover.label + ". Pick another return reason. Do not change the old sale." }
  }

  // The most this phone's return can be worth: the same figure the form suggests.
  const soldFor = (await imeiReturnLimits(prisma, [imei])).get(imei.id) ?? 0
  // With no invoice there is nothing to undo, so a phone put back on the
  // shelf is worth nothing to the customer.
  const returnValue = restock && !imei.sale ? 0 : returnRaw !== null && String(returnRaw).trim() !== "" ? Number(returnRaw) : soldFor
  if (!Number.isFinite(returnValue) || returnValue < 0) {
    return { error: "Enter the return item value." }
  }
  if (restock && imei.sale) {
    const refused = await restockRefusal(imei.sale, returnValue)
    if (refused) return { error: refused }
  }
  if (overLimit(returnValue, soldFor)) {
    return { error: `${returnLimitWhy(imei, soldFor)} Type ${formatCurrency(soldFor)} or less.` }
  }

  let replacementImeiId: string | null = null
  let replacementValue: number | null = null
  let balanceAmount: number | null = null

  if (outcome === "REPLACEMENT") {
    replacementImeiId = String(formData.get("replacementImeiId") || "").trim() || null
    const replacementValueRaw = formData.get("replacementValue")
    if (!replacementImeiId) return { error: "Pick the shop item to give out as the replacement." }
    const fresh = await prisma.imeiRecord.findUnique({
      where: { id: replacementImeiId },
      include: { product: true },
    })
    if (!fresh || fresh.status !== "IN_STOCK") return { error: "That replacement is not In shop." }
    if (fresh.branchId !== imei.branchId) return { error: "The replacement must be in the same shop as the return." }
    replacementValue =
      replacementValueRaw !== null && String(replacementValueRaw).trim() !== ""
        ? Number(replacementValueRaw)
        : money(fresh.product.sellingPrice)
    if (!Number.isFinite(replacementValue) || replacementValue! < 0) {
      return { error: "Enter the value of the replacement given out." }
    }
    balanceAmount = replacementValue! - returnValue
  }

  const record = await prisma.stockReturn.create({
    data: {
      returnNumber: generateDocNumber("RTN"),
      status: "APPROVED",
      approvedBy: user.id,
      approvedAt: new Date(),
      customerId: imei.customerId!,
      saleId: imei.saleId,
      imeiId: imei.id,
      branchId: imei.branchId,
      userId: user.id,
      reason,
      outcome,
      faultClass,
      notes: notesRaw || null,
      supplierId: imei.supplierId,
      returnValue: returnValue.toFixed(2),
      refundAmount: returnValue.toFixed(2),
      replacementImeiId,
      replacementValue: replacementValue != null ? replacementValue.toFixed(2) : null,
      balanceAmount: balanceAmount != null ? balanceAmount.toFixed(2) : null,
    },
  })
  return settleNewReturn(user, record.id, formData)
}

/**
 * A return takes effect the moment it is logged: no approval, no waiting.
 * What came back goes onto the shop's stock (or the damaged list when it is
 * faulty), and the refund, credit note or replacement is settled in the same
 * step, from the details on the form. If that cannot be done (no bank picked
 * for a refund, say), the return is taken off again so nothing is half-done.
 */
async function settleNewReturn(user: Awaited<ReturnType<typeof requireUser>>, returnId: string, formData: FormData) {
  const settle = new FormData()
  settle.set("id", returnId)
  for (const key of ["method", "paidAmount", "bankAccountId", "replacementImeiId"]) {
    const value = formData.get(key)
    if (value != null && String(value).trim() !== "") settle.set(key, String(value))
  }
  const applied = await applyReturn(user, settle)
  if (applied && "error" in applied && applied.error) {
    await prisma.stockReturn.deleteMany({ where: { id: returnId, status: { not: "COMPLETED" } } })
    return { error: applied.error }
  }
  return { success: true }
}

/** Apply a return that was logged and approved before returns applied themselves. */
export async function completeReturn(formData: FormData) {
  const user = await requireUser()
  return applyReturn(user, formData)
}

/**
 * The money and the stock behind one return. Run straight away when a return
 * is logged, and by Apply for a return still waiting from before.
 */
async function applyReturn(user: Awaited<ReturnType<typeof requireUser>>, formData: FormData) {
  const id = String(formData.get("id"))
  const record = await prisma.stockReturn.findUnique({
    where: { id },
    include: {
      customer: true,
      imei: {
        include: {
          product: true,
          supplier: true,
          branch: true,
          purchase: { include: { items: true, openingStock: true } },
        },
      },
      replacementImei: { include: { product: true } },
      saleItem: { include: { product: true } },
    },
  })
  if (!record) return { error: "We could not find that return." }
  // A record id is easy to guess or pass on: only someone who can reach the
  // return's shop may apply it (and pay its refund).
  if (!(await canReachBranch(user, record.branchId))) return { error: OTHER_SHOP }
  if (record.status === "COMPLETED") return { error: "That return is already finished." }
  if (record.status === "REJECTED") return { error: "That return was declined. Log it again if it is coming back." }
  // Returns no longer wait for approval, so one still waiting from before can
  // be applied by anyone who records returns.
  if (!(await can(user.role, "action.return"))) return { error: "You are not allowed to finish a return. Ask the main admin." }
  const sale = record.saleId
    ? await prisma.sale.findUnique({ where: { id: record.saleId } })
    : null

  // Reconfirmation at Apply. The CEO and the main admin may change the course
  // of action (send a faulty phone back to the supplier instead of refunding,
  // say) or the condition before anything moves. Everyone else applies what
  // was approved. The change is kept on Who did what.
  const askedOutcome = String(formData.get("outcome") || "").trim()
  const askedFault = String(formData.get("faultClass") || "").trim()
  const outcomeChange = askedOutcome !== "" && askedOutcome !== record.outcome
  const faultChange = askedFault !== "" && askedFault !== record.faultClass
  if (outcomeChange || faultChange) {
    if (!isShopOwner(user.role)) {
      return { error: "Only the CEO or the main admin can change what happens to a return." }
    }
    if (outcomeChange && !(Object.values(ReturnOutcome) as string[]).includes(askedOutcome)) {
      return { error: "Pick what happens next from the list." }
    }
    if (faultChange && !(Object.values(FaultClass) as string[]).includes(askedFault)) {
      return { error: "Pick the condition from the list." }
    }
    if (outcomeChange && !record.imeiId && (askedOutcome === "REPAIR" || askedOutcome === "SEND_TO_SUPPLIER")) {
      return { error: "Repair and Send back to the supplier are for phones and laptops with a number." }
    }
    const before = { outcome: record.outcome, faultClass: record.faultClass }
    const nextOutcome = (outcomeChange ? askedOutcome : record.outcome) as ReturnOutcome
    const nextFault = (faultChange ? askedFault : record.faultClass) as FaultClass
    await prisma.stockReturn.update({
      where: { id },
      data: {
        outcome: nextOutcome,
        faultClass: nextFault,
        // A replacement agreed at logging belongs to the old course of action.
        ...(outcomeChange ? { replacementImeiId: null, replacementValue: null, balanceAmount: null } : {}),
      },
    })
    record.outcome = nextOutcome
    record.faultClass = nextFault
    if (outcomeChange) {
      record.replacementImeiId = null
      record.replacementValue = null
      record.balanceAmount = null
      record.replacementImei = null
    }
    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: "UPDATE",
        entityType: "Return",
        entityId: record.returnNumber,
        oldValue: JSON.stringify(before),
        newValue: JSON.stringify({ outcome: nextOutcome, faultClass: nextFault, reconfirmed: true }),
        branchId: record.branchId,
        risk: "HIGH",
      },
    })
  }

  if (record.outcome === "SEND_TO_SUPPLIER" && !canSendToSupplier(user.role)) {
    return { error: "Only the Vault Manager, the shop Manager, the CEO or the main admin can send stock back to a supplier." }
  }
  const method = String(formData.get("method") || "CASH") as PaymentMethod
  const paidAmount = Number(formData.get("paidAmount") || 0)
  // Whether the form said how much changes hands now. A difference owed to the
  // customer that is not paid back now stays on their account as credit; one
  // the customer owes and does not pay now goes on their account as debt. A
  // form from before this left the field out and paid any difference back whole.
  const paidTyped = String(formData.get("paidAmount") ?? "").trim() !== ""
  // Money going back to a customer leaves by bank, from a named account: safer
  // than cash from the till, and it is how most refunds are paid anyway.
  const bankAccountId = String(formData.get("bankAccountId") || "").trim()
  const refundCash = bankAccountId === "CASH"
  const refundBank = bankAccountId && !refundCash
    ? await prisma.bankAccount.findFirst({ where: { id: bankAccountId, isActive: true } })
    : null
  if (bankAccountId && !refundCash && !refundBank) return { error: "That bank account is no longer on the list. Pick another." }
  const bankLabel = refundBank ? `${refundBank.bankName} ${refundBank.accountNumber}` : ""
  let replacementImeiId = record.replacementImeiId || String(formData.get("replacementImeiId") || "").trim() || null
  const typedImei = String(formData.get("replacementImei") || "").replace(/[\s-]/g, "").trim()

  if (record.outcome === "REPLACEMENT") {
    if (!replacementImeiId && typedImei) {
      const byCode = await prisma.imeiRecord.findFirst({
        where: {
          status: "IN_STOCK",
          branchId: record.branchId,
          OR: [{ imei1: typedImei }, { serialNumber: typedImei }],
        },
      })
      replacementImeiId = byCode?.id ?? null
    }
    if (!replacementImeiId) return { error: "Pick or enter the replacement from In shop stock." }
  }

  if (record.outcome === "REFUND") {
    // The same sum the transaction below pays out: debt on the sale is
    // cancelled first, and only what was actually paid can come back.
    const asked = money(record.returnValue) || money(record.refundAmount) || (record.imei ? money(record.imei.product.sellingPrice) : 0)
    const earlier = sale ? await earlierReturnMoney(prisma, sale.id, record.id) : { value: 0, cashOut: 0 }
    const refundOut = refundSplit({ asked, outcome: record.outcome, sale, earlier }).cashOut
    if (refundOut > 0 && !refundBank && !refundCash) return { error: "Pick Cash or the bank account the refund is paid from." }
    if (refundOut > 0 && refundCash) {
      const cashGate = await assertCashAvailable(record.branchId, refundOut)
      if (!cashGate.ok) return { error: cashGate.error }
    }
  }
  if (record.outcome === "REPLACEMENT") {
    // A replacement chosen now has no agreed balance yet: it is the unit's price
    // less the return value, the same sum the transaction below uses.
    let balance = record.balanceAmount != null ? money(record.balanceAmount) : 0
    if (record.balanceAmount == null && replacementImeiId) {
      const unit = await prisma.imeiRecord.findUnique({ where: { id: replacementImeiId }, include: { product: true } })
      const returnValue = money(record.returnValue) || money(record.refundAmount) || (record.imei ? money(record.imei.product.sellingPrice) : 0)
      balance = unit ? money(unit.product.sellingPrice) - returnValue : 0
    }
    const payBackNow = paidTyped ? Math.min(Math.max(0, paidAmount), Math.max(-balance, 0)) : Math.max(-balance, 0)
    if (payBackNow > 0 && !refundBank && !refundCash) return { error: "Pick Cash or the bank account the difference is paid back from." }
    if (payBackNow > 0 && refundCash) {
      const cashGate = await assertCashAvailable(record.branchId, payBackNow)
      if (!cashGate.ok) return { error: cashGate.error }
    }
  }

  try {
  await prisma.$transaction(async (tx) => {
    const sealed = await tx.stockReturn.updateMany({
      where: { id, status: { not: "COMPLETED" } },
      data: {
        status: "COMPLETED",
        approvedBy: user.id,
        approvedAt: new Date(),
        completedAt: new Date(),
        sentToSupplierAt: record.outcome === "SEND_TO_SUPPLIER" ? new Date() : record.sentToSupplierAt,
        supplierId: record.supplierId || record.imei?.supplierId || null,
        replacementImeiId: replacementImeiId || record.replacementImeiId,
      },
    })
    if (sealed.count !== 1) {
      throw new ConflictError(`${record.returnNumber} was already completed by someone else. Refresh to see it.`)
    }
    // The phone must still be out with the customer (or waiting on a return
    // logged before returns applied themselves). Two saves of one phone's
    // return each passed the "already has an open return" check before either
    // was written, and both applied: the refund went out twice and the phone
    // went back on the shelf twice.
    if (record.imeiId) {
      const stillOut = await tx.imeiRecord.updateMany({
        where: { id: record.imeiId, status: { in: ["SOLD", "RETURNED"] } },
        data: { updatedAt: new Date() },
      })
      if (stillOut.count !== 1) {
        throw new ConflictError(`${record.imei?.imei1 ?? "This phone"} has already come back on another return. Refresh to see it.`)
      }
    }

    if (record.outcome === "REFUND" || record.outcome === "CREDIT_NOTE") {
      await settleReturnMoney(tx, {
        returnId: record.id,
        returnNumber: record.returnNumber,
        customerId: record.customerId,
        customerName: record.customer.name,
        branchId: record.branchId,
        outcome: record.outcome,
        typed: money(record.returnValue) || money(record.refundAmount) || (record.imei ? money(record.imei.product.sellingPrice) : 0),
        sale,
        refundBank: refundBank ? { id: refundBank.id, label: bankLabel } : null,
        refundCash,
      })
    }

    if (record.outcome === "REPAIR" && record.imeiId) {
      await tx.repair.create({
        data: {
          repairNumber: generateDocNumber("RPR"),
          imeiId: record.imeiId,
          customerId: record.customerId,
          branchId: record.branchId,
          userId: user.id,
          issue: record.notes || record.reason,
          status: "PENDING",
        },
      })
      await tx.imeiRecord.update({ where: { id: record.imeiId }, data: { status: "FAULTY" } })
    }

    if (record.outcome === "SEND_TO_SUPPLIER" && record.imeiId && record.imei) {
      await tx.imeiRecord.update({
        where: { id: record.imeiId },
        data: {
          status: "RETURNED_TO_SUPPLIER",
          customerId: null,
          notes: [record.imei.notes, `Sent back to supplier on ${record.returnNumber}`].filter(Boolean).join(" · "),
        },
      })
      const sentBack = await applySupplierReturnMoney(tx, record.imei)
      await recordSupplierReturnLine(tx, {
        reference: record.returnNumber,
        supplierId: record.supplierId || record.imei.supplierId,
        branchId: record.branchId,
        imeiId: record.imeiId,
        productId: record.imei.productId,
        purchaseId: record.imei.purchaseId ?? null,
        cost: sentBack.cost,
        moneyEffect: sentBack.reason,
        source: "CUSTOMER_RETURN",
        userId: user.id,
      })
    }

    if (record.outcome === "REPLACEMENT") {
      const fresh = await tx.imeiRecord.findUnique({
        where: { id: replacementImeiId! },
        include: { product: true },
      })
      if (!fresh || fresh.status !== "IN_STOCK") {
        throw new ConflictError("Replacement must be In shop.")
      }
      if (fresh.branchId !== record.branchId) {
        throw new ConflictError("Replacement must be in the same shop.")
      }

      const returnValue = money(record.returnValue) || money(record.refundAmount) || (record.imei ? money(record.imei.product.sellingPrice) : 0)
      const replacementValue =
        record.replacementValue != null ? money(record.replacementValue) : money(fresh.product.sellingPrice)
      const balance = record.balanceAmount != null ? money(record.balanceAmount) : replacementValue - returnValue
      const receivable = Math.max(balance, 0)
      const payable = Math.max(-balance, 0)
      const collected = Math.min(Math.max(0, paidAmount), receivable || payable)

      await tx.stockReturn.update({
        where: { id: record.id },
        data: {
          replacementImeiId: fresh.id,
          replacementValue: replacementValue.toFixed(2),
          balanceAmount: balance.toFixed(2),
          returnValue: returnValue.toFixed(2),
          refundAmount: returnValue.toFixed(2),
        },
      })

      await claimImei(tx, {
        imeiId: fresh.id,
        branchId: fresh.branchId,
        label: fresh.imei1,
        data: { status: "SOLD", customerId: record.customerId, saleId: record.saleId },
      })
      await drawStock(tx, {
        productId: fresh.productId,
        branchId: fresh.branchId,
        quantity: 1,
        label: fresh.product.name,
        move: { kind: "REPLACEMENT_OUT", reference: record.returnNumber, userId: user.id },
      })
      if (record.imeiId) {
        await tx.imeiRecord.update({
          where: { id: record.imeiId },
          data: { status: record.faultClass === "GOOD_STOCK" ? "IN_STOCK" : "FAULTY", customerId: null, saleId: null },
        })
        if (record.faultClass === "GOOD_STOCK") {
          await returnStock(tx, {
            productId: record.imei!.productId,
            branchId: record.branchId,
            quantity: 1,
            move: { kind: "RETURN_IN", reference: record.returnNumber, userId: user.id },
          })
        }
      }

      if (receivable > 0 && collected > 0) {
        await tx.financeEntry.create({
          data: {
            branchId: record.branchId,
            account: method === "CASH" ? "CASH" : "BANK",
            type: "INCOME",
            amount: collected.toFixed(2),
            reference: record.returnNumber,
            description: `Return receivable · ${record.customer.name} · ${record.returnNumber}`,
            bankAccountId: method === "CASH" ? null : refundBank?.id ?? null,
          },
        })
      }
      const due = Math.max(receivable - collected, 0)
      if (due > 0) {
        const after = await shiftCustomerBalance(tx, record.customerId, due)
        await tx.ledgerEntry.create({
          data: {
            customerId: record.customerId,
            type: "SALE",
            amount: due.toFixed(2),
            balance: money(after.currentBalance).toFixed(2),
            reference: record.returnNumber,
            description: `Return receivable still owed · ${record.returnNumber}`,
          },
        })
      }
      if (payable > 0) {
        const payOut = paidTyped ? Math.min(collected, payable) : payable
        if (payOut > 0) {
          await tx.financeEntry.create({
            data: {
              branchId: record.branchId,
              account: "BANK",
              type: "EXPENSE",
              amount: payOut.toFixed(2),
              reference: record.returnNumber,
              description: `Return payable to ${record.customer.name} from ${bankLabel} · ${record.returnNumber}`,
              bankAccountId: refundBank?.id ?? null,
            },
          })
        }
        await keepOnAccount(tx, {
          customerId: record.customerId,
          amount: payable - payOut,
          reference: record.returnNumber,
          what: `the return ${record.returnNumber}`,
        })
      }
    }

    if (record.outcome !== "REPLACEMENT" && record.outcome !== "REPAIR" && record.outcome !== "SEND_TO_SUPPLIER" && record.imeiId) {
      await tx.imeiRecord.update({
        where: { id: record.imeiId },
        data: {
          status: record.faultClass === "GOOD_STOCK" ? "IN_STOCK" : record.faultClass === "SCRAP_STOCK" ? "DISPOSED" : "FAULTY",
          customerId: null,
        },
      })
      if (record.faultClass === "GOOD_STOCK") {
        await returnStock(tx, {
          productId: record.imei!.productId,
          branchId: record.branchId,
          quantity: 1,
          move: { kind: "RETURN_IN", reference: record.returnNumber, userId: user.id },
        })
      }
    }

    // ── Invoice-item (non-IMEI) stock adjustment on Apply ─────────────────
    // When the return was logged from an invoice line (accessories, cords, etc.)
    // and the item is going back onto the shelf, add its pieces back to stock.
    // Replacements included: the replacement step above puts back a returned
    // phone only, so a returned accessory swapped for another was lost.
    if (record.saleItemId && record.saleItem && !record.imeiId) {
      if (record.faultClass === "GOOD_STOCK") {
        // The stored quantity; older returns carry it in their notes.
        const returnQty = returnQtyOf(record)
        await returnStock(tx, {
          productId: record.saleItem.productId,
          branchId: record.branchId,
          quantity: returnQty,
          move: { kind: "RETURN_IN", reference: record.returnNumber, userId: user.id },
        })
      }
    }

    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "UPDATE",
        entityType: "Return",
        entityId: record.returnNumber,
        newValue: JSON.stringify({
          outcome: record.outcome,
          faultClass: record.faultClass,
          returnValue: record.returnValue,
          replacementValue: record.replacementValue,
          balanceAmount: record.balanceAmount,
        }),
        branchId: record.branchId,
      },
    })
  })
  } catch (error) {
    return { error: shopError(error, "Could not complete return.") }
  }

  // A return logged before approvals were dropped still has its request on
  // Needs approval. Applying it settles that request too.
  await prisma.approval.updateMany({
    where: { entityType: "Return", entityId: record.id, status: "PENDING" },
    data: { status: "APPROVED", approvedBy: user.id, approvedAt: new Date() },
  })
  refreshOps()
  return { success: true }
}

/**
 * Put a finished return's item back on the shelf, ready to sell.
 *
 * Returns used to be logged as faulty unless someone changed the condition
 * box, and an accessory refunded by a manager had no box at all, so returned
 * items sat on the damaged list or vanished from the count and never showed
 * in Shop stock. This puts one such return right, once.
 */
export async function restockReturn(formData: FormData) {
  const user = await requireUser()
  if (!(await can(user.role, "action.return"))) return { error: "You are not allowed to change a return. Ask the main admin." }
  const id = String(formData.get("id") || "")
  const record = await prisma.stockReturn.findUnique({
    where: { id },
    include: { imei: { include: { product: true } }, saleItem: { include: { product: true } } },
  })
  if (!record) return { error: "We could not find that return." }
  if (!(await canReachBranch(user, record.branchId))) return { error: OTHER_SHOP }
  if (record.status !== "COMPLETED") return { error: "Finish this return first (Apply); that puts it back in stock." }
  if (record.faultClass === "GOOD_STOCK") return { error: "This return is already back on the shelf." }
  if (record.outcome === "REPAIR" || record.outcome === "SEND_TO_SUPPLIER") {
    return { error: "This item went to repair or back to the supplier, so it is not in the shop to put on the shelf." }
  }
  if (record.imei && !["FAULTY", "DISPOSED", "RETURNED"].includes(record.imei.status)) {
    return { error: `${record.imei.imei1} is ${record.imei.status.replace(/_/g, " ").toLowerCase()} now, so it cannot be put back from this return.` }
  }
  const qtyMatch = record.notes?.match(/Qty:\s*(\d+)/)
  const pieces = record.saleItem && !record.imeiId ? (qtyMatch ? Number(qtyMatch[1]) : 1) : 0
  const productId = record.imei?.productId ?? record.saleItem?.productId
  if (!productId) return { error: "This return has no item to put back." }

  try {
    await prisma.$transaction(async (tx) => {
      const sealed = await tx.stockReturn.updateMany({
        where: { id, faultClass: { not: "GOOD_STOCK" } },
        data: { faultClass: "GOOD_STOCK" },
      })
      if (sealed.count !== 1) throw new ConflictError("Someone already put this return back on the shelf.")
      if (record.imeiId) {
        await tx.imeiRecord.update({
          where: { id: record.imeiId },
          data: { status: "IN_STOCK", customerId: null, cosmeticGrade: record.imei?.cosmeticGrade === "FAULTY" ? null : record.imei?.cosmeticGrade },
        })
      }
      await returnStock(tx, {
        productId,
        branchId: record.branchId,
        quantity: record.imeiId ? 1 : pieces,
        move: { kind: "RETURN_IN", reference: record.returnNumber, userId: user.id },
      })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Return",
          entityId: record.returnNumber,
          oldValue: JSON.stringify({ faultClass: record.faultClass }),
          newValue: JSON.stringify({ faultClass: "GOOD_STOCK", backOnShelf: record.imeiId ? record.imei?.imei1 : `${pieces} piece(s)` }),
          branchId: record.branchId,
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not put this return back on the shelf.") }
  }
  refreshOps()
  return { success: true }
}

/**
 * The money behind a refund or a credit note: what the customer still owed on
 * the sale is cleared first, only what they really paid can come back, by bank
 * for a refund or as credit to spend at the till for a credit note. Shared by
 * Apply and by a send-back put right, so both settle a return the same way.
 */
/**
 * What we owe a customer after a return or a Swap Deal and did not pay back
 * there and then. It stays on their account as credit (their balance goes
 * below zero), shows on their statement, and the till offers it on their next
 * purchase. Before this the whole difference was always written as paid out,
 * so a customer who left the money with the shop had nothing on their account.
 */
async function keepOnAccount(
  tx: Prisma.TransactionClient,
  args: { customerId: string; amount: number; reference: string; what: string }
) {
  const amount = money(args.amount)
  if (amount <= 0.005) return
  const after = await shiftCustomerBalance(tx, args.customerId, -amount)
  await tx.ledgerEntry.create({
    data: {
      customerId: args.customerId,
      type: "CREDIT_NOTE",
      amount: (-amount).toFixed(2),
      balance: money(after.currentBalance).toFixed(2),
      reference: args.reference,
      description: `${formatCurrency(amount)} owed to them on ${args.what}, kept on their account to use on a later purchase`,
    },
  })
}

async function settleReturnMoney(
  tx: Prisma.TransactionClient,
  args: {
    returnId: string
    returnNumber: string
    customerId: string
    customerName: string
    branchId: string
    outcome: "REFUND" | "CREDIT_NOTE"
    typed: number
    sale: (NonNullable<Parameters<typeof refundSplit>[0]["sale"]> & { id: string; invoiceNumber: string }) | null
    refundBank: { id: string; label: string } | null
    refundCash?: boolean
  }
) {
  // What is returned first cancels what the customer still owes on that
  // sale; only the rest comes back as money, and never more than they paid.
  // This used to read `Math.min(asked, salePaid || asked)`: with nothing
  // paid, `0 || asked` refunded the full value in cash on top of wiping the
  // debt (a ₦520,000 credit sale at Iwo Road would have paid out ₦520,000
  // the shop never received), and on a part-paid sale it both cut the debt
  // and paid the same value out again. Earlier returns on the same sale
  // count too (see refundSplit), and the value is held to what is left of
  // the invoice.
  const sale = args.sale
  const typed = args.typed
  const earlier = sale ? await earlierReturnMoney(tx, sale.id, args.returnId) : { value: 0, cashOut: 0 }
  const split = refundSplit({ asked: typed, outcome: args.outcome, sale, earlier })
  const asked = split.value
  const { debtRelief, cashOut } = split
  if (asked < typed - 0.005) {
    // A return logged before values were limited: keep the record to what
    // the invoice could actually give back.
    await tx.stockReturn.update({
      where: { id: args.returnId },
      data: { returnValue: asked.toFixed(2), refundAmount: asked.toFixed(2) },
    })
  }
  const after = await shiftCustomerBalance(tx, args.customerId, -debtRelief)
  // A balance below zero is money we owe the buyer (a credit note).
  const next = money(after.currentBalance)
  const invoiceRef = sale?.invoiceNumber ? ` on ${sale.invoiceNumber}` : ""
  // Each line says what really happened. A return on a sale nobody paid for
  // only clears the debt; it used to be written as a "Refund", which read as
  // money paid out to a customer who never paid.
  if (debtRelief > 0) {
    await tx.ledgerEntry.create({
      data: {
        customerId: args.customerId,
        type: "ADJUSTMENT",
        amount: (-debtRelief).toFixed(2),
        balance: next.toFixed(2),
        reference: args.returnNumber,
        description: `Returned: ${formatCurrency(debtRelief)} still owed${invoiceRef} cleared. No money paid out`,
      },
    })
  }
  if (cashOut > 0) {
    await tx.ledgerEntry.create({
      data: {
        customerId: args.customerId,
        type: "REFUND",
        amount: (-cashOut).toFixed(2),
        balance: next.toFixed(2),
        reference: args.returnNumber,
        description: `Refund paid to the customer by ${args.refundCash ? "cash" : "bank"}${invoiceRef}. Does not change what they owe`,
      },
    })
  }
  // A credit note gives back what is not cleared off the debt. A refund on
  // a sale paid with a credit note gives that part back as credit too.
  const creditLeft = args.outcome === "CREDIT_NOTE" ? Math.max(0, asked - debtRelief) : split.creditBack
  if (creditLeft > 0) {
    // The credit note takes the balance below zero: we owe them this much,
    // and the till offers it as a way to pay on their next purchase.
    const credited = await shiftCustomerBalance(tx, args.customerId, -creditLeft)
    await tx.ledgerEntry.create({
      data: {
        customerId: args.customerId,
        type: "CREDIT_NOTE",
        amount: (-creditLeft).toFixed(2),
        balance: money(credited.currentBalance).toFixed(2),
        reference: args.returnNumber,
        description: `Credit note for ${formatCurrency(creditLeft)}${invoiceRef}, to use on a later purchase`,
      },
    })
  }
  if (debtRelief <= 0 && cashOut <= 0 && creditLeft <= 0) {
    await tx.ledgerEntry.create({
      data: {
        customerId: args.customerId,
        type: "ADJUSTMENT",
        amount: "0.00",
        balance: next.toFixed(2),
        reference: args.returnNumber,
        description: `Returned${invoiceRef}. Nothing was owed and nothing was paid out`,
      },
    })
  }
  if (cashOut > 0) {
    await tx.financeEntry.create({
      data: {
        branchId: args.branchId,
        account: args.refundCash ? "CASH" : "BANK",
        type: "EXPENSE",
        amount: cashOut.toFixed(2),
        reference: args.returnNumber,
        description: `Refund to ${args.customerName} from ${args.refundCash ? "cash" : args.refundBank?.label ?? "the bank"}`,
        bankAccountId: args.refundBank?.id ?? null,
      },
    })
  }
}

/**
 * A finished return saved as "Send back to the supplier" when the phone in
 * fact stayed in the shop to be sold. The CEO's and the main admin's fix:
 * everything the send-back did is undone. The phone is In shop again and
 * counts in Shop stock, what came off the supplier's bill goes back on it (or
 * the credit with the supplier is taken back), and the send-back leaves the
 * supplier returns report.
 *
 * The customer is settled in the same step, the way Apply settles a refund
 * or a credit note: what they still owe on the invoice is cleared first, and
 * the rest comes back as credit or, for a refund, from a named bank. Putting
 * the phone back without this left the invoice reading it as sold and the
 * customer owing for a phone the shop had back.
 */
export async function undoReturnSendBack(formData: FormData) {
  const user = await requireUser()
  if (!isShopOwner(user.role)) {
    return { error: "Only the CEO or the main admin can change a finished return." }
  }
  const id = String(formData.get("id") || "")
  const why = String(formData.get("editReason") || "").trim()
  if (why.length < 4) return { error: "Say why the return is being changed, for Who did what." }
  const outcomeRaw = String(formData.get("outcome") || "CREDIT_NOTE")
  if (outcomeRaw !== "CREDIT_NOTE" && outcomeRaw !== "REFUND") return { error: "Pick Credit note or Refund." }
  const nextOutcome = outcomeRaw as "CREDIT_NOTE" | "REFUND"
  const typed = money(Number(formData.get("returnValue")))
  if (!Number.isFinite(typed) || typed <= 0) return { error: "Type what the phone is worth to the customer: what it sold for." }

  const record = await prisma.stockReturn.findUnique({
    where: { id },
    include: { imei: { include: { product: true } }, customer: { select: { name: true } } },
  })
  if (!record) return { error: "We could not find that return." }
  if (!(await canReachBranch(user, record.branchId))) return { error: OTHER_SHOP }
  if (record.status !== "COMPLETED" || record.outcome !== "SEND_TO_SUPPLIER") {
    return { error: "Only a finished return that was sent back to the supplier can be changed here." }
  }
  if (!record.imeiId || !record.imei) return { error: "This return has no phone on it to bring back." }
  if (record.imei.status !== "RETURNED_TO_SUPPLIER") {
    return { error: `${record.imei.imei1} is ${record.imei.status.replace(/_/g, " ").toLowerCase()} now, so this return cannot bring it back.` }
  }

  // Send-backs from before the supplier returns report have their line
  // written the first time it is needed.
  await backfillSupplierReturnLines()
  const line = await prisma.supplierReturnLine.findUnique({
    where: { reference_imeiId: { reference: record.returnNumber, imeiId: record.imeiId } },
  })
  if (line?.replacedAt) {
    return { error: `The supplier already sent a replacement for this phone on ${line.replacementRef}. Cancel that replacement bill first if it was booked by mistake.` }
  }
  const cost = line ? money(line.cost) : 0
  const effect = line?.moneyEffect ?? "no-supplier"

  // The customer side: the same sums Apply uses.
  const sale = record.saleId ? await prisma.sale.findUnique({ where: { id: record.saleId } }) : null
  if (record.saleId && !sale) return { error: "We could not find the invoice behind this return." }
  const earlier = sale ? await earlierReturnMoney(prisma, sale.id, record.id) : { value: 0, cashOut: 0 }
  const split = refundSplit({ asked: typed, outcome: nextOutcome, sale, earlier })
  let refundBank: { id: string; label: string } | null = null
  if (nextOutcome === "REFUND" && split.cashOut > 0.005) {
    const bankId = String(formData.get("bankAccountId") || "")
    if (bankId === "CASH") {
      const cashGate = await assertCashAvailable(record.branchId, split.cashOut)
      if (!cashGate.ok) return { error: cashGate.error }
    } else if (bankId) {
    const bank = await prisma.bankAccount.findFirst({ where: { id: bankId, isActive: true }, select: { id: true, bankName: true, accountNumber: true, branchId: true } })
    if (!bank) return { error: "That bank account is no longer on the list. Pick another." }
    if (!(await canReachBranch(user, bank.branchId))) return { error: OTHER_SHOP }
    refundBank = { id: bank.id, label: `${bank.bankName} ${bank.accountNumber}` }
    } else return { error: "Pick Cash or the bank account the refund is paid from." }
  }

  try {
    await prisma.$transaction(async (tx) => {
      const sealed = await tx.stockReturn.updateMany({
        where: { id, status: "COMPLETED", outcome: "SEND_TO_SUPPLIER" },
        data: {
          outcome: nextOutcome,
          faultClass: "GOOD_STOCK",
          returnValue: split.value.toFixed(2),
          refundAmount: split.value.toFixed(2),
          sentToSupplierAt: null,
        },
      })
      if (sealed.count !== 1) throw new ConflictError("Someone already changed this return. Refresh to see it.")

      await settleReturnMoney(tx, {
        returnId: record.id,
        returnNumber: record.returnNumber,
        customerId: record.customerId,
        customerName: record.customer.name,
        branchId: record.branchId,
        outcome: nextOutcome,
        typed: split.value,
        sale,
        refundBank,
        refundCash: String(formData.get("bankAccountId") || "") === "CASH",
      })

      // Take back what the send-back did to the supplier's money.
      if (line && cost > 0 && effect === "bill" && line.purchaseId) {
        const bill = await tx.purchase.findUnique({ where: { id: line.purchaseId }, select: { invoiceNumber: true, returnedAmount: true } })
        if (!bill || money(bill.returnedAmount) < cost - 0.005) {
          throw new ConflictError("The supplier bill no longer shows this phone as sent back, so it cannot be put back on the bill.")
        }
        await tx.purchase.update({
          where: { id: line.purchaseId },
          data: { returnedAmount: { decrement: cost.toFixed(2) } },
        })
      } else if (line && cost > 0 && effect === "house-credit") {
        const house = await tx.supplier.findUnique({ where: { id: line.supplierId }, select: { name: true, creditBalance: true } })
        if (!house || money(house.creditBalance) < cost - 0.005) {
          throw new ConflictError(
            `The ${formatCurrency(cost)} credit with ${house?.name ?? "the supplier"} from this send-back has already been used, so it cannot be taken back here.`
          )
        }
        await tx.supplier.update({
          where: { id: line.supplierId },
          data: { creditBalance: { decrement: cost.toFixed(2) } },
        })
      }
      if (line) {
        const removed = await tx.supplierReturnLine.deleteMany({ where: { id: line.id, replacedAt: null } })
        if (removed.count !== 1) throw new ConflictError("The supplier's replacement for this phone came in meanwhile. Refresh to see it.")
      }

      const back = await tx.imeiRecord.updateMany({
        where: { id: record.imeiId!, status: "RETURNED_TO_SUPPLIER" },
        data: {
          status: "IN_STOCK",
          customerId: null,
          notes: [record.imei!.notes, `Back in the shop: ${record.returnNumber} was not sent to the supplier`].filter(Boolean).join(" · "),
        },
      })
      if (back.count !== 1) throw new ConflictError(`${record.imei!.imei1} was moved by someone else. Refresh to see it.`)
      await returnStock(tx, {
        productId: record.imei!.productId,
        branchId: record.branchId,
        quantity: 1,
        move: { kind: "RETURN_IN", reference: record.returnNumber, userId: user.id },
      })

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Return",
          entityId: record.returnNumber,
          oldValue: JSON.stringify({
            outcome: record.outcome,
            faultClass: record.faultClass,
            returnValue: money(record.returnValue) || money(record.refundAmount),
            imeiStatus: record.imei!.status,
            supplierMoney: line ? { effect, cost } : null,
          }),
          newValue: JSON.stringify({
            outcome: nextOutcome,
            faultClass: "GOOD_STOCK",
            returnValue: split.value,
            debtCleared: split.debtRelief,
            refundPaid: split.cashOut || null,
            imeiStatus: "IN_STOCK",
            supplierMoneyUndone: line && cost > 0 && (effect === "bill" || effect === "house-credit") ? { effect, cost } : null,
            why,
            note: `Return ${record.returnNumber} (${record.customer.name}) changed by ${user.name || user.email}: ${record.imei!.imei1} stayed in the shop, not sent to the supplier.`,
          }),
          branchId: record.branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not change this return. Nothing was changed.") }
  }
  refreshOps()
  revalidatePath("/suppliers")
  revalidatePath("/purchases")
  revalidatePath(`/customers/${record.customerId}`)
  return { success: true }
}

/**
 * A finished return saved as "Repair" when the customer was in fact giving the
 * phone back. A repair leaves the phone theirs and their account as it was
 * (they collect it once fixed), so a buyer on credit went on owing for a
 * phone the shop had kept. The CEO's and the main admin's fix: the repair job
 * is cancelled, the phone becomes the shop's (still faulty, off the shelf),
 * and the customer is settled the way Apply settles a credit note or refund.
 * Only while the phone is still in the shop: one handed back repaired stays a
 * repair.
 */
export async function undoReturnRepair(formData: FormData) {
  const user = await requireUser()
  if (!isShopOwner(user.role)) {
    return { error: "Only the CEO or the main admin can change a finished return." }
  }
  const id = String(formData.get("id") || "")
  const why = String(formData.get("editReason") || "").trim()
  if (why.length < 4) return { error: "Say why the return is being changed, for Who did what." }
  const outcomeRaw = String(formData.get("outcome") || "CREDIT_NOTE")
  if (outcomeRaw !== "CREDIT_NOTE" && outcomeRaw !== "REFUND") return { error: "Pick Credit note or Refund." }
  const nextOutcome = outcomeRaw as "CREDIT_NOTE" | "REFUND"
  const typed = money(Number(formData.get("returnValue")))
  if (!Number.isFinite(typed) || typed <= 0) return { error: "Type what the phone is worth to the customer: what it sold for." }

  const record = await prisma.stockReturn.findUnique({
    where: { id },
    include: { imei: { include: { product: true } }, customer: { select: { name: true } } },
  })
  if (!record) return { error: "We could not find that return." }
  if (!(await canReachBranch(user, record.branchId))) return { error: OTHER_SHOP }
  if (record.status !== "COMPLETED" || record.outcome !== "REPAIR") {
    return { error: "Only a finished return that went to repair can be changed here." }
  }
  if (!record.imeiId || !record.imei) return { error: "This return has no phone on it." }
  if (!["FAULTY", "REPAIRED"].includes(record.imei.status) || record.imei.customerId !== record.customerId) {
    return {
      error: `${record.imei.imei1} is ${statusLabel(record.imei.status).toLowerCase()} now, not waiting in the shop for ${record.customer.name}, so this return cannot be changed.`,
    }
  }
  const handedBack = await prisma.repair.findFirst({
    where: { imeiId: record.imeiId, status: "DELIVERED", updatedAt: { gte: record.createdAt } },
    select: { repairNumber: true },
  })
  if (handedBack) {
    return { error: `${record.imei.imei1} was repaired and handed back on ${handedBack.repairNumber}, so it stays a repair.` }
  }

  const sale = record.saleId ? await prisma.sale.findUnique({ where: { id: record.saleId }, include: { items: true } }) : null
  if (record.saleId && !sale) return { error: "We could not find the invoice behind this return." }
  // Never more than the phone sold for, less its share of any invoice discount.
  const line = sale?.items.find((row) => row.imeiId === record.imeiId)
  if (sale && line) {
    const already = await returnedSoFar(prisma, { saleId: sale.id, saleItemId: line.id, excludeReturnId: record.id })
    const cap = returnValueLimit({ sale, line, quantity: 1, already })
    if (overLimit(typed, cap.limit)) {
      return { error: `The most this return can be worth is ${formatCurrency(cap.limit)}: what it sold for, less other returns on the invoice.` }
    }
  }
  const earlier = sale ? await earlierReturnMoney(prisma, sale.id, record.id) : { value: 0, cashOut: 0 }
  const split = refundSplit({ asked: typed, outcome: nextOutcome, sale, earlier })
  const bankId = String(formData.get("bankAccountId") || "")
  let refundBank: { id: string; label: string } | null = null
  if (nextOutcome === "REFUND" && split.cashOut > 0.005) {
    if (bankId === "CASH") {
      const cashGate = await assertCashAvailable(record.branchId, split.cashOut)
      if (!cashGate.ok) return { error: cashGate.error }
    } else if (bankId) {
      const bank = await prisma.bankAccount.findFirst({ where: { id: bankId, isActive: true }, select: { id: true, bankName: true, accountNumber: true, branchId: true } })
      if (!bank) return { error: "That bank account is no longer on the list. Pick another." }
      if (!(await canReachBranch(user, bank.branchId))) return { error: OTHER_SHOP }
      refundBank = { id: bank.id, label: `${bank.bankName} ${bank.accountNumber}` }
    } else return { error: "Pick Cash or the bank account the refund is paid from." }
  }

  try {
    await prisma.$transaction(async (tx) => {
      const sealed = await tx.stockReturn.updateMany({
        where: { id, status: "COMPLETED", outcome: "REPAIR" },
        data: {
          outcome: nextOutcome,
          faultClass: "FAULTY_STOCK",
          returnValue: split.value.toFixed(2),
          refundAmount: split.value.toFixed(2),
        },
      })
      if (sealed.count !== 1) throw new ConflictError("Someone already changed this return. Refresh to see it.")

      const cancelled = await tx.repair.updateMany({
        where: { imeiId: record.imeiId!, customerId: record.customerId, status: { notIn: ["DELIVERED", "CANCELLED"] } },
        data: { status: "CANCELLED", notes: `Cancelled: ${record.returnNumber} became a ${nextOutcome === "REFUND" ? "refund" : "credit note"}. The phone is the shop's now.` },
      })

      await settleReturnMoney(tx, {
        returnId: record.id,
        returnNumber: record.returnNumber,
        customerId: record.customerId,
        customerName: record.customer.name,
        branchId: record.branchId,
        outcome: nextOutcome,
        typed: split.value,
        sale,
        refundBank,
        refundCash: bankId === "CASH",
      })

      // The shop's now: faulty and off the shelf until someone puts it back.
      const ours = await tx.imeiRecord.updateMany({
        where: { id: record.imeiId!, status: { in: ["FAULTY", "REPAIRED"] }, customerId: record.customerId },
        data: { status: "FAULTY", customerId: null },
      })
      if (ours.count !== 1) throw new ConflictError(`${record.imei!.imei1} was moved by someone else. Refresh to see it.`)

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Return",
          entityId: record.returnNumber,
          oldValue: JSON.stringify({ outcome: record.outcome, returnValue: money(record.returnValue) || money(record.refundAmount), imeiStatus: record.imei!.status }),
          newValue: JSON.stringify({
            outcome: nextOutcome,
            returnValue: split.value,
            debtCleared: split.debtRelief,
            refundPaid: split.cashOut || null,
            repairsCancelled: cancelled.count,
            imeiStatus: "FAULTY",
            why,
            note: `Return ${record.returnNumber} (${record.customer.name}) changed by ${user.name || user.email}: ${record.imei!.imei1} was given back, not left for repair.`,
          }),
          branchId: record.branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not change this return. Nothing was changed.") }
  }
  refreshOps()
  revalidatePath("/repairs")
  revalidatePath(`/customers/${record.customerId}`)
  if (sale) revalidatePath(`/sales/${sale.id}`)
  return { success: true }
}

export async function getSwaps() {
  const user = await requireUser()
  const branchId = await viewBranchFilter(user)
  const rows = await prisma.swap.findMany({
    where: branchId ? { branchId } : undefined,
    include: {
      customer: true,
      oldImei: { include: { product: { include: { brand: true } } } },
      newImei: { include: { product: true } },
      newProduct: true,
      branch: true,
      user: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
  })
  const invoices = await prisma.sale.findMany({
    where: { notes: { contains: "Swap " } },
    select: {
      id: true,
      invoiceNumber: true,
      notes: true,
      user: { select: { name: true } },
      payments: {
        select: { amount: true, method: true, reference: true, bankAccount: { select: { bankName: true, accountNumber: true } } },
      },
    },
  })
  // Money paid out to a customer on a swap is not a payment on the invoice; it
  // is written to the money ledger under the invoice number.
  const payouts = await prisma.financeEntry.findMany({
    where: { reference: { in: invoices.map((sale) => sale.invoiceNumber) }, type: "EXPENSE" },
    select: { reference: true, amount: true, account: true, bankAccount: { select: { bankName: true, accountNumber: true } } },
  })
  const approvers = await prisma.user.findMany({
    where: { id: { in: [...new Set(rows.map((row) => row.approvedBy).filter((id): id is string => Boolean(id)))] } },
    select: { id: true, name: true },
  })
  const approverName = new Map(approvers.map((row) => [row.id, row.name]))
  const bankWords = (bank: { bankName: string; accountNumber: string } | null) => (bank ? `${bank.bankName} ${bank.accountNumber}` : null)

  return rows.map((row) => {
    const invoice = invoices.find((sale) => sale.notes?.includes(row.swapNumber)) ?? null
    const money_: Array<{ direction: "in" | "out"; amount: number; channel: string; bank: string | null; reference: string | null }> = []
    for (const payment of invoice?.payments ?? []) {
      money_.push({
        direction: "in",
        amount: money(payment.amount),
        channel: payment.method === "CASH" ? "Cash" : "Bank",
        bank: bankWords(payment.bankAccount),
        reference: payment.reference,
      })
    }
    for (const out of payouts.filter((entry) => entry.reference === invoice?.invoiceNumber)) {
      money_.push({
        direction: "out",
        amount: money(out.amount),
        channel: out.account === "CASH" ? "Cash" : "Bank",
        bank: bankWords(out.bankAccount),
        reference: null,
      })
    }
    return {
      ...row,
      invoice: invoice ? { id: invoice.id, invoiceNumber: invoice.invoiceNumber } : null,
      startedBy: row.user?.name ?? null,
      // Swap Deals need no approval now: one put through by the person who
      // saved it has no separate approver to show.
      approvedByName: row.approvedBy && row.approvedBy !== row.userId ? approverName.get(row.approvedBy) ?? null : null,
      settledBy: invoice?.user?.name ?? null,
      money: money_,
    }
  })
}

type SwapInSpec = {
  name: string
  brand: string
  category: string
  storage: string | null
  ram: string | null
  color: string | null
  condition: ProductCondition
  tracking: "IMEI" | "SERIAL"
  tradeValue: number
}

/**
 * The item the customer's phone goes onto. The same model, brand, storage and
 * condition reuses the name already on the price list; anything new is added,
 * priced at the swap value until someone sets its selling price.
 */
async function resolveSwapInProduct(spec: SwapInSpec) {
  const lower = (value: string) => value.trim().toLowerCase()
  const candidates = await prisma.product.findMany({
    where: { isActive: true, condition: spec.condition, storage: spec.storage, tracking: spec.tracking },
    include: { brand: true },
  })
  const hit = candidates.find(
    (row) => lower(row.name) === lower(spec.name) && lower(row.brand.name) === lower(spec.brand)
  )
  if (hit) return { productId: hit.id, created: false }

  const brands = await prisma.brand.findMany({ select: { id: true, name: true } })
  const brandId =
    brands.find((row) => lower(row.name) === lower(spec.brand))?.id ??
    (await prisma.brand.create({ data: { name: spec.brand } })).id
  const categories = await prisma.category.findMany({ select: { id: true, name: true } })
  const categoryId =
    categories.find((row) => lower(row.name) === lower(spec.category))?.id ??
    (await prisma.category.create({ data: { name: spec.category } })).id

  const base = makeOpeningSku({ brand: spec.brand, name: spec.name, storage: spec.storage || "", condition: spec.condition })
  let sku = base
  for (let n = 2; await prisma.product.findUnique({ where: { sku }, select: { id: true } }); n += 1) {
    sku = `${base.slice(0, 56)}-${n}`
  }
  const price = Math.max(0, spec.tradeValue).toFixed(2)
  const created = await prisma.product.create({
    data: {
      sku,
      name: spec.name,
      brandId,
      categoryId,
      condition: spec.condition,
      storage: spec.storage,
      ram: spec.ram,
      color: spec.color,
      tracking: spec.tracking,
      costPrice: price,
      minimumPrice: price,
      sellingPrice: price,
      warrantyDays: 0,
      description: "Added from a Swap Deal. Set the selling price on Phones & items.",
    },
  })
  const shops = await prisma.branch.findMany({ where: { isActive: true }, select: { id: true } })
  await prisma.inventory.createMany({
    data: shops.map((shop) => ({ productId: created.id, branchId: shop.id, quantity: 0 })),
  })
  return { productId: created.id, created: true }
}

export async function createSwap(formData: FormData) {
  const user = await requireUser()
  if (!(await can(user.role, "action.swap"))) return { error: "You are not allowed to record a swap. Ask the main admin." }

  const branchId = String(formData.get("branchId") || user.branchId || "")
  const existingCustomerId = String(formData.get("customerId") || "").trim()
  const customerName = String(formData.get("customerName") || "").trim()
  const customerPhone = String(formData.get("customerPhone") || "").trim()
  const oldDeviceId = cleanDeviceId(String(formData.get("oldDeviceId") || formData.get("oldImei1") || ""))
  const oldIdentityKind: UnitIdentityKind =
    String(formData.get("oldIdentityKind") || (looksLikeImei(oldDeviceId) ? "IMEI" : "SERIAL")).toUpperCase() === "SERIAL"
      ? "SERIAL"
      : "IMEI"
  const oldImei2 = cleanDeviceId(String(formData.get("oldImei2") || ""))
  const oldName = String(formData.get("oldProductName") || "").trim().replace(/\s+/g, " ")
  const oldBrand = String(formData.get("oldBrand") || "").trim()
  const oldCategory = String(formData.get("oldCategory") || "").trim() || "Phones"
  const oldStorage = normalizeStorage(String(formData.get("oldStorage") || "")) || null
  const oldRam = String(formData.get("oldRam") || "").trim() || null
  const oldColor = String(formData.get("oldColor") || "").trim() || null
  const oldConditionNotes = String(formData.get("oldConditionNotes") || "").trim() || null
  const newDeviceId = cleanDeviceId(String(formData.get("newDeviceId") || formData.get("newImei1") || ""))
  const newImeiId = String(formData.get("newImeiId") || "")
  let oldProductId = String(formData.get("oldProductId") || "")
  const tradeValue = Number(formData.get("tradeValue") || 0)
  const givenRaw = formData.get("givenValue")
  const condition = parseShopCondition(String(formData.get("oldDeviceCondition") || ""))

  if (!branchId) return { error: "Pick the shop for this Swap Deal." }
  if (!existingCustomerId && (!customerName || !customerPhone)) {
    return { error: "Pick a customer on the list, or type the customer name and phone." }
  }
  const oldCodeProblem = unitCodeProblem(oldIdentityKind, oldDeviceId)
  if (oldCodeProblem) return { error: `Customer's phone: ${oldCodeProblem}` }
  if (oldIdentityKind === "IMEI" && oldImei2) {
    const imei2Problem = unitCodeProblem("IMEI", oldImei2)
    if (imei2Problem) return { error: `Customer's phone IMEI 2: ${imei2Problem}` }
  }
  if (!newImeiId && newDeviceId.length < 5) return { error: "Scan or type the shop device IMEI or serial number going out." }
  if (!condition) return { error: "Pick the condition of the customer's phone." }
  if (!oldProductId) {
    if (!oldName) return { error: "Type the name of the customer's phone, for example iPhone 12 Pro." }
    if (!oldBrand) return { error: "Type the brand of the customer's phone, for example Apple or Samsung." }
    if (!oldStorage) return { error: "Pick the storage of the customer's phone." }
  }
  if (!Number.isFinite(tradeValue) || tradeValue < 0) return { error: "Enter the value of the swap-in item." }

  const scoped = await scopedBranchId(user.role, user.branchId)
  if (scoped && branchId !== scoped) return { error: "You can only record a swap for your own shop." }

  let customer = existingCustomerId
    ? await prisma.customer.findUnique({ where: { id: existingCustomerId } })
    : customerPhone
      ? await prisma.customer.findUnique({ where: { phone: customerPhone } })
      : null

  if (!customer) {
    if (!customerName || !customerPhone) {
      return { error: "Pick a customer on the list, or type the customer name and phone." }
    }
    customer = await prisma.customer.create({
      data: { name: customerName, phone: customerPhone, branchId },
    })
  } else if (!existingCustomerId && customerName && customer.name !== customerName) {
    return { error: `Phone ${customerPhone} already belongs to ${customer.name}. Pick them from the list.` }
  }
  if (scoped && customer.branchId !== scoped && customer.branchId !== branchId) {
    return { error: "That customer belongs to another shop." }
  }

  // A customer often swaps in a phone they bought from us. It comes in on its
  // own record, so its earlier sale stays on its history. A phone still in a
  // shop, or in an open return or Swap Deal, is refused.
  const oldCodes = [oldDeviceId, ...(oldIdentityKind === "IMEI" && oldImei2 ? [oldImei2] : [])]
  const { back: swapInBack, held: swapInHeld } = await sortComingBack(prisma, oldCodes)
  if (swapInHeld.size) return { error: `That phone is already on this system. ${[...new Set(swapInHeld.values())].join(" ")}` }
  if (new Set([...swapInBack.values()].map((unit) => unit.id)).size > 1) {
    return { error: `${oldCodes.join(", ")} belong to two different phones on the system. Check the numbers.` }
  }
  const swapInCameBack = swapInBack.values().next().value ?? null

  const newImei = newImeiId
    ? await prisma.imeiRecord.findUnique({
        where: { id: newImeiId },
        include: { product: true },
      })
    : await prisma.imeiRecord.findFirst({
        where: {
          status: "IN_STOCK",
          branchId,
          OR: [{ imei1: newDeviceId }, { serialNumber: newDeviceId }],
        },
        include: { product: true },
      })
  if (!newImei || newImei.status !== "IN_STOCK") return { error: "That shop device is not In shop." }
  if (newImei.branchId !== branchId) return { error: "That device is not in the selected shop." }

  const reservedTransfer = await reservedTransferImeiSet(branchId)
  const reservedSwap = await reservedSwapImeiSet(branchId)
  if (
    reservedTransfer.has(newImei.imei1) ||
    (newImei.serialNumber && reservedTransfer.has(newImei.serialNumber))
  ) {
    return { error: "That shop device is on a shop-to-shop transfer waiting for accept or reject." }
  }
  if (
    reservedSwap.has(newImei.imei1) ||
    (newImei.serialNumber && reservedSwap.has(newImei.serialNumber))
  ) {
    return { error: "That shop device is already on another Swap Deal waiting for approval." }
  }

  const givenValue =
    givenRaw !== null && String(givenRaw).trim() !== ""
      ? Number(givenRaw)
      : money(newImei.product.sellingPrice)
  if (!Number.isFinite(givenValue) || givenValue < 0) {
    return { error: "Enter the value of the shop item given out." }
  }
  const balance = givenValue - tradeValue

  if (!oldProductId) {
    const resolved = await resolveSwapInProduct({
      name: oldName,
      brand: oldBrand,
      category: oldCategory,
      storage: oldStorage,
      ram: oldRam,
      color: oldColor,
      condition,
      tracking: oldIdentityKind,
      tradeValue,
    })
    oldProductId = resolved.productId
  }
  const swapInLabel = [oldBrand, oldName, oldStorage, shopConditionLabel(condition), oldColor].filter(Boolean).join(" · ")

  // A Swap Deal takes effect the moment it is saved, as a return does: no
  // manager's yes. Managers in some shops took days to say yes while the
  // customer waited. The customer's phone goes onto the shelf, the shop phone
  // leaves, and the balance is paid now or goes on the customer's account, all
  // in one step. Every check (the phone is In shop, the bank, the till) runs
  // first, so a deal is either all done or nothing is saved.
  const plan = await swapMoneyPlan({ branchId, balance, mustSay: true }, formData)
  if ("error" in plan) return plan

  let invoice: { id: string }
  try {
    invoice = await prisma.$transaction(async (tx) => {
      const swapInData = {
        productId: oldProductId,
        branchId,
        customerId: customer.id,
        status: "RECEIVED" as const,
        cosmeticGrade: condition,
        conditionNotes: [oldColor ? `Colour ${oldColor}` : null, oldConditionNotes].filter(Boolean).join(" · ") || null,
        notes: `Swap Deal · ${swapInLabel || shopConditionLabel(condition)} · swap value ${tradeValue}`,
      }
      const incoming = swapInCameBack
        ? await (async () => {
            await bookCameBack(tx, swapInCameBack, {
              data: { ...swapInData, purchaseId: null, supplierId: null },
              reference: `Swap Deal from ${customer.name}`,
              userId: user.id,
            })
            return { id: swapInCameBack.id }
          })()
        : await tx.imeiRecord.create({
            data: {
              ...unitIdentityColumns({ kind: oldIdentityKind, imei1: oldDeviceId, imei2: oldImei2 }),
              ...swapInData,
            },
          })

      const created = await tx.swap.create({
        data: {
          swapNumber: generateDocNumber("SWP"),
          customerId: customer.id,
          oldImeiId: incoming.id,
          oldDeviceCondition: condition,
          tradeValue: tradeValue.toFixed(2),
          newProductId: newImei.productId,
          newProductPrice: givenValue.toFixed(2),
          newImeiId: newImei.id,
          balanceAmount: balance.toFixed(2),
          branchId,
          userId: user.id,
          // No approval: whoever saved it put it through.
          status: "APPROVED",
          approvedBy: user.id,
          approvedAt: new Date(),
          notes: String(formData.get("notes") || "") || null,
        },
        include: SWAP_PARTS,
      })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "Swap",
          entityId: created.swapNumber,
          newValue: JSON.stringify({
            note: `${swapInLabel ? `${swapInLabel} (${oldDeviceId}) ` : ""}in at ₦${tradeValue}, ${newImei.product.name} (${newImei.imei1}) out at ₦${givenValue}. No approval needed.`,
            stockIn: oldDeviceId,
            stockOut: newImei.imei1,
            tradeValue,
            givenValue,
            balance,
          }),
          branchId,
        },
      })
      await moveSwapStock(tx, created, user.id)
      const moved = await tx.swap.findUniqueOrThrow({ where: { id: created.id }, include: SWAP_PARTS })
      return writeSwapInvoice(tx, user.id, moved, plan)
    })
  } catch (error) {
    return { error: shopError(error, "Could not save this Swap Deal. Nothing was saved; try again.") }
  }
  refreshOps()
  return { success: true, redirectTo: `/sales/${invoice.id}` }
}

/**
 * After Needs approval says yes: swap-in hits In shop, shop device leaves.
 * After no: cancel the hold and remove the pending swap-in record.
 */
export async function applySwapApprovalDecision(
  swapId: string,
  status: "APPROVED" | "REJECTED",
  _callerUserId?: string
) {
  // Exported from a server-actions file, so it is a public endpoint of its own.
  // It used to trust whoever called it and the userId they passed: anyone who
  // reached it could approve or reject a Swap Deal in another person's name.
  // The signed-in person is the decider, and they must be allowed to decide.
  const actor = await requireUser()
  if (!(await canApprove(actor.role))) return { error: "You are not allowed to say yes or no to a Swap Deal." }
  const userId = actor.id
  const swap = await prisma.swap.findUnique({
    where: { id: swapId },
    include: { customer: true, newProduct: true, oldImei: true, newImei: true },
  })
  if (!swap) return { error: "We could not find that Swap Deal." }
  if (!(await canReachBranch(actor, swap.branchId))) return { error: OTHER_SHOP }
  if (swap.status !== "PENDING") return { error: "Somebody has already decided on this Swap Deal." }

  try {
    await prisma.$transaction(async (tx) => {
      if (status === "REJECTED") {
        await tx.swap.update({
          where: { id: swap.id },
          data: { status: "REJECTED", approvedBy: userId, approvedAt: new Date() },
        })
        await tx.imeiRecord.update({
          where: { id: swap.oldImeiId },
          data: {
            status: "DISPOSED",
            customerId: null,
            notes: `Swap Deal rejected · ${swap.swapNumber}`,
          },
        })
        await tx.auditLog.create({
          data: {
            userId,
            action: "REJECT",
            entityType: "Swap",
            entityId: swap.swapNumber,
            newValue: JSON.stringify({ status: "REJECTED" }),
            branchId: swap.branchId,
          },
        })
        return
      }

      await moveSwapStock(tx, swap, userId)

      await tx.swap.update({
        where: { id: swap.id },
        data: { status: "APPROVED", approvedBy: userId, approvedAt: new Date() },
      })
      await tx.auditLog.create({
        data: {
          userId,
          action: "APPROVE",
          entityType: "Swap",
          entityId: swap.swapNumber,
          newValue: JSON.stringify({
            status: "APPROVED",
            stockIn: swap.oldImei.imei1,
            stockOut: swap.newImei?.imei1 ?? null,
          }),
          branchId: swap.branchId,
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not apply this Swap Deal decision.") }
  }

  refreshOps()
  return { success: true }
}

export async function completeSwap(formData: FormData) {
  const user = await requireUser()
  return finishSwap(user, formData)
}

const SWAP_PARTS = { customer: true, newProduct: true, oldImei: true, newImei: true } satisfies Prisma.SwapInclude
type SwapWithParts = Prisma.SwapGetPayload<{ include: typeof SWAP_PARTS }>

/**
 * The stock side of a Swap Deal: the customer's phone goes onto the shelf
 * and the shop phone leaves. Done when the deal is saved, and by a manager's
 * yes on a deal still waiting from before approvals were dropped.
 */
async function moveSwapStock(tx: Prisma.TransactionClient, swap: SwapWithParts, userId: string) {
  if (!swap.newImeiId) throw new ConflictError("This Swap Deal has no shop device going out.")

  await claimImei(tx, {
    imeiId: swap.newImeiId,
    branchId: swap.branchId,
    label: "The shop device on this Swap Deal",
    data: {
      status: "SWAPPED",
      customerId: swap.customerId,
      notes: `Left on Swap Deal ${swap.swapNumber}`,
    },
  })
  await drawStock(tx, {
    move: { kind: "SWAP_OUT", reference: swap.swapNumber, userId },
    productId: swap.newProductId,
    branchId: swap.branchId,
    quantity: 1,
    label: swap.newProduct.name,
  })
  await tx.imeiRecord.update({
    where: { id: swap.oldImeiId },
    data: {
      status: "IN_STOCK",
      customerId: null,
      notes: `Swap Deal from ${swap.customer.name} · ${swap.swapNumber}`,
    },
  })
  await returnStock(tx, {
    productId: swap.oldImei.productId,
    branchId: swap.branchId,
    quantity: 1,
    move: { kind: "SWAP_IN", reference: swap.swapNumber, userId },
  })
}

type SwapMoneyPlan = {
  invoiceNumber: string
  receivable: number
  payable: number
  collected: number
  payOut: number
  method: PaymentMethod
  payChannel: ReturnType<typeof shopPayChannel>
  swapBank: { id: string; bankName: string; accountNumber: string } | null
  paymentReference: string | null
}

/**
 * What changes hands on a Swap Deal's balance, read from the form and checked
 * before anything is written: the bank and reference for a transfer, and the
 * till for cash paid out. `mustSay` refuses a balance left unanswered.
 */
async function swapMoneyPlan(
  input: { branchId: string; balance: number; mustSay?: boolean },
  formData: FormData
): Promise<SwapMoneyPlan | { error: string }> {
  const paid = Number(formData.get("paidAmount") || 0)
  // See applyReturn: what we owe and do not pay back now stays as credit.
  const paidTyped = String(formData.get("paidAmount") ?? "").trim() !== ""
  if (input.mustSay && !paidTyped && Math.abs(input.balance) >= 0.005) {
    return { error: "Say whether the balance was paid now or goes on the customer's account." }
  }
  if (paidTyped && (!Number.isFinite(paid) || paid < 0)) return { error: "Type what was paid now as a number." }
  // A Swap Deal is settled in cash or by bank transfer. By transfer, the named
  // bank account the money went into, or came out of, is picked.
  const method = (String(formData.get("method") || "TRANSFER") === "CASH" ? "CASH" : "TRANSFER") as PaymentMethod
  const bankAccountId = String(formData.get("bankAccountId") || "").trim()
  // The transfer description or POS code, so the money can be matched to the
  // bank statement like any other bank payment.
  const paymentReference = String(formData.get("paymentReference") || "").trim() || null

  const receivable = Math.max(input.balance, 0)
  const payable = Math.max(-input.balance, 0)
  const collected = Math.min(Math.max(0, paid), receivable || payable)
  const payOut = paidTyped ? Math.min(collected, payable) : payable
  const payChannel = shopPayChannel(method)
  const movesMoney = (receivable > 0 && collected > 0) || payOut > 0
  const swapBank =
    payChannel !== "CASH" && movesMoney && bankAccountId
      ? await prisma.bankAccount.findFirst({
          where: { id: bankAccountId, isActive: true },
          select: { id: true, bankName: true, accountNumber: true },
        })
      : null
  if (payChannel !== "CASH" && movesMoney && !swapBank) {
    return { error: "Pick the bank account the money went into or came out of." }
  }
  if (payChannel !== "CASH" && movesMoney && !paymentReference) {
    return { error: "Type the payment reference (transfer description or POS code) so this can be matched to the bank." }
  }
  if (payOut > 0 && payChannel === "CASH") {
    const cashGate = await assertCashAvailable(input.branchId, payOut)
    if (!cashGate.ok) return { error: cashGate.error }
  }
  return {
    invoiceNumber: generateDocNumber("INV"),
    receivable,
    payable,
    collected,
    payOut,
    method,
    payChannel,
    swapBank,
    paymentReference: payChannel === "CASH" ? null : paymentReference,
  }
}

/** Write a Swap Deal's invoice and money. Used by Settle and invoice, and by a return of its phone. */
async function finishSwap(user: Awaited<ReturnType<typeof requireUser>>, formData: FormData) {
  const id = String(formData.get("id"))
  const swap = await prisma.swap.findUnique({ where: { id }, include: SWAP_PARTS })
  if (!swap || !swap.newImeiId) return { error: "We could not find that swap." }
  if (!(await canReachBranch(user, swap.branchId))) return { error: OTHER_SHOP }
  if (swap.status === "COMPLETED") return { error: "That swap is already finished." }
  if (swap.status === "PENDING") return putThroughSwap(user, swap, formData)
  if (swap.status !== "APPROVED") return { error: "That Swap Deal was turned down." }
  // Approval already moved both phones. Finishing then only writes the invoice
  // and the money, which has nothing to do with the opening count, so it must
  // not wait for it: Iwo Road's first swap sat approved for days, phone gone,
  // money unrecorded, because this check refused it while opening stock was
  // open. Only the old path that still moves stock here waits for the count.
  const movesStockHere = swap.oldImei.status === "RECEIVED" || swap.newImei?.status === "IN_STOCK"
  if (movesStockHere) {
    const opening = await prisma.openingStock.findUnique({ where: { branchId: swap.branchId }, select: { status: true } })
    if (opening?.status === "OPEN") {
      return { error: "This shop's opening stock is still being counted. Finish the swap once it is closed." }
    }
  }

  const plan = await swapMoneyPlan({ branchId: swap.branchId, balance: money(swap.balanceAmount) }, formData)
  if ("error" in plan) return plan

  let invoice: { id: string }
  try {
    invoice = await prisma.$transaction((tx) => writeSwapInvoice(tx, user.id, swap, plan))
  } catch (error) {
    return { error: shopError(error, "Could not complete this swap.") }
  }

  refreshOps()
  return { success: true, redirectTo: `/sales/${invoice.id}` }
}

/**
 * A Swap Deal saved while deals still waited for a manager's yes. Swap Deals
 * no longer need one, so whoever records swaps puts it through: stock moves
 * and the money is settled in one step, as for a new deal.
 */
async function putThroughSwap(user: Awaited<ReturnType<typeof requireUser>>, swap: SwapWithParts, formData: FormData) {
  if (!(await can(user.role, "action.swap"))) return { error: "You are not allowed to record a swap. Ask the main admin." }
  const plan = await swapMoneyPlan({ branchId: swap.branchId, balance: money(swap.balanceAmount), mustSay: true }, formData)
  if ("error" in plan) return plan

  let invoice: { id: string }
  try {
    invoice = await prisma.$transaction(async (tx) => {
      const opened = await tx.swap.updateMany({
        where: { id: swap.id, status: "PENDING" },
        data: { status: "APPROVED", approvedBy: user.id, approvedAt: new Date() },
      })
      if (opened.count !== 1) {
        throw new ConflictError(`${swap.swapNumber} was already put through by someone else. Refresh to see it.`)
      }
      await moveSwapStock(tx, swap, user.id)
      const moved = await tx.swap.findUniqueOrThrow({ where: { id: swap.id }, include: SWAP_PARTS })
      return writeSwapInvoice(tx, user.id, moved, plan)
    })
  } catch (error) {
    return { error: shopError(error, "Could not put this Swap Deal through.") }
  }
  // Its old request on Needs approval is settled too.
  await prisma.approval.updateMany({
    where: { entityType: "Swap", entityId: swap.id, status: "PENDING" },
    data: { status: "APPROVED", approvedBy: user.id, approvedAt: new Date() },
  })
  refreshOps()
  return { success: true, redirectTo: `/sales/${invoice.id}` }
}

async function writeSwapInvoice(tx: Prisma.TransactionClient, userId: string, swap: SwapWithParts, plan: SwapMoneyPlan) {
  const { invoiceNumber, receivable, payable, collected, payOut, method, payChannel, swapBank, paymentReference } = plan
  const swapBankLabel = swapBank ? ` · ${swapBank.bankName} ${swapBank.accountNumber}` : ""
  const sealed = await tx.swap.updateMany({
    where: { id: swap.id, status: "APPROVED" },
    data: {
      status: "COMPLETED",
      completedAt: new Date(),
      notes: [swap.notes, `Invoice ${invoiceNumber}`].filter(Boolean).join(" · "),
    },
  })
  if (sealed.count !== 1) {
    throw new ConflictError(`${swap.swapNumber} was already completed by someone else. Refresh to see it.`)
  }

  // Legacy path: older swaps may still have stock waiting if approval only flipped status.
  if (swap.oldImei.status === "RECEIVED") {
    await tx.imeiRecord.update({
      where: { id: swap.oldImeiId },
      data: {
        status: "IN_STOCK",
        customerId: null,
        notes: `Swap Deal from ${swap.customer.name} · ${swap.swapNumber}`,
      },
    })
    await returnStock(tx, {
      productId: swap.oldImei.productId,
      branchId: swap.branchId,
      quantity: 1,
      move: { kind: "SWAP_IN", reference: swap.swapNumber, userId },
    })
  }
  if (swap.newImei?.status === "IN_STOCK") {
    await claimImei(tx, {
      imeiId: swap.newImeiId!,
      branchId: swap.branchId,
      label: "The shop device on this Swap Deal",
      data: { status: "SOLD", customerId: swap.customerId },
    })
    await drawStock(tx, {
      move: { kind: "SWAP_OUT", reference: swap.swapNumber, userId },
      productId: swap.newProductId,
      branchId: swap.branchId,
      quantity: 1,
      label: swap.newProduct.name,
    })
  } else {
    await tx.imeiRecord.update({
      where: { id: swap.newImeiId! },
      data: { status: "SOLD", customerId: swap.customerId },
    })
  }

  const sale = await tx.sale.create({
    data: {
      invoiceNumber,
      branchId: swap.branchId,
      userId,
      customerId: swap.customerId,
      saleType: "RETAIL",
      status: "COMPLETED",
      subtotal: receivable.toFixed(2),
      // The trade-in is already taken off on the line below. Taking it off
      // the invoice again made subtotal less discount disagree with the total.
      discount: "0.00",
      totalAmount: receivable.toFixed(2),
      paidAmount: receivable > 0 ? collected.toFixed(2) : "0.00",
      paymentMethod: receivable > 0 && collected < receivable ? "CREDIT" : method,
      notes: `Swap ${swap.swapNumber}`,
      items: {
        create: {
          productId: swap.newProductId,
          imeiId: swap.newImeiId,
          quantity: 1,
          unitPrice: money(swap.newProductPrice).toFixed(2),
          discount: money(swap.tradeValue).toFixed(2),
          totalPrice: receivable.toFixed(2),
          // Profit everywhere is line amount less line cost. The line only
          // carries what the customer pays in money; the rest of the price
          // was paid with the phone they traded in, which goes onto the shelf
          // as stock. So the cost here is the new phone's cost less that
          // part, and the profit comes out as price less cost, as for any
          // sale. Left at 0, the whole balance read as profit.
          costPrice: (money(swap.newProduct.costPrice) - (money(swap.newProductPrice) - receivable)).toFixed(2),
        },
      },
      payments:
        receivable > 0 && collected > 0
          ? {
              create: {
                amount: collected.toFixed(2),
                method,
                bankAccountId: swapBank?.id ?? null,
                reference: paymentReference,
                receivedByUserId: userId,
              },
            }
          : undefined,
    },
  })

  await tx.imeiRecord.update({
    where: { id: swap.newImeiId! },
    data: { saleId: sale.id },
  })

  const due = Math.max(receivable - collected, 0)
  if (due > 0) {
    const after = await shiftCustomerBalance(tx, swap.customerId, due)
    await tx.ledgerEntry.create({
      data: {
        customerId: swap.customerId,
        type: "SALE",
        amount: due.toFixed(2),
        balance: money(after.currentBalance).toFixed(2),
        reference: invoiceNumber,
        description: `Swap receivable ${swap.swapNumber}`,
      },
    })
  }
  if (receivable > 0 && collected > 0) {
    await tx.financeEntry.create({
      data: {
        branchId: swap.branchId,
        account: payChannel === "CASH" ? "CASH" : "BANK",
        type: "INCOME",
        amount: collected.toFixed(2),
        reference: invoiceNumber,
        description: `Swap receivable ${swap.swapNumber}${swapBankLabel}${paymentReference ? ` · ref ${paymentReference}` : ""}`,
        bankAccountId: swapBank?.id ?? null,
      },
    })
  }
  if (payOut > 0) {
    await tx.financeEntry.create({
      data: {
        branchId: swap.branchId,
        account: payChannel === "CASH" ? "CASH" : "BANK",
        type: "EXPENSE",
        amount: payOut.toFixed(2),
        reference: invoiceNumber,
        description: `Swap payable to ${swap.customer.name} · ${swap.swapNumber}${swapBankLabel}${paymentReference ? ` · ref ${paymentReference}` : ""}`,
        bankAccountId: swapBank?.id ?? null,
      },
    })
  }
  await keepOnAccount(tx, {
    customerId: swap.customerId,
    amount: payable - payOut,
    reference: invoiceNumber,
    what: `Swap Deal ${swap.swapNumber}`,
  })

  await tx.auditLog.create({
    data: {
      userId,
      action: "UPDATE",
      entityType: "Swap",
      entityId: swap.swapNumber,
      newValue: JSON.stringify({ invoiceNumber, collected, receivable, payable, paidOut: payOut, keptOnAccount: payable - payOut }),
      branchId: swap.branchId,
    },
  })
  return sale
}

export async function getRepairs() {
  const user = await requireUser()
  const branchId = await viewBranchFilter(user)
  return prisma.repair.findMany({
    where: branchId ? { branchId } : undefined,
    include: { imei: { include: { product: true } }, customer: true, branch: true, user: { select: { id: true, name: true, email: true, role: true, branchId: true } } },
    orderBy: { createdAt: "desc" },
  })
}

export async function createRepair(formData: FormData) {
  const user = await requireUser()
  if (!(await can(user.role, "action.repair"))) return { error: "You are not allowed to open a repair. Ask the main admin." }
  const imei1 = String(formData.get("imei1") ?? "").trim()
  const imei = await prisma.imeiRecord.findUnique({ where: { imei1 } })
  if (!imei) return { error: "We could not find that IMEI." }
  if (["SOLD", "IN_STOCK", "RETURNED", "REPAIRED"].includes(imei.status) === false) {
    return { error: `${imei1} cannot go on the bench from ${imei.status}.` }
  }

  await prisma.$transaction(async (tx) => {
    await tx.repair.create({
      data: {
        repairNumber: generateDocNumber("RPR"),
        imeiId: imei.id,
        customerId: imei.customerId,
        branchId: imei.branchId,
        userId: user.id,
        issue: String(formData.get("issue") || "Diagnosis required"),
        notes: String(formData.get("notes") || "") || null,
      },
    })
    await tx.imeiRecord.update({ where: { id: imei.id }, data: { status: "FAULTY" } })
    if (imei.status === "IN_STOCK") {
      await tx.inventory.update({
        where: { productId_branchId: { productId: imei.productId, branchId: imei.branchId } },
        data: { quantity: { decrement: 1 } },
      })
      await recordMovement(tx, {
        productId: imei.productId,
        branchId: imei.branchId,
        quantity: -1,
        move: { kind: "REPAIR_OUT", reference: imei1, userId: user.id },
      })
    }
    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "CREATE",
        entityType: "Repair",
        entityId: imei1,
        oldValue: imei.status,
        newValue: "FAULTY",
        branchId: imei.branchId,
      },
    })
  })
  refreshOps()
  return { success: true }
}

export async function advanceRepair(formData: FormData) {
  const user = await requireUser()
  const id = String(formData.get("id"))
  const status = String(formData.get("status")) as RepairStatus
  const repair = await prisma.repair.findUnique({
    where: { id },
    include: { customer: true, imei: { include: { product: true } } },
  })
  if (!repair) return { error: "We could not find that repair." }
  if (!(await canReachBranch(user, repair.branchId))) return { error: OTHER_SHOP }

  const nextCost = formData.get("repairCost") ? Number(formData.get("repairCost")) : money(repair.repairCost)
  const closing = status === "COMPLETED" || status === "DELIVERED"

  try {
  await prisma.$transaction(async (tx) => {
    // Only move the job on from the state this screen was showing. A second
    // click on Delivered used to charge the customer again and put the phone
    // back on the shelf a second time.
    const advanced = await tx.repair.updateMany({
      where: { id, status: repair.status },
      data: {
        status,
        diagnosis: String(formData.get("diagnosis") || repair.diagnosis || "") || null,
        repairCost: nextCost ? nextCost.toFixed(2) : repair.repairCost,
        completedAt: closing ? new Date() : repair.completedAt,
      },
    })
    if (advanced.count !== 1) {
      throw new ConflictError(`${repair.repairNumber} was already moved on by someone else. Refresh to see where it is now.`)
    }

    if (closing) {
      const shopUnit = !repair.customerId
      await tx.imeiRecord.update({
        where: { id: repair.imeiId },
        data: {
          status: shopUnit && status === "DELIVERED" ? "IN_STOCK" : "REPAIRED",
        },
      })
      if (shopUnit && status === "DELIVERED") {
        await returnStock(tx, {
          productId: repair.imei.productId,
          branchId: repair.branchId,
          quantity: 1,
          move: { kind: "REPAIR_IN", reference: repair.repairNumber, userId: user.id },
        })
      }
      if (status === "DELIVERED" && repair.customerId && nextCost > 0 && repair.status !== "DELIVERED") {
        const after = await shiftCustomerBalance(tx, repair.customerId, nextCost)
        // The charge goes on the customer's account; the money is counted when
        // it is collected. A cash line was also written here as if the cash had
        // already been paid, while the customer was put down as owing it.
        await tx.ledgerEntry.create({
          data: {
            customerId: repair.customerId,
            type: "SALE",
            amount: nextCost.toFixed(2),
            balance: money(after.currentBalance).toFixed(2),
            reference: repair.repairNumber,
            description: `Repair ${repair.repairNumber} · ${repair.imei.product.name}`,
          },
        })
      }
    }

    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "UPDATE",
        entityType: "Repair",
        entityId: repair.repairNumber,
        oldValue: repair.status,
        newValue: JSON.stringify({ status, cost: nextCost }),
        branchId: repair.branchId,
      },
    })
  })
  } catch (error) {
    return { error: shopError(error, "Could not move this repair on.") }
  }
  refreshOps()
  if (repair.customerId) revalidatePath(`/customers/${repair.customerId}`)
  return { success: true }
}

export async function getTransfers() {
  const user = await requireUser()
  const branchId = await viewBranchFilter(user)
  const rows = await prisma.stockTransfer.findMany({
    where: branchId
      ? { OR: [{ fromBranchId: branchId }, { toBranchId: branchId }] }
      : undefined,
    include: {
      fromBranch: true,
      toBranch: true,
      user: { select: { id: true, name: true, email: true, role: true, branchId: true } },
      receivedByUser: { select: { id: true, name: true, email: true } },
      items: { include: { product: true } },
    },
    orderBy: { createdAt: "desc" },
  })
  // Who accepted or rejected each closed transfer. Saved on the transfer since
  // the receiving shop's name went on the page; older ones are read from the
  // accept or reject line in Who did what.
  const undecided = rows.filter((row) => !row.receivedByUserId && (row.status === "RECEIVED" || row.status === "CANCELLED"))
  const decidedEarlier = undecided.length
    ? await prisma.auditLog.findMany({
        where: {
          entityType: "StockTransfer",
          action: "UPDATE",
          entityId: { in: undecided.map((row) => row.transferNumber) },
          OR: [{ newValue: { contains: '"RECEIVED"' } }, { newValue: { contains: '"CANCELLED"' } }],
        },
        select: { entityId: true, createdAt: true, user: { select: { name: true, email: true } } },
        orderBy: { createdAt: "asc" },
      })
    : []
  const deciderFromTrail = new Map<string, string>()
  for (const entry of decidedEarlier) {
    const who = entry.user?.name || entry.user?.email
    if (entry.entityId && who) deciderFromTrail.set(entry.entityId, who)
  }

  const serials = rows.flatMap((row) => parseTransferIds(row.notes ?? ""))
  const records = serials.length
    ? await prisma.imeiRecord.findMany({
        where: { OR: [{ imei1: { in: serials } }, { serialNumber: { in: serials } }] },
        include: { product: true },
      })
    : []
  return rows.map((row) => {
    const arrived = parseLabelledIds(row.notes ?? "", "Arrived")
    return {
      ...row,
      imeis: parseTransferIds(row.notes ?? "")
        .map((code) => records.find((item) => item.imei1 === code || item.serialNumber === code))
        .filter((item): item is (typeof records)[number] => Boolean(item)),
      /** Phones accepted at the receiving shop, for a transfer that was accepted in part. */
      arrivedImeis: row.status === "RECEIVED" && /\nArrived:|\nStayed at /.test(row.notes ?? "") ? arrived : null,
      /** Why it was turned back, written by whoever rejected it. */
      rejectedBecause: (row.notes ?? "").split("\n").find((line) => line.startsWith("Rejected: "))?.slice("Rejected: ".length) ?? null,
      /** Who sent it. */
      sentBy: row.user?.name || row.user?.email || null,
      /**
       * Who decided it at the receiving shop: accepted it (RECEIVED) or turned
       * it back (CANCELLED). Null while it waits.
       */
      receivedBy:
        row.receivedByUser?.name ||
        row.receivedByUser?.email ||
        (row.status === "RECEIVED" || row.status === "CANCELLED" ? deciderFromTrail.get(row.transferNumber) ?? null : null),
    }
  })
}

type TransferOutcome = { error?: string; errors?: string[]; success?: boolean }

export async function createTransfer(formData: FormData): Promise<TransferOutcome> {
  const user = await requireUser()
  let outcome: TransferOutcome
  try {
    outcome = await submitTransfer(formData)
  } catch (error) {
    outcome = { error: shopError(error, "Could not submit this transfer. Nothing left the shop.") }
  }
  // A refused transfer used to leave no trace: only the person at the screen
  // ever saw why. It goes into Who did what with the reason, so a shop that
  // cannot send stock can be put right without guessing.
  if (outcome.error) {
    const picked = String(formData.get("selectedImeis") || "").split(/[\s,;]+/).filter(Boolean).length
    await writeAudit({
      userId: user.id,
      action: "CREATE",
      entityType: "StockTransfer",
      entityId: "Refused",
      newValue: JSON.stringify({
        reason: outcome.error,
        reasons: outcome.errors?.slice(0, 10),
        fromBranchId: String(formData.get("fromBranchId") || ""),
        toBranchId: String(formData.get("toBranchId") || ""),
        phones: picked,
        accessoryLines: String(formData.get("accessoryLines") || "").slice(0, 500),
      }),
      branchId: String(formData.get("fromBranchId") || "") || user.branchId,
      success: false,
    }).catch(() => {})
  }
  return outcome
}

async function submitTransfer(formData: FormData): Promise<TransferOutcome> {
  const user = await requireUser()
  if (!(await can(user.role, "action.transfer"))) return { error: "You are not allowed to send goods to another shop. Ask the main admin." }
  const fromBranchId = String(formData.get("fromBranchId") || "")
  const toBranchId = String(formData.get("toBranchId") || "")
  if (!fromBranchId || !toBranchId) return { error: "Pick the sending shop and the receiving shop." }
  if (fromBranchId === toBranchId) return { error: `Choose two different ${edition.id === "stockvaults" ? "" : "Abu Twins "}shops.` }

  const scoped = await scopedBranchId(user.role, user.branchId)
  if (scoped && fromBranchId !== scoped) return { error: "You can only send from your own shop." }
  const receiving = await prisma.branch.findFirst({ where: { id: toBranchId, isActive: true }, select: { id: true } })
  if (!receiving) return { error: "That receiving shop is not open. Pick another shop." }

  const selectedImeis = [
    ...new Set(
      String(formData.get("selectedImeis") || "")
        .split(/[\s,;]+/)
        .map((row) => row.trim())
        .filter(Boolean)
    ),
  ]
  let accessoryPicks: Array<{ productId: string; quantity: number }> = []
  try {
    const raw = String(formData.get("accessoryLines") || "").trim()
    if (raw) {
      const parsed = JSON.parse(raw) as Array<{ productId?: string; quantity?: number }>
      accessoryPicks = parsed
        .map((row) => ({
          productId: String(row.productId || ""),
          quantity: Math.floor(Number(row.quantity) || 0),
        }))
        .filter((row) => row.productId && row.quantity > 0)
    }
  } catch {
    return { error: "The selected accessory lines could not be read. Try again." }
  }

  const file = formData.get("file")
  const hasFile = file instanceof File && file.size > 0
  if (!selectedImeis.length && !accessoryPicks.length && !hasFile) {
    return { error: "Select the items to send, or upload a CSV list." }
  }

  const products = await prisma.product.findMany({ where: { isActive: true } })
  const bySku = new Map(products.map((row) => [row.sku.toLowerCase(), row]))
  const byName = new Map<string, typeof products>()
  for (const product of products) {
    const key = product.name.toLowerCase()
    const list = byName.get(key) ?? []
    list.push(product)
    byName.set(key, list)
  }

  type PhoneLine = { imei1: string; productId: string; color: string; extra: string }
  const phones: PhoneLine[] = []
  const accessoryQty = new Map<string, number>()
  const seen = new Set<string>()
  const errors: string[] = []

  if (selectedImeis.length || accessoryPicks.length) {
    if (selectedImeis.length) {
      const records = await prisma.imeiRecord.findMany({
        where: {
          OR: [{ imei1: { in: selectedImeis } }, { serialNumber: { in: selectedImeis } }],
        },
        include: { product: true },
      })
      const byCode = new Map<string, (typeof records)[number]>()
      for (const record of records) {
        for (const key of [record.imei1, record.serialNumber]) {
          if (key && !byCode.has(key)) byCode.set(key, record)
        }
      }
      for (const code of selectedImeis) {
        if (seen.has(code)) {
          errors.push(`${code} is listed twice.`)
          continue
        }
        seen.add(code)
        const record = byCode.get(code)
        if (!record) {
          errors.push(`${code} is not on this system.`)
          continue
        }
        if (record.status !== "IN_STOCK" || record.branchId !== fromBranchId) {
          errors.push(`${record.imei1} is not In shop at the sending shop.`)
          continue
        }
        phones.push({ imei1: record.imei1, productId: record.productId, color: "", extra: "" })
      }
    }
    for (const pick of accessoryPicks) {
      const product = products.find((row) => row.id === pick.productId)
      if (!product) {
        errors.push("One selected accessory is not on the active list.")
        continue
      }
      if (product.tracking !== "NONE") {
        errors.push(`${product.name} needs an IMEI. Select the phone number instead.`)
        continue
      }
      accessoryQty.set(product.id, (accessoryQty.get(product.id) ?? 0) + pick.quantity)
    }
  } else if (hasFile && file instanceof File) {
    if (file.size > 2_000_000) return { error: "That file is too big. Use a file under 2 MB." }
    let rows: Record<string, string>[]
    try {
      rows = await readTableFile(file)
    } catch {
      return { error: "We could not read that file. Save it as CSV or Excel and try again." }
    }
    if (!rows.length) return { error: "There is nothing under the header line in that file." }
    if (rows.length > 200) return { error: "Send up to 200 lines at a time." }

    const codes = rows
      .map((row) => cell(row, "imei", "imei1", "phone") || cell(row, "serial", "serial_number", "sn"))
      .filter(Boolean)
    const codeRecords = codes.length
      ? await prisma.imeiRecord.findMany({
          where: {
            OR: [{ imei1: { in: codes } }, { imei2: { in: codes } }, { serialNumber: { in: codes } }],
          },
          include: { product: true },
        })
      : []
    const byCode = new Map<string, (typeof codeRecords)[number]>()
    for (const record of codeRecords) {
      for (const key of [record.imei1, record.imei2, record.serialNumber]) {
        if (key && !byCode.has(key)) byCode.set(key, record)
      }
    }

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      const line = index + 2
      const imei = cell(row, "imei", "imei1", "phone")
      const serial = cell(row, "serial", "serial_number", "sn")
      const sku = cell(row, "item_code", "sku", "code")
      const name = cell(row, "name", "product", "item")
      const color = cell(row, "color")
      const extra = cell(row, "notes", "note", "remark")
      const qtyRaw = cell(row, "quantity", "qty", "pieces")
      const code = imei || serial

      if (!code && !sku && !name) continue

      if (code) {
        if (seen.has(code)) {
          errors.push(`Line ${line}: ${code} is listed twice.`)
          continue
        }
        seen.add(code)
        const record = byCode.get(code)
        if (!record) {
          errors.push(`Line ${line}: ${code} is not on this system.`)
          continue
        }
        if (record.status !== "IN_STOCK" || record.branchId !== fromBranchId) {
          errors.push(`Line ${line}: ${record.imei1} is not In shop at the sending shop.`)
          continue
        }
        if (sku && record.product.sku.toLowerCase() !== sku.toLowerCase()) {
          errors.push(`Line ${line}: ${record.imei1} belongs to ${record.product.sku}, not ${sku}.`)
          continue
        }
        phones.push({ imei1: record.imei1, productId: record.productId, color, extra })
        continue
      }

      const product =
        (sku ? bySku.get(sku.toLowerCase()) : undefined) ??
        (name && byName.get(name.toLowerCase())?.length === 1 ? byName.get(name.toLowerCase())![0] : undefined)
      if (!product) {
        errors.push(`Line ${line}: pick a known item code for this accessory, or put an IMEI on a phone line.`)
        continue
      }
      if (product.tracking !== "NONE") {
        errors.push(`Line ${line}: ${product.name} needs an IMEI or serial. Put the number in the IMEI or serial column.`)
        continue
      }
      const quantity = Number(qtyRaw || 0)
      if (!Number.isFinite(quantity) || quantity < 1) {
        errors.push(`Line ${line}: type how many ${product.name} pieces are leaving.`)
        continue
      }
      accessoryQty.set(product.id, (accessoryQty.get(product.id) ?? 0) + quantity)
    }
  }

  if (errors.length) return { error: errors[0], errors }
  if (!phones.length && accessoryQty.size === 0) {
    return { error: "Select at least one phone or accessory to transfer." }
  }

  if (phones.length + [...accessoryQty.values()].reduce((sum, n) => sum + n, 0) > 200) {
    return { error: "Send up to 200 units at a time." }
  }

  const qtyByProduct = new Map<string, number>()
  for (const phone of phones) {
    qtyByProduct.set(phone.productId, (qtyByProduct.get(phone.productId) ?? 0) + 1)
  }
  for (const [productId, quantity] of accessoryQty) {
    qtyByProduct.set(productId, (qtyByProduct.get(productId) ?? 0) + quantity)
  }

  const sendingStock = await prisma.inventory.findMany({
    where: { branchId: fromBranchId, productId: { in: [...qtyByProduct.keys()] } },
    select: { productId: true, quantity: true },
  })
  const heldByProduct = new Map(sendingStock.map((row) => [row.productId, row.quantity]))
  // Pieces already promised to a waiting transfer cannot be promised again.
  const promised = await reservedPiecesOnTransfer(prisma, fromBranchId, [...accessoryQty.keys()])
  for (const [productId, quantity] of qtyByProduct) {
    const free = (heldByProduct.get(productId) ?? 0) - (promised.get(productId) ?? 0)
    if (free < quantity) {
      const product = products.find((row) => row.id === productId)
      return {
        error: promised.get(productId)
          ? `${product?.name ?? "This item"}: only ${Math.max(0, free)} are free. ${promised.get(productId)} are already on a transfer waiting for an answer.`
          : `${product?.name ?? "This item"} does not have ${quantity} In shop at the sending shop.`,
      }
    }
  }

  const imeis = phones.map((row) => row.imei1)
  const reserved = await reservedTransferImeiSet(fromBranchId)
  for (const imei1 of imeis) {
    if (reserved.has(imei1)) {
      return { error: `${imei1} is already on a shop-to-shop transfer waiting for the other shop to accept or reject.` }
    }
  }

  const transferNumber = generateDocNumber("TRF")

  // Stock stays In shop at the sending shop until the receiving shop accepts.
  // Reject cancels with no shelf move. Accept is when the stock leaves.
  let transfer: { transferNumber: string }
  try {
    transfer = await prisma.$transaction(async (tx) => {
      const created = await tx.stockTransfer.create({
        data: {
          transferNumber,
          fromBranchId,
          toBranchId,
          userId: user.id,
          status: "PENDING",
          sentAt: null,
          notes: imeis.length
            ? `IMEIs: ${imeis.join(",")}`
            : String(formData.get("notes") || "") || "Shop to shop transfer",
          items: {
            create: [...qtyByProduct.entries()].map(([productId, quantity]) => ({ productId, quantity })),
          },
        },
      })

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "StockTransfer",
          entityId: created.transferNumber,
          newValue: JSON.stringify({
            fromBranchId,
            toBranchId,
            status: "PENDING",
            imeis,
            items: [...qtyByProduct.entries()],
            note: "Submitted. Stock stays In shop at the sending shop until accept or reject.",
          }),
          branchId: fromBranchId,
        },
      })
      return created
    })
  } catch (error) {
    return { error: shopError(error, "Could not submit this transfer. Nothing left the shop.") }
  }

  // The receiving shop, and the CEO and main admin who may also accept it.
  const destStaff = await prisma.user.findMany({
    where: { isActive: true, OR: [{ branchId: toBranchId }, { role: { in: ["CEO", "SUPER_ADMIN"] } }] },
  })
  for (const staff of destStaff) {
    await notify(
      staff.id,
      "Shop to shop transfer waiting",
      `${transfer.transferNumber} · accept or reject. Stock is still In shop at the sending shop.`,
      "/transfers",
      "TRANSFER"
    )
  }
  refreshOps()
  return { success: true }
}


/** Tell the person who sent a transfer, and their shop's manager, what became of it. */
async function tellSender(transfer: { userId: string; fromBranchId: string; transferNumber: string; toBranch: { name: string } }, title: string, message: string) {
  const managers = await prisma.user.findMany({
    where: { isActive: true, role: "BRANCH_MANAGER", branchId: transfer.fromBranchId },
    select: { id: true },
  })
  for (const id of new Set([transfer.userId, ...managers.map((row) => row.id)])) {
    await notify(id, title, message, "/transfers", "TRANSFER")
  }
}

export async function receiveTransfer(formData: FormData) {
  const user = await requireUser()
  if (!(await can(user.role, "action.transfer"))) return { error: "You are not allowed to receive goods from another shop. Ask the main admin." }
  const id = String(formData.get("id") || "")
  const transfer = await prisma.stockTransfer.findUnique({
    where: { id },
    include: { items: { include: { product: true } }, toBranch: true, fromBranch: true },
  })
  if (!transfer) return { error: "We could not find that send." }
  if (transfer.status === "RECEIVED") return { error: "This transfer has already been accepted." }
  if (transfer.status === "CANCELLED") return { error: "This transfer was rejected. Nothing to accept." }
  if (!mayDecideTransfer(user, transfer.toBranchId)) {
    return { error: `Only ${transferDeciders(transfer.toBranch.name)} can accept this transfer.` }
  }

  // What arrived. Phones: those ticked on the list, or typed / scanned by any
  // of their numbers. Pieces: the quantity typed beside each line (all of it
  // when the box is left alone). Anything not accepted stays with the sending
  // shop, which may sell it on the receiving shop's behalf; a transfer no
  // longer has to arrive whole to be accepted.
  const expected = parseTransferIds(transfer.notes ?? "")
  const units = expected.length
    ? await prisma.imeiRecord.findMany({
        where: { imei1: { in: expected } },
        select: { imei1: true, imei2: true, serialNumber: true, status: true, branchId: true, productId: true },
      })
    : []
  const phoneByCode = new Map<string, string>()
  for (const unit of units) {
    for (const code of [unit.imei1, unit.imei2, unit.serialNumber]) if (code) phoneByCode.set(code, unit.imei1)
  }
  const scanned = parseScannedCodes(String(formData.get("imeis") || ""))
  const strangers = scanned.filter((code) => !phoneByCode.has(code) && !expected.includes(code))
  if (strangers.length) {
    return { error: `${strangers.slice(0, 5).join(", ")} ${strangers.length === 1 ? "is" : "are"} not on this transfer.` }
  }
  const arrivedSet = new Set(scanned.map((code) => phoneByCode.get(code) ?? code))
  const arrived = expected.filter((imei) => arrivedSet.has(imei))
  const leftBehind = expected.filter((imei) => !arrivedSet.has(imei))

  const pendingStyle = transfer.status === "PENDING"
  // A phone sold or moved at the sending shop since the transfer was made
  // cannot be received. Say which, so it can be unticked.
  const unitByImei = new Map(units.map((unit) => [unit.imei1, unit]))
  const gone = arrived.filter((imei) => {
    const unit = unitByImei.get(imei)
    if (!unit) return true
    return pendingStyle
      ? unit.status !== "IN_STOCK" || unit.branchId !== transfer.fromBranchId
      : unit.status !== "TRANSFERRED"
  })
  if (gone.length) {
    return {
      error: `${gone.slice(0, 5).join(", ")} ${gone.length === 1 ? "is" : "are"} no longer In shop at ${transfer.fromBranch.name} (sold or moved there). Untick ${gone.length === 1 ? "it" : "them"} and accept the rest.`,
    }
  }

  const phonesByProduct = new Map<string, number>()
  for (const imei of arrived) {
    const productId = unitByImei.get(imei)?.productId
    if (productId) phonesByProduct.set(productId, (phonesByProduct.get(productId) ?? 0) + 1)
  }
  const phoneProducts = new Set(units.map((unit) => unit.productId))
  const receivedByItem = new Map<string, number>()
  for (const item of transfer.items) {
    if (phoneProducts.has(item.productId)) {
      receivedByItem.set(item.id, Math.min(item.quantity, phonesByProduct.get(item.productId) ?? 0))
      continue
    }
    const typed = formData.get(`piece_${item.id}`)
    const qty = typed == null || String(typed).trim() === "" ? item.quantity : Math.floor(Number(typed))
    if (!Number.isFinite(qty) || qty < 0) return { error: `Type how many ${item.product.name} arrived, 0 or more.` }
    if (qty > item.quantity) return { error: `Only ${item.quantity} ${item.product.name} were sent. Type ${item.quantity} or fewer.` }
    receivedByItem.set(item.id, qty)
  }
  const anything = [...receivedByItem.values()].some((qty) => qty > 0)
  if (!anything) {
    return { error: "Nothing is marked as arrived. Tick what came, or reject the transfer if none of it did." }
  }

  try {
    await prisma.$transaction(async (tx) => {
      const lines = [
        transfer.notes ?? "",
        arrived.length ? `Arrived: ${arrived.join(",")}` : "",
        leftBehind.length ? `Stayed at ${transfer.fromBranch.name}: ${leftBehind.join(",")}` : "",
      ].filter(Boolean)
      const accepted = await tx.stockTransfer.updateMany({
        where: { id, status: { in: ["PENDING", "IN_TRANSIT"] } },
        data: { status: "RECEIVED", receivedAt: new Date(), sentAt: transfer.sentAt ?? new Date(), notes: lines.join("\n"), receivedByUserId: user.id },
      })
      if (accepted.count !== 1) {
        throw new ConflictError(`${transfer.transferNumber} was already closed by someone else. Refresh to see it.`)
      }

      if (pendingStyle) {
        await claimImeis(tx, {
          imei1s: arrived,
          branchId: transfer.fromBranchId,
          from: "IN_STOCK",
          data: { status: "IN_STOCK", branchId: transfer.toBranchId },
        })
      } else {
        // Older sends had already left the sending shelf: what arrived lands,
        // what did not goes back to the sending shop.
        await claimImeis(tx, {
          imei1s: arrived,
          branchId: transfer.fromBranchId,
          from: "TRANSFERRED",
          data: { status: "IN_STOCK", branchId: transfer.toBranchId },
        })
        await claimImeis(tx, {
          imei1s: leftBehind,
          branchId: transfer.fromBranchId,
          from: "TRANSFERRED",
          data: { status: "IN_STOCK", branchId: transfer.fromBranchId },
        })
      }
      for (const imei1 of arrived) {
        await tx.auditLog.create({
          data: {
            userId: user.id,
            action: "UPDATE",
            entityType: "IMEIRecord",
            entityId: imei1,
            oldValue: pendingStyle ? "IN_STOCK" : "TRANSFERRED",
            newValue: JSON.stringify({ status: "IN_STOCK", branchId: transfer.toBranchId, transfer: transfer.transferNumber }),
            branchId: transfer.toBranchId,
          },
        })
      }

      for (const item of transfer.items) {
        const received = receivedByItem.get(item.id) ?? 0
        const notReceived = item.quantity - received
        await tx.transferItem.update({ where: { id: item.id }, data: { receivedQty: received } })
        if (received > 0) {
          if (pendingStyle) {
            await drawStock(tx, {
              productId: item.productId,
              branchId: transfer.fromBranchId,
              quantity: received,
              label: item.product.name,
              move: { kind: "TRANSFER_OUT", reference: transfer.transferNumber, userId: user.id },
            })
          }
          await returnStock(tx, {
            productId: item.productId,
            branchId: transfer.toBranchId,
            quantity: received,
            move: { kind: "TRANSFER_IN", reference: transfer.transferNumber, userId: user.id },
          })
        }
        if (!pendingStyle && notReceived > 0) {
          await returnStock(tx, {
            productId: item.productId,
            branchId: transfer.fromBranchId,
            quantity: notReceived,
            move: { kind: "TRANSFER_IN", reference: transfer.transferNumber, userId: user.id },
          })
        }
      }

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "StockTransfer",
          entityId: transfer.transferNumber,
          newValue: JSON.stringify({
            status: "RECEIVED",
            arrived,
            stayedAtSendingShop: leftBehind,
            pieces: transfer.items
              .filter((item) => !phoneProducts.has(item.productId))
              .map((item) => ({ item: item.product.name, sent: item.quantity, arrived: receivedByItem.get(item.id) ?? 0 })),
          }),
          branchId: transfer.toBranchId,
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not accept this transfer.") }
  }
  await tellSender(
    transfer,
    leftBehind.length || [...receivedByItem.values()].some((qty, index) => qty < transfer.items[index]?.quantity)
      ? "Transfer accepted in part"
      : "Transfer accepted",
    `${transfer.transferNumber} was accepted at ${transfer.toBranch.name} by ${user.name || "the receiving shop"}.${leftBehind.length ? ` ${leftBehind.length} phone(s) stayed with you.` : ""}`
  ).catch(() => {})
  refreshOps()
  return { success: true }
}

export async function rejectTransfer(formData: FormData) {
  const user = await requireUser()
  if (!(await can(user.role, "action.transfer"))) {
    return { error: "You are not allowed to reject a shop-to-shop transfer. Ask the main admin." }
  }
  const id = String(formData.get("id") || "")
  const transfer = await prisma.stockTransfer.findUnique({
    where: { id },
    include: { items: { include: { product: true } }, toBranch: true, fromBranch: true },
  })
  if (!transfer) return { error: "We could not find that transfer." }
  if (transfer.status === "RECEIVED") return { error: "This transfer was already accepted." }
  if (transfer.status === "CANCELLED") return { error: "This transfer was already rejected." }
  if (!mayDecideTransfer(user, transfer.toBranchId)) {
    return { error: `Only ${transferDeciders(transfer.toBranch.name)} can reject this transfer.` }
  }
  // Why it was turned back is required, so the sending shop knows.
  const why = String(formData.get("reason") || "").trim()
  if (why.length < 3) return { error: "Write why you are rejecting this transfer." }

  const expected = parseTransferIds(transfer.notes ?? "")
  const wasInTransit = transfer.status === "IN_TRANSIT"

  try {
    await prisma.$transaction(async (tx) => {
      const closed = await tx.stockTransfer.updateMany({
        where: { id, status: { in: ["PENDING", "IN_TRANSIT"] } },
        data: {
          status: "CANCELLED",
          notes: [transfer.notes, `Rejected: ${why.slice(0, 500)}`].filter(Boolean).join("\n"),
          receivedByUserId: user.id,
        },
      })
      if (closed.count !== 1) {
        throw new ConflictError(`${transfer.transferNumber} was already closed. Refresh to see it.`)
      }

      // Legacy in-transit sends had already left the shelf. Put them back.
      if (wasInTransit) {
        if (expected.length) {
          await claimImeis(tx, {
            imei1s: expected,
            branchId: transfer.fromBranchId,
            from: "TRANSFERRED",
            data: { status: "IN_STOCK", branchId: transfer.fromBranchId },
          })
        }
        for (const item of transfer.items) {
          await returnStock(tx, {
            productId: item.productId,
            branchId: transfer.fromBranchId,
            quantity: item.quantity,
            move: { kind: "TRANSFER_IN", reference: transfer.transferNumber, userId: user.id },
          })
        }
      }

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "StockTransfer",
          entityId: transfer.transferNumber,
          newValue: JSON.stringify({
            status: "CANCELLED",
            reason: why,
            note: wasInTransit
              ? "Rejected. Stock returned to the sending shop."
              : "Rejected. Stock never left the sending shop In shop record.",
          }),
          branchId: user.branchId ?? transfer.toBranchId,
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not reject this transfer.") }
  }
  await tellSender(
    transfer,
    "Transfer rejected",
    `${transfer.transferNumber} was rejected at ${transfer.toBranch.name} by ${user.name || "the receiving shop"}: ${why}. The stock stays with you.`
  ).catch(() => {})
  refreshOps()
  return { success: true }
}

export async function getSupplierReturnCandidates() {
  const user = await requireUser()
  const branchId = await viewBranchFilter(user)
  const rows = await prisma.imeiRecord.findMany({
    where: {
      status: { in: ["FAULTY", "RETURNED"] },
      ...(branchId ? { branchId } : {}),
    },
    include: { product: true, supplier: true, branch: true },
    orderBy: { updatedAt: "desc" },
    take: 80,
  })
  return rows.map((row) => ({
    id: row.id,
    imei1: row.imei1,
    productName: row.product.name,
    supplierId: row.supplierId,
    supplierName: row.supplier?.name ?? "",
    shop: row.branch.name,
    status: row.status,
  }))
}

const supplierReturnImeiInclude = {
  product: { select: { id: true, name: true, costPrice: true } },
  supplier: { select: { id: true, name: true } },
  branch: { select: { name: true } },
  purchase: {
    include: {
      items: { select: { productId: true, costPrice: true } },
      openingStock: { select: { id: true } },
    },
  },
} as const

type SupplierReturnImei = {
  id: string
  imei1: string
  productId: string
  supplierId: string | null
  branchId: string
  status: string
  notes: string | null
  product: { id: string; name: string; costPrice: unknown }
  supplier: { id: string; name: string } | null
  branch: { name: string }
  purchase: {
    id: string
    invoiceNumber: string
    notes: string | null
    items: Array<{ productId: string; costPrice: unknown }>
    openingStock: { id: string } | null
  } | null
}

async function applySupplierReturnMoney(
  tx: Prisma.TransactionClient,
  record: SupplierReturnImei,
) {
  const plan = supplierReturnMoneyPlan({
    supplierId: record.supplierId,
    productId: record.productId,
    productCost: record.product.costPrice,
    purchase: record.purchase,
  })
  if (!plan.moneyMoves || !record.supplierId) return plan

  if (plan.reason === "bill" && record.purchase) {
    await tx.purchase.update({
      where: { id: record.purchase.id },
      data: { returnedAmount: { increment: plan.cost.toFixed(2) } },
    })
  } else if (plan.reason === "house-credit") {
    await tx.supplier.update({
      where: { id: record.supplierId },
      data: { creditBalance: { increment: plan.cost.toFixed(2) } },
    })
  }
  return plan
}

function toReturnLookup(row: SupplierReturnImei) {
  const plan = supplierReturnMoneyPlan({
    supplierId: row.supplierId,
    productId: row.productId,
    productCost: row.product.costPrice,
    purchase: row.purchase,
  })
  return {
    imei: row.imei1,
    productName: row.product.name,
    supplierId: row.supplierId || "",
    supplierName: row.supplier?.name || "",
    cost: plan.cost,
    invoice: row.purchase?.invoiceNumber || "",
    shop: row.branch.name,
    status: row.status,
    moneyMoves: plan.moneyMoves,
    moneyNote:
      plan.reason === "opening-stock"
        ? "Opening stock. Sending it back does not change what we owe."
        : plan.reason === "no-supplier"
          ? "This phone has no supplier on the record."
          : plan.reason === "no-cost"
            ? "No purchase cost is saved on this phone."
            : "",
  }
}

export async function lookupSupplierReturnImei(imei: string) {
  const user = await requireUser()
  const code = imei.replace(/[\s-]/g, "").trim()
  if (code.length < 4) return { error: "That number is too short. Scan the box again, or type every digit." }

  const row = await prisma.imeiRecord.findFirst({
    where: { OR: [{ imei1: code }, { serialNumber: code }] },
    include: supplierReturnImeiInclude,
  })
  if (!row) return { error: "We could not find that IMEI or serial on the system." }

  const scoped = await scopedBranchId(user.role, user.branchId)
  if (scoped && row.branchId !== scoped) {
    return { error: "You can only send back a phone from your own shop." }
  }
  if (row.status === "RETURNED_TO_SUPPLIER") {
    return { error: `${code} was already sent back to the supplier.` }
  }
  if (!isSupplierReturnableStatus(row.status)) {
    return { error: "You can only send back a phone that is in the shop, returned, or faulty." }
  }
  if (!row.supplierId) {
    return { error: "This IMEI has no supplier on the record. Ask records to attach the house before sending it back." }
  }
  return toReturnLookup(row as SupplierReturnImei)
}

export async function sendUnitsToSupplier(formData: FormData) {
  const user = await requireUser()
  // Return outward changes what we owe the supplier and takes stock off the
  // books, so it is the Vault Manager's, the shop Manager's, the CEO's or the
  // main admin's decision, never the till's.
  if (!canSendToSupplier(user.role)) {
    return { error: "Only the Vault Manager, the shop Manager, the CEO or the main admin can send goods back to a supplier." }
  }
  // The send-back list holds each unit's main number, which for a tablet or
  // laptop is its serial, so short numbers are allowed here.
  const imeis = parseUnitCodes(String(formData.get("imeis") || ""), "SERIAL")
  if (!imeis.length) return { error: "Scan the IMEIs or serials going back to the supplier." }

  const records = await prisma.imeiRecord.findMany({
    where: { imei1: { in: imeis } },
    include: supplierReturnImeiInclude,
  })
  if (records.length !== imeis.length) return { error: "We could not find one or more of those IMEIs or serials." }
  if (records.some((row) => !isSupplierReturnableStatus(row.status))) {
    return { error: "You can only send back a phone that is in the shop, returned, or faulty." }
  }
  if (records.some((row) => !row.supplierId)) {
    return { error: "One of these phones has no supplier on the record. The IMEI must already name the house." }
  }
  const houseIds = [...new Set(records.map((row) => row.supplierId).filter(Boolean))]
  if (houseIds.length > 1) {
    return { error: "Scan phones from one supplier only. These IMEIs belong to more than one house." }
  }

  const scoped = await scopedBranchId(user.role, user.branchId)
  if (scoped && records.some((row) => row.branchId !== scoped)) {
    return { error: "You can only send units from your own shop." }
  }

  const rtv = generateDocNumber("RTV")
  const houseName = records[0]?.supplier?.name || "supplier"
  // Why they are going back (faulty, wrong model...), from the review step.
  const note = String(formData.get("note") || "").trim().slice(0, 300)

  try {
  await prisma.$transaction(async (tx) => {
    for (const record of records) {
      await claimImei(tx, {
        imeiId: record.id,
        branchId: record.branchId,
        label: record.imei1,
        from: record.status,
        data: {
          status: "RETURNED_TO_SUPPLIER",
          customerId: null,
          supplierId: record.supplierId,
          notes: [record.notes, `Sent back to ${houseName} on ${rtv}${note ? `: ${note}` : ""}`].filter(Boolean).join(" · "),
        },
      })
      if (record.status === "IN_STOCK") {
        await drawStock(tx, {
          productId: record.productId,
          branchId: record.branchId,
          quantity: 1,
          label: record.imei1,
          move: { kind: "RETURN_TO_SUPPLIER", reference: rtv, userId: user.id },
        })
      }
      const moneyMove = await applySupplierReturnMoney(tx, record as SupplierReturnImei)
      // The returns outward record Reports reads.
      await recordSupplierReturnLine(tx, {
        reference: rtv,
        supplierId: record.supplierId,
        branchId: record.branchId,
        imeiId: record.id,
        productId: record.productId,
        purchaseId: record.purchaseId ?? null,
        cost: moneyMove.cost,
        moneyEffect: moneyMove.reason,
        source: "SEND_BACK",
        userId: user.id,
      })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "IMEIRecord",
          entityId: record.imei1,
          oldValue: record.status,
          newValue: JSON.stringify({
            status: "RETURNED_TO_SUPPLIER",
            supplierId: record.supplierId,
            rtv,
            cost: moneyMove.cost,
            moneyMoves: moneyMove.moneyMoves,
            reason: moneyMove.reason,
          }),
          branchId: record.branchId,
        },
      })
    }
    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "CREATE",
        entityType: "VendorReturn",
        entityId: rtv,
        newValue: JSON.stringify({
          supplierId: houseIds[0],
          supplierName: houseName,
          imeis,
          count: imeis.length,
          ...(note ? { note } : {}),
        }),
        branchId: records[0]?.branchId,
      },
    })
  })
  } catch (error) {
    return { error: shopError(error, "Could not send these units back. Nothing was moved.") }
  }

  refreshOps()
  return { success: true, reference: rtv, count: records.length, supplier: houseName }
}

/**
 * A phone put on "Send back to supplier" (RTV-…) by mistake: it never left the
 * shop. The CEO's and the main admin's fix undoes that one unit: the phone
 * goes back to what it was before (In shop counts in Shop stock again; Faulty
 * or Returned stay off the shelf), what came off the supplier's bill goes back
 * on it (or the credit with the supplier is taken back), and the line leaves
 * Returns to suppliers. A send-back that came from a customer return is put
 * right on the return itself.
 */
export async function undoSupplierSendBack(formData: FormData) {
  const user = await requireUser()
  if (!isShopOwner(user.role)) {
    return { error: "Only the CEO or the main admin can change a send-back to a supplier." }
  }
  const id = String(formData.get("id") || "")
  const why = String(formData.get("editReason") || "").trim()
  if (why.length < 4) return { error: "Say why the send-back is being undone, for Who did what." }

  const line = await prisma.supplierReturnLine.findUnique({
    where: { id },
    include: { imei: true, supplier: { select: { name: true } } },
  })
  if (!line) return { error: "We could not find that send-back. Refresh to see it." }
  if (line.source !== "SEND_BACK") {
    return { error: "This one went back from a customer return. Open the return under Returns to put it right." }
  }
  if (!(await canReachBranch(user, line.branchId))) return { error: OTHER_SHOP }
  if (line.imei.status !== "RETURNED_TO_SUPPLIER") {
    return { error: `${line.imei.imei1} is ${line.imei.status.replace(/_/g, " ").toLowerCase()} now, so this send-back cannot bring it back.` }
  }
  if (line.replacedAt) {
    return { error: `${line.supplier.name} already sent a replacement for ${line.imei.imei1} on ${line.replacementRef}. Cancel that replacement bill first if it was booked by mistake.` }
  }

  // What the phone was before it went: the per-unit entry the send-back
  // wrote to Who did what holds it. Older entries without it were In shop.
  const sentEntry = await prisma.auditLog.findFirst({
    where: { entityType: "IMEIRecord", entityId: line.imei.imei1, newValue: { contains: `"rtv":"${line.reference}"` } },
    orderBy: { createdAt: "desc" },
    select: { oldValue: true },
  })
  const before = sentEntry?.oldValue && isSupplierReturnableStatus(sentEntry.oldValue) ? sentEntry.oldValue : "IN_STOCK"
  const cost = money(line.cost)
  const effect = line.moneyEffect

  try {
    await prisma.$transaction(async (tx) => {
      if (cost > 0 && effect === "bill" && line.purchaseId) {
        const bill = await tx.purchase.findUnique({ where: { id: line.purchaseId }, select: { returnedAmount: true } })
        if (!bill || money(bill.returnedAmount) < cost - 0.005) {
          throw new ConflictError("The supplier bill no longer shows this phone as sent back, so it cannot be put back on the bill.")
        }
        await tx.purchase.update({
          where: { id: line.purchaseId },
          data: { returnedAmount: { decrement: cost.toFixed(2) } },
        })
      } else if (cost > 0 && effect === "house-credit") {
        const house = await tx.supplier.findUnique({ where: { id: line.supplierId }, select: { creditBalance: true } })
        if (!house || money(house.creditBalance) < cost - 0.005) {
          throw new ConflictError(
            `The ${formatCurrency(cost)} credit with ${line.supplier.name} from this send-back has already been used, so it cannot be taken back here.`
          )
        }
        await tx.supplier.update({
          where: { id: line.supplierId },
          data: { creditBalance: { decrement: cost.toFixed(2) } },
        })
      }

      const removed = await tx.supplierReturnLine.deleteMany({ where: { id: line.id, replacedAt: null } })
      if (removed.count !== 1) throw new ConflictError("Someone already undid this send-back, or its replacement came in. Refresh to see it.")

      const back = await tx.imeiRecord.updateMany({
        where: { id: line.imeiId, status: "RETURNED_TO_SUPPLIER" },
        data: {
          status: before as "IN_STOCK" | "FAULTY" | "RETURNED",
          notes: [line.imei.notes, `Back in the shop: ${line.reference} was not sent to ${line.supplier.name}`].filter(Boolean).join(" · "),
        },
      })
      if (back.count !== 1) throw new ConflictError(`${line.imei.imei1} was moved by someone else. Refresh to see it.`)
      if (before === "IN_STOCK") {
        await returnStock(tx, {
          productId: line.productId,
          branchId: line.branchId,
          quantity: 1,
          move: { kind: "RETURN_IN", reference: line.reference, userId: user.id },
        })
      }

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "VendorReturn",
          entityId: line.reference,
          oldValue: JSON.stringify({
            imei: line.imei.imei1,
            imeiStatus: "RETURNED_TO_SUPPLIER",
            supplierMoney: { effect, cost },
          }),
          newValue: JSON.stringify({
            imei: line.imei.imei1,
            imeiStatus: before,
            supplierMoneyUndone: cost > 0 && (effect === "bill" || effect === "house-credit") ? { effect, cost } : null,
            why,
            note: `${line.reference}: ${line.imei.imei1} was not sent to ${line.supplier.name}. Undone by ${user.name || user.email}.`,
          }),
          branchId: line.branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: shopError(error, "Could not undo this send-back. Nothing was changed.") }
  }
  refreshOps()
  revalidatePath("/suppliers")
  revalidatePath("/purchases/returns-history")
  return { success: true }
}

/**
 * Why a phone's return is held to its limit, in figures the shop can check
 * on the invoice: the sale line, its share of a discount given on the
 * invoice, and what earlier returns already took. "What it sold for" alone
 * read as wrong when the card beside it showed a higher sale line.
 */
function returnLimitWhy(
  imei: {
    id: string
    product: { name: string }
    sale: { invoiceNumber: string; subtotal: unknown; discount: unknown; totalAmount: unknown; items: Array<{ imeiId: string | null; totalPrice: unknown }> } | null
  },
  limit: number
) {
  const sale = imei.sale
  const line = sale?.items.find((item) => item.imeiId === imei.id)
  if (!sale || !line) return `The most ${imei.product.name} can be returned for is ${formatCurrency(limit)}, its price on the list.`
  const linePrice = money(line.totalPrice)
  const afterDiscount = money(lineValueAfterOrderDiscount(line.totalPrice, sale))
  const parts = [`it sold for ${formatCurrency(linePrice)} on ${sale.invoiceNumber}`]
  if (linePrice - afterDiscount > 0.005) {
    parts.push(`less ${formatCurrency(linePrice - afterDiscount)}, its share of the ${formatCurrency(money(sale.discount))} discount given on that invoice`)
  }
  if (afterDiscount - limit > 0.005) {
    parts.push(`and earlier returns on that invoice leave only ${formatCurrency(limit)} of it to give back`)
  }
  return `The most ${imei.product.name} can be returned for is ${formatCurrency(limit)}: ${parts.join(", ")}.`
}
