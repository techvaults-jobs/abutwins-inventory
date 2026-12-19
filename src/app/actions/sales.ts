"use server"

import { revalidatePath } from "next/cache"
import { PaymentMethod, type Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { requireUser } from "@/lib/session"
import { canManageFinance, canSeeAllBranches, canSeeCost, canSell, isShopOwner, scopedBranchId } from "@/lib/rbac"
import { can } from "@/lib/permissions"
import { reservedPiecesOnTransfer } from "@/lib/transfer-reserve"
import { getAppSettings, lowStockLimit } from "@/lib/settings"
import { letterheadFromSettings } from "@/lib/letterhead"
import { formatCurrency, generateDocNumber, money } from "@/lib/utils"
import { ConflictError, claimImei, creditInvoice, drawStock, returnStock, settle, shiftCustomerBalance } from "@/lib/concurrency"
import { canReachBranch, OTHER_SHOP, resolveWritableShopId, scopeRecord, viewBranchFilter } from "@/lib/branch-scope"
import { markParkedPosted } from "@/app/actions/parked"
import { reservedTransferImeiSet, reservedSwapImeiSet } from "@/app/actions/ops"
import { shopPayChannel } from "@/lib/sale-money"
import { statusLabel } from "@/lib/status"
import { ON_ACCOUNT_NOTE } from "@/lib/shop-cash"
import { belowCost, blindTillPrices, discountOff, sellFloor, type PriceBasis } from "@/lib/pricing"
import { readPriceApproval } from "@/lib/price-approval"
import { dueAfterReturns, returnedValueBySale } from "@/lib/returned-value"
import { invoiceDue } from "@/lib/account-settled"
import { isWatDayKey, orderedDayRange, watBounds } from "@/lib/lagos-day"
import { alertWatchers } from "@/lib/audit"

/** Bank tenders before cash, so trimming an over-typed payment comes off the cash (the change). */
function bankFirst<T extends { method: string }>(tenders: T[]) {
  return [...tenders].sort((a, b) => Number(a.method === "CASH") - Number(b.method === "CASH"))
}

/** How many sales the list loads at first, and adds per "Show older sales". */
const SALES_PAGE = 500
const SALES_MAX = 5000

/**
 * The sales on the Sales list.
 *
 * It used to load the newest 500 and stop, without saying so. Once a shop had
 * more than 500 sales, every older invoice vanished from Sales: "Any day"
 * quietly meant "the last few weeks", a day picked further back showed
 * nothing, and searching for an older invoice or IMEI found nothing. Now the
 * days picked and the search are worked out on the server, over every sale,
 * and the list says when there is more to show.
 */
export async function getSales(options: { from?: string; to?: string; q?: string; limit?: number } = {}) {
  const user = await requireUser()
  const branchId = await viewBranchFilter(user)
  const range = orderedDayRange(options.from ?? "", options.to ?? "")
  const words = (options.q ?? "")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length >= 2)
    .slice(0, 4)
  const limit = Math.min(SALES_MAX, Math.max(SALES_PAGE, Math.floor(options.limit ?? SALES_PAGE)))
  const where: Prisma.SaleWhereInput = {
    ...(branchId ? { branchId } : {}),
    ...(range.from || range.to
      ? {
          saleDate: {
            ...(range.from ? { gte: watBounds(range.from).start } : {}),
            ...(range.to ? { lt: watBounds(range.to).end } : {}),
          },
        }
      : {}),
    // Every word must match somewhere on the sale, as the search box does.
    ...(words.length
      ? {
          AND: words.map((word) => ({
            OR: [
              { invoiceNumber: { contains: word, mode: "insensitive" as const } },
              { customer: { is: { name: { contains: word, mode: "insensitive" as const } } } },
              { customer: { is: { phone: { contains: word } } } },
              { items: { some: { imei: { is: { imei1: { contains: word } } } } } },
              { items: { some: { product: { name: { contains: word, mode: "insensitive" as const } } } } },
              { payments: { some: { reference: { contains: word, mode: "insensitive" as const } } } },
            ],
          })),
        }
      : {}),
  }
  const rows = await prisma.sale.findMany({
    where,
    include: {
      customer: true,
      branch: true,
      user: { select: { id: true, name: true, email: true, role: true, branchId: true } },
      items: { include: { product: true, imei: true } },
      payments: {
        select: {
          id: true,
          amount: true,
          method: true,
          reference: true,
          notes: true,
          paidAt: true,
          bankAccountId: true,
          bankAccount: { select: { bankName: true, accountNumber: true } },
          receivedByUser: { select: { name: true, email: true } },
        },
        orderBy: { paidAt: "asc" },
      },
    },
    orderBy: { saleDate: "desc" },
    // One past the page tells the list whether older sales are waiting.
    take: limit + 1,
  })
  return { rows: rows.slice(0, limit), more: rows.length > limit, limit }
}

/**
 * Refunds and credit notes taken back over the days on Sales. Sales and
 * Reports both count a return on the invoice it came off, on the day that
 * invoice was made, so one taken today on last week's sale lowers last
 * week. This lists what was taken back on the picked days, so a return made
 * today on an older sale is still seen today.
 */
export async function getReturnsFinishedIn(options: { from?: string; to?: string }) {
  const user = await requireUser()
  const range = orderedDayRange(options.from ?? "", options.to ?? "")
  if (!range.from && !range.to) return []
  const branchId = await viewBranchFilter(user)
  const rows = await prisma.stockReturn.findMany({
    where: {
      ...(branchId ? { branchId } : {}),
      status: "COMPLETED",
      outcome: { in: ["REFUND", "CREDIT_NOTE"] },
      completedAt: {
        ...(range.from ? { gte: watBounds(range.from).start } : {}),
        ...(range.to ? { lt: watBounds(range.to).end } : {}),
      },
    },
    select: {
      id: true,
      returnNumber: true,
      outcome: true,
      completedAt: true,
      returnValue: true,
      refundAmount: true,
      notes: true,
      customer: { select: { name: true } },
      branch: { select: { code: true } },
      saleId: true,
      saleItem: { select: { product: { select: { name: true } } } },
      imei: { select: { imei1: true, product: { select: { name: true } } } },
    },
    orderBy: { completedAt: "asc" },
    take: 500,
  })
  const saleIds = [...new Set(rows.map((row) => row.saleId).filter((id): id is string => Boolean(id)))]
  const sales = new Map(
    (saleIds.length
      ? await prisma.sale.findMany({ where: { id: { in: saleIds } }, select: { id: true, invoiceNumber: true, saleDate: true } })
      : []
    ).map((sale) => [sale.id, sale])
  )
  return rows.map((row) => ({
    id: row.id,
    returnNumber: row.returnNumber,
    outcome: row.outcome === "CREDIT_NOTE" ? ("CREDIT_NOTE" as const) : ("REFUND" as const),
    completedAt: (row.completedAt ?? new Date()).toISOString(),
    value: money(row.returnValue) || money(row.refundAmount),
    item: row.saleItem?.product.name ?? row.imei?.product.name ?? row.notes?.match(/Item: ([^·]+)/)?.[1]?.trim() ?? "Item",
    imei: row.imei?.imei1 ?? "",
    customer: row.customer?.name ?? "Walk-in",
    shop: row.branch.code,
    saleId: row.saleId,
    invoice: (row.saleId && sales.get(row.saleId)?.invoiceNumber) || null,
    saleDate: (row.saleId && sales.get(row.saleId)?.saleDate.toISOString()) || null,
  }))
}

export async function getSale(id: string) {
  const user = await requireUser()
  // An invoice id is easy to guess or share. Without this check any member of
  // staff could open another shop's sale, and its customer, straight from the
  // address bar.
  return scopeRecord(
    user,
    await prisma.sale.findUnique({
      where: { id },
      include: {
        customer: true,
        branch: true,
        user: { select: { id: true, name: true, email: true, role: true, branchId: true } },
        items: { include: { product: true, imei: true } },
        payments: {
          include: {
            bankAccount: { select: { bankName: true, accountNumber: true, accountName: true } },
            receivedByUser: { select: { name: true, email: true } },
          },
          orderBy: { paidAt: "asc" },
        },
      },
    })
  )
}

const POS_IMEI_SNAPSHOT = 400

export async function getPosLookups() {
  const user = await requireUser()
  const canAll = await canSeeAllBranches(user.role)
  const viewShop = await viewBranchFilter(user)
  // Shop staff always sell in their own shop. Head office follows the shop picker.
  const branchId = canAll ? viewShop || user.branchId || undefined : user.branchId || undefined
  // Only a till for someone who may see cost carries it. Everyone else's has none to leak.
  const showCost = canSeeCost(user.role)
  const [products, customers, imeis, branches, bankAccounts] = await Promise.all([
    prisma.product.findMany({
      where: { isActive: true },
      include: {
        brand: true,
        category: true,
        inventory: branchId ? { where: { branchId } } : true,
        packs: { select: { name: true, units: true }, orderBy: { units: "desc" } },
        _count: { select: { imeiRecords: true } },
      },
      orderBy: { name: "asc" },
    }),
    prisma.customer.findMany({
      where: branchId ? { branchId } : undefined,
      orderBy: { name: "asc" },
    }),
    prisma.imeiRecord.findMany({
      where: {
        // In shop is sellable, whatever the phone's look or its item's
        // condition: a phone sold as Faulty is still stock. A phone set
        // Damaged leaves In shop (status FAULTY), which is what keeps it off.
        status: "IN_STOCK",
        ...(branchId ? { branchId } : {}),
      },
      include: { product: { include: { brand: true, category: true } }, branch: true },
      orderBy: { createdAt: "desc" },
      take: POS_IMEI_SNAPSHOT,
    }),
    prisma.branch.findMany({
      where: {
        isActive: true,
        ...(canAll ? {} : user.branchId ? { id: user.branchId } : { id: "__none__" }),
      },
      orderBy: [{ isHq: "desc" }, { name: "asc" }],
    }),
    prisma.bankAccount.findMany({
      where: {
        isActive: true,
        ...(canAll ? {} : user.branchId ? { branchId: user.branchId } : { branchId: "__none__" }),
      },
      orderBy: [{ bankName: "asc" }, { accountNumber: "asc" }],
    }),
  ])
  const settings = await getAppSettings()
  const defaultBranchId = branchId || branches[0]?.id
  return {
    products: products.map((product) => ({
      id: product.id,
      name: product.name,
      sku: product.sku,
      ...tillPrices(
        {
          costPrice: money(product.costPrice),
          sellingPrice: money(product.sellingPrice),
          minimumPrice: money(product.minimumPrice),
          resellerMarkup: money(product.category.resellerMarkup),
        },
        showCost
      ),
      serialized: product.tracking !== "NONE",
      brand: { name: product.brand.name },
      category: { name: product.category.name },
      stock: product.inventory.map((row) => ({ branchId: row.branchId, quantity: row.quantity })),
      storage: product.storage,
      condition: product.condition,
      color: product.color,
      packs: product.packs,
    })),
    customers: customers.map((customer) => ({
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      branchId: customer.branchId,
      creditLimit: money(customer.creditLimit),
      currentBalance: money(customer.currentBalance),
    })),
    imeis: imeis.map((item) => mapTillImei(item, showCost)),
    branches: branches.map((branch) => ({
      id: branch.id,
      name: branch.name,
      code: branch.code,
    })),
    bankAccounts: bankAccounts.map((row) => ({
      id: row.id,
      branchId: row.branchId,
      bankName: row.bankName,
      accountNumber: row.accountNumber,
      accountName: row.accountName,
    })),
    branchId: defaultBranchId,
    // The shop the figures above were narrowed to by the header, or null for every shop.
    viewShop: canAll ? viewShop || null : null,
    allowBelowMinimum: settings.allowBelowMinimum,
    // The shop-wide switch grants the same freedom as the permission, the way it
    // already works for neighbour fills. It was being read here and then dropped.
    canOverrideFloor: settings.allowBelowMinimum || (await can(user.role, "action.override_floor")),
    canSeeCost: showCost,
    lowStockThreshold: settings.lowStockThreshold,
  }
}

/** Real prices for the CEO; for everyone else, a till with no cost in it. */
type TillPriceFields = Required<Omit<PriceBasis, "resellerQuote">> & { resellerQuote?: number }

function tillPrices(basis: Required<Omit<PriceBasis, "resellerQuote">>, showCost: boolean): TillPriceFields {
  return showCost ? basis : blindTillPrices(basis)
}

function mapTillImei(
  item: {
    id: string
    imei1: string
    serialNumber: string | null
    productId: string
    branchId: string
    cosmeticGrade: string | null
    product: {
      name: string
      sellingPrice: unknown
      minimumPrice: unknown
      costPrice: unknown
      storage: string | null
      condition: string
      color: string | null
      category?: { name: string; resellerMarkup?: unknown } | null
      brand?: { name: string } | null
    }
  },
  showCost: boolean
) {
  return {
    id: item.id,
    imei1: item.imei1,
    serialNumber: item.serialNumber,
    productId: item.productId,
    branchId: item.branchId,
    cosmeticGrade: item.cosmeticGrade,
    product: {
      name: item.product.name,
      ...tillPrices(
        {
          sellingPrice: money(item.product.sellingPrice),
          minimumPrice: money(item.product.minimumPrice),
          costPrice: money(item.product.costPrice),
          resellerMarkup: money(item.product.category?.resellerMarkup),
        },
        showCost
      ),
      storage: item.product.storage,
      condition: item.product.condition,
      color: item.product.color,
      category: item.product.category?.name ?? null,
      brand: item.product.brand?.name ?? null,
    },
  }
}

/** Scan one In shop IMEI or serial without loading the whole shelf into the till. */
export async function findInStockImei(code: string, branchId?: string) {
  const user = await requireUser()
  const cleaned = code.replace(/[\s-]/g, "").trim()
  if (!cleaned) return { error: "Scan or type an IMEI first." }
  const shopGate = await resolveWritableShopId(user, branchId)
  if ("error" in shopGate) return { error: shopGate.error }
  const shop = shopGate.shopId
  // The same number IMEI search finds: either IMEI on the box, or the serial
  // in any case. Scanning the second IMEI used to come back "not in this shop".
  const sameNumber: Prisma.ImeiRecordWhereInput[] = [
    { imei1: cleaned },
    { imei2: cleaned },
    { serialNumber: { equals: cleaned, mode: "insensitive" } },
  ]
  const item = await prisma.imeiRecord.findFirst({
    where: { status: "IN_STOCK", branchId: shop, OR: sameNumber },
    include: { product: { include: { brand: true, category: true } } },
  })
  if (!item) return { error: await whyNotOnTill(sameNumber, shop) }
  const reserved = await reservedTransferImeiSet(item.branchId)
  if (reserved.has(item.imei1) || (item.serialNumber && reserved.has(item.serialNumber))) {
    return {
      error:
        "That phone is on a shop-to-shop transfer waiting for the other shop to accept or reject. It stays In shop at the sending shop until then.",
    }
  }
  const reservedSwap = await reservedSwapImeiSet(item.branchId)
  if (reservedSwap.has(item.imei1) || (item.serialNumber && reservedSwap.has(item.serialNumber))) {
    return {
      error: "That device is on a Swap Deal waiting for approval. It cannot be sold yet.",
    }
  }
  return { imei: mapTillImei(item, canSeeCost(user.role)) }
}

/** Why a phone IMEI search can see is not on this till, in words the cashier can act on. */
async function whyNotOnTill(sameNumber: Prisma.ImeiRecordWhereInput[], shop: string) {
  const found = await prisma.imeiRecord.findFirst({
    where: { OR: sameNumber },
    include: { branch: { select: { name: true } } },
    orderBy: { updatedAt: "desc" },
  })
  if (!found) return "That IMEI is not on the system. Check the number, or receive the phone first."
  const there = found.branchId === shop ? "in this shop" : `at ${found.branch.name}`
  if (found.status === "IN_STOCK") {
    return `That phone is In shop ${there}, not here. Pick ${found.branch.name} at the top of Sell now, or send it here by transfer.`
  }
  if (found.status === "FAULTY") {
    return `That phone is set Damaged ${there}, so it is off Sell now. Open it in IMEI search and press Set Good (sellable), then scan it again.`
  }
  if (found.status === "SOLD") return "That phone is already sold. Open it in IMEI search to see the sale."
  if (found.status === "RECEIVED" || found.status === "INCOMING") {
    return "That phone is still on Goods on the way. Receive it into the shop first."
  }
  return `That phone is ${statusLabel(found.status)} ${there}, not In shop, so it cannot be sold.`
}

/**
 * Find In shop phones or accessories by name, category, brand, storage, or IMEI
 * when the till's saved list is too short. Online only.
 */
export async function searchTillStock(query: string, branchId?: string) {
  const user = await requireUser()
  const cleaned = query.trim()
  if (cleaned.length < 2)
    return {
      imeis: [] as ReturnType<typeof mapTillImei>[],
      accessories: [] as Array<{
        id: string
        name: string
        sku: string
        sellingPrice: number
        minimumPrice: number
        costPrice: number
        resellerMarkup: number
        serialized: boolean
        brand: { name: string }
        category: { name: string }
        stock: Array<{ branchId: string; quantity: number }>
        storage?: string | null
        condition?: string | null
        color?: string | null
        packs?: Array<{ name: string; units: number }>
      }>,
    }
  const shopGate = await resolveWritableShopId(user, branchId)
  if ("error" in shopGate) return { error: shopGate.error }
  const shop = shopGate.shopId
  const q = cleaned.toLowerCase()
  const imeiDigits = cleaned.replace(/[\s-]/g, "")

  const [imeiRows, productRows] = await Promise.all([
    prisma.imeiRecord.findMany({
      where: {
        // In shop is sellable. See getPosLookups.
        status: "IN_STOCK",
        branchId: shop,
        OR: [
          { imei1: { contains: imeiDigits, mode: "insensitive" } },
          { imei2: { contains: imeiDigits, mode: "insensitive" } },
          { serialNumber: { contains: cleaned, mode: "insensitive" } },
          { product: { name: { contains: cleaned, mode: "insensitive" } } },
          { product: { storage: { contains: cleaned, mode: "insensitive" } } },
          { product: { color: { contains: cleaned, mode: "insensitive" } } },
          { product: { brand: { name: { contains: cleaned, mode: "insensitive" } } } },
          { product: { category: { name: { contains: cleaned, mode: "insensitive" } } } },
        ],
      },
      include: { product: { include: { brand: true, category: true } } },
      orderBy: { updatedAt: "desc" },
      take: 40,
    }),
    prisma.product.findMany({
      where: {
        isActive: true,
        tracking: "NONE",
        inventory: { some: { branchId: shop, quantity: { gt: 0 } } },
        OR: [
          { name: { contains: cleaned, mode: "insensitive" } },
          { sku: { contains: cleaned, mode: "insensitive" } },
          { brand: { name: { contains: cleaned, mode: "insensitive" } } },
          { category: { name: { contains: cleaned, mode: "insensitive" } } },
          { storage: { contains: cleaned, mode: "insensitive" } },
          { color: { contains: cleaned, mode: "insensitive" } },
        ],
      },
      include: {
        brand: true,
        category: true,
        inventory: { where: { branchId: shop } },
        packs: { select: { name: true, units: true }, orderBy: { units: "desc" } },
      },
      take: 24,
    }),
  ])

  // Case-fold in JS so SQLite and Postgres both match "uk" / "Samsung".
  const imeis = imeiRows
    .filter((row) => {
      const hay = [
        row.imei1,
        row.imei2 ?? "",
        row.serialNumber ?? "",
        row.product.name,
        row.product.storage ?? "",
        row.product.color ?? "",
        row.product.brand?.name ?? "",
        row.product.category?.name ?? "",
        formatConditionSearch(row.product.condition),
        row.cosmeticGrade ?? "",
      ]
        .join(" ")
        .toLowerCase()
      return hay.includes(q) || row.imei1.includes(imeiDigits) || Boolean(row.imei2?.includes(imeiDigits))
    })
    .slice(0, 20)
    .map((row) => mapTillImei(row, canSeeCost(user.role)))

  const accessories = productRows
    .filter((product) => {
      const hay = [
        product.name,
        product.sku,
        product.brand.name,
        product.category.name,
        product.storage ?? "",
        product.color ?? "",
        product.condition,
      ]
        .join(" ")
        .toLowerCase()
      return hay.includes(q)
    })
    .slice(0, 12)
    .map((product) => ({
      id: product.id,
      name: product.name,
      sku: product.sku,
      sellingPrice: money(product.sellingPrice),
      minimumPrice: money(product.minimumPrice),
      costPrice: money(product.costPrice),
      resellerMarkup: money(product.category.resellerMarkup),
      serialized: false,
      brand: { name: product.brand.name },
      category: { name: product.category.name },
      stock: product.inventory.map((row) => ({ branchId: row.branchId, quantity: row.quantity })),
      storage: product.storage,
      condition: product.condition,
      color: product.color,
      packs: product.packs,
    }))

  return { imeis, accessories }
}

function formatConditionSearch(condition: string) {
  if (condition === "BRAND_NEW") return "brand new new"
  if (condition === "BRAND_NEW_LOCKED") return "brand new locked"
  if (condition === "BRAND_NEW_NA") return "brand new n/a na"
  if (condition === "UK_USED") return "uk used uk"
  if (condition === "UK_LOCKED") return "uk locked"
  if (condition === "OPEN_BOX" || condition === "OPENBOX") return "open box openbox"
  if (condition === "STANDARD") return "standard"
  if (condition === "FAULTY") return "faulty damaged"
  return condition.toLowerCase()
}

/** Newest In shop phones at one shop, for a shop-to-shop CSV. Caps at 50,000 lines. */
export async function getShopImeiSheet(branchId: string) {
  const user = await requireUser()
  if (!branchId) return { rows: [] as string[][], truncated: false }
  // It carries cost prices, so only people who move stock between shops get it.
  if (!(await can(user.role, "action.transfer"))) return { rows: [] as string[][], truncated: false }
  const scoped = await scopedBranchId(user.role, user.branchId, branchId)
  const shop = scoped || branchId
  // This sheet feeds shop-to-shop transfers, which are always valued at cost:
  // our own stock moving between our own shops is not a sale.
  const showCost = true
  const rows = await prisma.imeiRecord.findMany({
    where: { status: "IN_STOCK", branchId: shop },
    include: { product: { select: { sku: true, name: true, costPrice: true, sellingPrice: true } } },
    orderBy: { createdAt: "desc" },
    take: 50_000,
  })
  return {
    truncated: rows.length === 50_000,
    rows: [
      ["imei", "serial", "item_code", "name", "quantity", showCost ? "unit_cost" : "unit_price", "color", "notes"],
      ...rows.map((item) => [
        item.imei1,
        item.serialNumber ?? "",
        item.product.sku,
        item.product.name,
        "1",
        money(showCost ? item.product.costPrice : item.product.sellingPrice).toFixed(2),
        "",
        "",
      ]),
    ],
  }
}

export async function checkoutSale(input: {
  customerId?: string
  branchId: string
  paymentMethod: PaymentMethod
  paidAmount: number
  /** Named bank when money came in by bank. Required for Bank sales with money received. */
  bankAccountId?: string
  /** Transfer description, POS approval code, or any text the cashier saw on the terminal.
   *  Required when bank money is received. Written to Payment.reference so the admin can
   *  reconcile the cashier record against the bank or POS terminal. */
  paymentReference?: string
  /** Cash or Bank channel for a credit-sale deposit when only one channel is used. */
  depositMethod?: "CASH" | "TRANSFER"
  /** Cash and bank together on a credit deposit (or older parked full splits). */
  splitTenders?: Array<{ method: "CASH" | "TRANSFER" | "POS"; amount: number }>
  /**
   * How much of the buyer's credit note to use on this sale. It comes off
   * first; cash, bank or credit then cover what is left.
   */
  creditNoteAmount?: number
  notes?: string
  wholesale?: boolean
  /** Money taken off the whole order, in naira. Bulk deals are recorded here. */
  orderDiscount?: number
  /** Why the order discount was given. Needed when it pushes a line under its floor. */
  discountReason?: string
  queuedAt?: string
  offlineId?: string
  /** The CEO or Super Admin's sign-off for this deal, from an approved price request. */
  priceApproval?: string
  /** The price request that approval came from, so it can be marked used. */
  priceRequestId?: string
  /** Sold now, collected later: the goods stay in the shop for the buyer. */
  collectLater?: boolean
  items: Array<{
    productId: string
    imeiId?: string
    quantity: number
    unitPrice: number
    warrantyDays?: number
    /** Why this line left the standard price. Needed under the floor or under cost. */
    priceReason?: string
  }>
}) {
  const user = await requireUser()
  if (!(await canSell(user.role))) return { error: "You are not allowed to sell. Ask the main admin." }
  const shopGate = await resolveWritableShopId(user, input.branchId)
  if ("error" in shopGate) return { error: shopGate.error }
  const saleShopId = shopGate.shopId
  if (!input.items.length) return { error: "Add at least one item." }

  // The till may be sending this again because the reply to the first send never
  // reached it. Hand back the first invoice before any stock check: the phone is
  // Sold by now, and accessories would otherwise be sold a second time.
  const clientRef =
    String(input.offlineId || "")
      .trim()
      .slice(0, 80) || null
  // A sale parked before tills sent their own id. If the first send did land and
  // only the reply was lost, its phones are Sold on one invoice by this person, in
  // this shop, with exactly these lines. That invoice is this sale: hand it back,
  // and stamp it so the next send finds it by id.
  const findSaleSentBeforeIds = async () => {
    if (!clientRef || !input.queuedAt) return null
    const phoneIds = input.items.map((item) => item.imeiId).filter((id): id is string => Boolean(id))
    if (!phoneIds.length) return null
    const units = await prisma.imeiRecord.findMany({
      where: { id: { in: phoneIds } },
      select: { status: true, saleId: true },
    })
    const saleIds = new Set(units.map((unit) => unit.saleId))
    if (units.length !== phoneIds.length || units.some((unit) => unit.status !== "SOLD") || saleIds.size !== 1) return null
    const [saleId] = [...saleIds]
    if (!saleId) return null
    const queuedAt = new Date(input.queuedAt)
    if (Number.isNaN(queuedAt.getTime())) return null
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      select: {
        id: true,
        userId: true,
        branchId: true,
        clientRef: true,
        status: true,
        createdAt: true,
        items: { select: { productId: true, imeiId: true, quantity: true } },
      },
    })
    if (!sale || sale.clientRef || sale.status !== "COMPLETED") return null
    if (sale.userId !== user.id || sale.branchId !== saleShopId) return null
    // The first send is made just before the sale is parked, so it lands at most
    // a few minutes before the park time.
    if (sale.createdAt.getTime() < queuedAt.getTime() - 15 * 60 * 1000) return null
    const lineKey = (line: { productId: string; imeiId?: string | null; quantity: number }) =>
      `${line.productId}|${line.imeiId ?? ""}|${line.quantity}`
    const wanted = input.items.map(lineKey).sort().join(",")
    if (sale.items.map(lineKey).sort().join(",") !== wanted) return null
    const stamped = await prisma.sale.updateMany({ where: { id: sale.id, clientRef: null }, data: { clientRef } })
    if (stamped.count !== 1) return null
    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: "UPDATE",
        entityType: "ParkedSale",
        entityId: clientRef,
        newValue: JSON.stringify({ result: "already posted", saleId: sale.id, queuedAt: input.queuedAt }),
        branchId: saleShopId,
      },
    })
    return { id: sale.id, userId: sale.userId, branchId: sale.branchId }
  }
  const findSentSale = async () => {
    if (!clientRef) return null
    const sent = await prisma.sale.findUnique({
      where: { clientRef },
      select: { id: true, userId: true, branchId: true },
    })
    return sent?.userId === user.id && sent.branchId === saleShopId ? sent : null
  }
  const alreadySent = (await findSentSale()) ?? (await findSaleSentBeforeIds())
  if (alreadySent) {
    await markParkedPosted(clientRef as string, alreadySent.id)
    return { success: true, saleId: alreadySent.id }
  }

  const settings = await getAppSettings()
  const products = await prisma.product.findMany({
    where: { id: { in: input.items.map((item) => item.productId) } },
    include: {
      // Units with a number on this shop's shelf: while there are any, the
      // sale must say which one went.
      _count: { select: { imeiRecords: { where: { branchId: saleShopId, status: "IN_STOCK" } } } },
      // The reseller markup lives on the category, and the floor needs it.
      category: { select: { resellerMarkup: true } },
    },
  })
  const productById = new Map(products.map((row) => [row.id, row]))
  // The lowest allowed price on the item is the floor, not the standard price.
  // Staff may price a deal anywhere from the floor up — that is what a reseller
  // price or a bulk discount is. Only CEO / Super Admin (override_floor) may go
  // under the floor, or under what the item cost us, and never without a reason.
  const hasFloorPermission = await can(user.role, "action.override_floor")
  // Credit limits are a separate judgement. Turning the price switch on must not
  // quietly hand out credit as well.
  const canOverrideCredit = hasFloorPermission
  // A seller without the permission can still sell under the floor when the CEO
  // or Super Admin signed this exact deal off on the till. The approver is
  // checked again here, so a signer who has since lost the right, or left, no
  // longer counts.
  let approvedBy: { id: string; name: string } | null = null
  if (!settings.allowBelowMinimum && !hasFloorPermission && input.priceApproval) {
    const claim = readPriceApproval(input.priceApproval, user.id, input)
    if (!claim) {
      return {
        error: "The CEO's approval no longer fits this sale. A price changed, or it is more than a day old. Ask for approval again.",
      }
    }
    const approver = await prisma.user.findUnique({
      where: { id: claim.approverId },
      select: { id: true, name: true, role: true, isActive: true },
    })
    if (!approver?.isActive || !(await can(approver.role, "action.override_floor"))) {
      return { error: `${claim.approverName} can no longer approve prices. Ask the CEO or Super Admin.` }
    }
    approvedBy = { id: approver.id, name: approver.name || claim.approverName }
  }
  const canOverrideFloor = settings.allowBelowMinimum || hasFloorPermission || Boolean(approvedBy)
  const isReseller = Boolean(input.wholesale)
  // Worked out here, once, and reused for the floor check, the cost snapshot and
  // the discount recorded against each line.
  const priceLines = new Map<number, { floor: number; cost: number; list: number; reason: string }>()

  // One read for every tracked unit in the cart, and one for every branch stock
  // row, instead of a query per line. A 20 line cart used to fire 20 round trips.
  const imeiIds = input.items.map((item) => item.imeiId).filter((id): id is string => Boolean(id))
  const [cartImeis, stockRows] = await Promise.all([
    imeiIds.length
      ? prisma.imeiRecord.findMany({
          where: { id: { in: imeiIds } },
          select: {
            id: true,
            imei1: true,
            status: true,
            branchId: true,
            cosmeticGrade: true,
            product: { select: { condition: true, name: true } },
          },
        })
      : Promise.resolve([]),
    prisma.inventory.findMany({
      where: { branchId: saleShopId, productId: { in: input.items.map((item) => item.productId) } },
      select: { productId: true, quantity: true, minStock: true },
    }),
  ])
  const imeiById = new Map(cartImeis.map((row) => [row.id, row]))
  const stockByProduct = new Map(stockRows.map((row) => [row.productId, row]))
  const reservedOnTransfer = await reservedTransferImeiSet(saleShopId)
  const reservedOnSwap = await reservedSwapImeiSet(saleShopId)

  // Pieces wanted per product, so a cart holding the same accessory on two lines
  // is checked against stock once, on the combined figure. Phone IMEI lines are
  // checked here too (shelf must move with the IMEI), but drawn in the claim
  // loop below — never twice.
  const wantByProduct = new Map<string, number>()
  const shelfWantByProduct = new Map<string, number>()

  for (const [lineIndex, item] of input.items.entries()) {
    const product = productById.get(item.productId)
    if (!product) return { error: "One of the items in the cart is missing." }
    if (!Number.isFinite(item.quantity) || item.quantity < 1) {
      return { error: `Enter how many ${product.name} the customer is buying.` }
    }
    if (item.imeiId && item.quantity !== 1) {
      return { error: "A phone with an IMEI or serial is always sold as 1 unit. Scan each unit separately." }
    }
    if (!item.imeiId && product.tracking !== "NONE") {
      return { error: `${product.name} needs an IMEI or serial. Scan or find that unit on Sell now.` }
    }
    if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
      return { error: `Enter a valid price for ${product.name}.` }
    }
    const basis = {
      costPrice: money(product.costPrice),
      minimumPrice: money(product.minimumPrice),
      sellingPrice: money(product.sellingPrice),
      resellerMarkup: money(product.category.resellerMarkup),
    }
    const floorPrice = sellFloor(basis, { reseller: isReseller })
    const reason = String(item.priceReason || "").trim()
    // A name a shop manager added has no prices until the CEO or main admin
    // sets them. With no floor it could go for any figure, so it waits.
    if (!(basis.sellingPrice > 0) && !(basis.minimumPrice > 0) && !canOverrideFloor) {
      return {
        error: `${product.name} has no price yet. Ask the CEO or the main admin to set its prices on the price list, then sell it.`,
      }
    }
    if (item.unitPrice < floorPrice) {
      if (!canOverrideFloor) {
        return {
          error: `${product.name} is below its lowest allowed price (₦${floorPrice.toLocaleString("en-NG")}). Raise it, or ask the CEO or Super Admin to approve it from the till.`,
        }
      }
      if (!reason) {
        return { error: `Say why ${product.name} is going below the lowest allowed price.` }
      }
    }
    if (belowCost(item.unitPrice, basis.costPrice)) {
      if (!canOverrideFloor) {
        return {
          error: `${product.name} is below what it cost us (₦${basis.costPrice.toLocaleString("en-NG")}). The shop loses money at that price. Ask the CEO or Super Admin to approve it from the till.`,
        }
      }
      if (!reason) {
        return { error: `Say why ${product.name} is being sold below cost.` }
      }
    }
    priceLines.set(lineIndex, {
      floor: floorPrice,
      cost: basis.costPrice,
      list: money(product.sellingPrice),
      reason,
    })
    if (item.imeiId) {
      const imei = imeiById.get(item.imeiId)
      if (!imei) return { error: "A phone on this sale is no longer on the system. Remove it and scan it again." }
      if (imei.status !== "IN_STOCK") {
        return { error: `${imei.imei1} cannot be sold. ${await whyNotOnTill([{ id: imei.id }], saleShopId)}` }
      }
      if (imei.branchId !== saleShopId) return { error: `${imei.imei1} is not in this shop.` }
      if (reservedOnTransfer.has(imei.imei1)) {
        return {
          error: `${imei.imei1} is on a shop-to-shop transfer waiting for accept or reject. It cannot be sold yet.`,
        }
      }
      if (reservedOnSwap.has(imei.imei1)) {
        return {
          error: `${imei.imei1} is on a Swap Deal waiting for approval. It cannot be sold yet.`,
        }
      }
      shelfWantByProduct.set(item.productId, (shelfWantByProduct.get(item.productId) ?? 0) + (item.quantity || 1))
    } else if (product.tracking !== "NONE" || product._count.imeiRecords > 0) {
      // A phone is sold by its number, and so is a piece item while this shop
      // holds units of it with a number. It used to be refused whenever any
      // unit of it had ever had an IMEI, even one sold long ago: a piece item
      // a stock count found could then never be sold.
      // A numbered item with nothing to scan is most often a stock count find:
      // the shelf went up with no IMEI. Say how to put it right.
      return {
        error: `${product.name} is sold by IMEI: scan or pick its IMEI. If the shelf has one with no IMEI on the system (found on a stock count), record its IMEI first on Home, under IMEI vs shop count.`,
      }
    } else {
      wantByProduct.set(item.productId, (wantByProduct.get(item.productId) ?? 0) + item.quantity)
      shelfWantByProduct.set(item.productId, (shelfWantByProduct.get(item.productId) ?? 0) + item.quantity)
    }
  }

  for (const [productId, wanted] of shelfWantByProduct) {
    const stock = stockByProduct.get(productId)
    if (!stock || stock.quantity < wanted) {
      return { error: `${productById.get(productId)?.name ?? "This item"} does not have enough units at this branch.` }
    }
  }
  const promised = await reservedPiecesOnTransfer(prisma, saleShopId, [...wantByProduct.keys()])
  for (const [productId, wanted] of wantByProduct) {
    const held = promised.get(productId) ?? 0
    const free = (stockByProduct.get(productId)?.quantity ?? 0) - held
    if (held > 0 && wanted > free) {
      return {
        error: `${productById.get(productId)?.name ?? "This item"}: ${held} of the shelf are on a shop-to-shop transfer waiting for an answer, so only ${Math.max(0, free)} can be sold.`,
      }
    }
  }

  // A phone scanned onto two lines of the same cart would otherwise be claimed
  // twice and sold once.
  const duplicateImei = imeiIds.find((id, index) => imeiIds.indexOf(id) !== index)
  if (duplicateImei) {
    return { error: `${imeiById.get(duplicateImei)?.imei1 ?? "That phone"} is on this sale twice. Remove one line.` }
  }

  const grossTotal = input.items.reduce((sum, item) => {
    const price = Number(item.unitPrice)
    const qty = Number(item.quantity)
    if (!Number.isFinite(price) || !Number.isFinite(qty) || price < 0 || qty < 1) return sum
    return sum + price * qty
  }, 0)

  // Money off the whole order, the way a bulk deal is actually struck. It is
  // checked against the same floors as a typed line price, so an order discount
  // cannot quietly do what a line price is not allowed to do.
  const rawDiscount = Number(input.orderDiscount ?? 0)
  const orderDiscount = Number.isFinite(rawDiscount) && rawDiscount > 0 ? Math.min(money(rawDiscount), grossTotal) : 0
  const discountReason = String(input.discountReason || "").trim()
  if (orderDiscount > 0) {
    const floorTotal = input.items.reduce((sum, item, index) => {
      const line = priceLines.get(index)
      if (!line) return sum
      return sum + line.floor * Math.max(1, Number(item.quantity) || 1)
    }, 0)
    const costTotal = input.items.reduce((sum, item, index) => {
      const line = priceLines.get(index)
      if (!line) return sum
      return sum + line.cost * Math.max(1, Number(item.quantity) || 1)
    }, 0)
    const afterDiscount = grossTotal - orderDiscount
    if (afterDiscount < floorTotal || afterDiscount < costTotal) {
      const guard = Math.max(floorTotal, costTotal)
      if (!canOverrideFloor) {
        return {
          error: `That discount takes the sale to ₦${afterDiscount.toLocaleString("en-NG")}, under the ₦${guard.toLocaleString("en-NG")} this stock may go for. Lower the discount, or have the CEO or Super Admin approve it on the till.`,
        }
      }
      if (!discountReason) {
        return { error: "Say why this order is going below what the stock may be sold for." }
      }
    }
  }
  const subtotal = money(grossTotal - orderDiscount)

  // A credit note is money we owe the buyer, carried as a balance below zero.
  // Using it settles part or all of the sale with no money coming in.
  const creditAsked = Math.max(0, money(Number(input.creditNoteAmount) || 0))
  let creditUse = 0
  if (creditAsked > 0) {
    if (!input.customerId) return { error: "A credit note belongs to a buyer. Pick the buyer first." }
    const holder = await prisma.customer.findUnique({ where: { id: input.customerId }, select: { name: true, currentBalance: true } })
    if (!holder) return { error: "We could not find that customer." }
    const available = Math.max(0, -money(holder.currentBalance))
    if (available <= 0.005) return { error: `${holder.name} has no credit note to use.` }
    creditUse = money(Math.min(creditAsked, available, subtotal))
  }
  /** What is left to settle once the credit note has been used. */
  const toPay = money(subtotal - creditUse)
  const validSplits = (input.splitTenders ?? []).filter((t) => Number.isFinite(t.amount) && t.amount > 0)
  const isSplit = input.paymentMethod === "SPLIT_PAYMENT" || validSplits.length > 1
  const isCreditTill = input.paymentMethod === "CREDIT"
  // Cash or Bank on the till always takes the full sale total. Credit sales keep
  // the typed deposit (one channel, or cash and bank together). That stops a lagged
  // Amount paid from under-recording a raised price.
  const rawPaid =
    isSplit && validSplits.length > 0
      ? validSplits.reduce((sum, t) => sum + t.amount, 0)
      : isCreditTill && validSplits.length === 1
        ? validSplits[0].amount
        : isCreditTill
          ? input.paidAmount
          : input.paymentMethod === "CASH" || input.paymentMethod === "TRANSFER" || input.paymentMethod === "POS"
            ? toPay
            : input.paidAmount

  const paid = money(Math.min(Math.max(0, Number.isFinite(Number(rawPaid)) ? Number(rawPaid) : 0), toPay))
  const due = money(toPay - paid)
  // The tenders as they really landed. Cash and bank typed past the bill is
  // change handed back, so the extra comes off cash first, then bank. Saving
  // the typed amounts made the payment lines and the till's cash add up to
  // more than the invoice was paid, and the drawer came up short at close.
  const landedSplits = (() => {
    let over = money(validSplits.reduce((sum, t) => sum + t.amount, 0) - paid)
    const rows = validSplits.map((t) => ({ ...t, amount: money(t.amount) }))
    for (const cashFirst of [true, false]) {
      for (const row of rows) {
        if (over <= 0) break
        if ((shopPayChannel(row.method) === "CASH") !== cashFirst) continue
        const take = Math.min(row.amount, over)
        row.amount = money(row.amount - take)
        over = money(over - take)
      }
    }
    return rows.filter((row) => row.amount > 0)
  })()
  // Sale label: credit when anything is still owed (even if today's money was cash + bank).
  // Fully paid with two channels stays Split payment. Fully paid with one channel is Cash or Bank.
  const method: PaymentMethod =
    toPay <= 0.005
      ? "CREDIT_NOTE"
      : paid < toPay
        ? "CREDIT"
        : isSplit
          ? "SPLIT_PAYMENT"
          : isCreditTill
            ? "CREDIT"
            : shopPayChannel(input.paymentMethod)

  // Money that actually came in today: Cash or Bank. Credit deposits use depositMethod
  // when there is only one channel; cash + bank uses the split lines.
  const receivedChannel: "CASH" | "TRANSFER" | "POS" =
    isSplit && validSplits[0]
      ? validSplits[0].method
      : validSplits.length === 1
        ? validSplits[0].method === "POS"
          ? "POS"
          : shopPayChannel(validSplits[0].method)
        : input.paymentMethod === "POS"
          ? "POS"
          : shopPayChannel(isCreditTill ? input.depositMethod || "TRANSFER" : input.paymentMethod)

  let bankAccountId: string | null = null
  // Bank money (full Bank sale, credit bank deposit, or the bank half of a split) must name the account.
  const bankOnSplits = validSplits.some((t) => shopPayChannel(t.method) === "TRANSFER")
  const moneyIsBank = receivedChannel !== "CASH"
  const needsNamedBank = paid > 0 && input.paymentMethod !== "POS" && (bankOnSplits || (!isSplit && moneyIsBank))
  if (needsNamedBank) {
    const wanted = String(input.bankAccountId || "").trim()
    if (!wanted) {
      return {
        error: "Pick which bank account received this money. Add banks under Money in and out if the list is empty.",
      }
    }
    const bank = await prisma.bankAccount.findFirst({
      where: { id: wanted, isActive: true, branchId: saleShopId },
      select: { id: true },
    })
    if (!bank) {
      return { error: "That bank account is not on the books for this shop. Pick another, or add it under Money in and out." }
    }
    bankAccountId = bank.id
  } else if (input.bankAccountId) {
    const bank = await prisma.bankAccount.findFirst({
      where: { id: String(input.bankAccountId), isActive: true, branchId: saleShopId },
      select: { id: true },
    })
    if (bank) bankAccountId = bank.id
  }

  if (due > 0 && !input.customerId) {
    return { error: "A credit sale or part payment needs a buyer name. A walk-in must pay everything now." }
  }
  if (input.collectLater && !input.customerId) {
    return { error: "Goods kept for the buyer to collect later need the buyer's name, so the shop knows who to hand them to." }
  }

  if (input.customerId && due > 0) {
    const customer = await prisma.customer.findUnique({ where: { id: input.customerId } })
    if (!customer) return { error: "We could not find that customer." }
    const nextDebt = money(customer.currentBalance) + creditUse + due
    if (money(customer.creditLimit) > 0 && nextDebt > money(customer.creditLimit) && !canOverrideCredit) {
      return { error: `${customer.name} would exceed the credit limit of ₦${money(customer.creditLimit).toLocaleString("en-NG")}.` }
    }
  }

  const invoiceNumber = generateDocNumber("INV")

  // Alerts are gathered while the books are being written and sent afterwards.
  // Fanning notifications out inside the transaction held stock rows locked for
  // as long as it took to write one row per member of staff.
  const lowStockAlerts: Array<{ productId: string; quantity: number; limit: number }> = []

  const posted = await settle(() =>
    prisma.$transaction(async (tx) => {
      const created = await tx.sale.create({
        data: {
          invoiceNumber,
          clientRef,
          branchId: saleShopId,
          userId: user.id,
          customerId: input.customerId || null,
          saleType: input.wholesale ? "WHOLESALE" : "RETAIL",
          isWholesale: Boolean(input.wholesale),
          collectLater: Boolean(input.collectLater),
          status: "COMPLETED",
          subtotal: grossTotal.toFixed(2),
          discount: orderDiscount.toFixed(2),
          discountReason: orderDiscount > 0 ? discountReason || null : null,
          priceApprovedById: approvedBy?.id ?? null,
          priceApprovedBy: approvedBy?.name ?? null,
          totalAmount: subtotal.toFixed(2),
          paidAmount: (paid + creditUse).toFixed(2),
          creditNoteUsed: creditUse.toFixed(2),
          paymentMethod: method,
          notes: input.notes,
          items: {
            create: input.items.map((item, index) => {
              const line = priceLines.get(index)
              return {
                productId: item.productId,
                imeiId: item.imeiId || null,
                quantity: item.quantity,
                unitPrice: item.unitPrice.toFixed(2),
                totalPrice: (item.unitPrice * item.quantity).toFixed(2),
                // Cost is copied in here, on the day of the sale. Reading it
                // from the product later meant a new batch at a new exchange
                // rate rewrote the profit on sales already made.
                costPrice: (line?.cost ?? 0).toFixed(2),
                listPrice: (line?.list ?? 0).toFixed(2),
                discount: discountOff(line?.list ?? 0, item.unitPrice, item.quantity).toFixed(2),
                priceReason: line?.reason || null,
                warrantyDays: item.warrantyDays != null ? Math.max(0, Number(item.warrantyDays)) : 0,
              }
            }),
          },
          payments:
            paid > 0
              ? {
                  create:
                    isSplit && landedSplits.length > 0
                      ? landedSplits.map((t) => ({
                          amount: t.amount.toFixed(2),
                          method: t.method,
                          bankAccountId: shopPayChannel(t.method) === "TRANSFER" ? bankAccountId : null,
                          reference: shopPayChannel(t.method) === "TRANSFER" ? input.paymentReference?.trim() || null : null,
                          receivedByUserId: user.id,
                        }))
                      : [
                          {
                            amount: paid.toFixed(2),
                            method: receivedChannel,
                            bankAccountId: receivedChannel === "CASH" ? null : bankAccountId,
                            reference: receivedChannel === "CASH" ? null : input.paymentReference?.trim() || null,
                            receivedByUserId: user.id,
                          },
                        ],
                }
              : undefined,
        },
      })

      // The checks above are for a helpful message. These are the ones that
      // decide the sale: a guarded write that only lands while the unit is still
      // In shop here, so two tills cannot both sell the same phone.
      //
      // Shelf quantity must move with the IMEI. Before this, phones were marked
      // Sold while Shop stock still showed them on the shelf — the Home
      // "phone list vs shelf" gaps were that bug showing up.
      for (const item of input.items) {
        if (!item.imeiId) continue
        const claimed = imeiById.get(item.imeiId)
        const label = claimed?.imei1 ?? "That phone"
        await claimImei(tx, {
          imeiId: item.imeiId,
          branchId: saleShopId,
          label,
          data: {
            status: "SOLD",
            saleId: created.id,
            customerId: input.customerId || null,
          },
        })
        await drawStock(tx, {
          productId: item.productId,
          branchId: saleShopId,
          quantity: item.quantity || 1,
          label,
          move: { kind: "SALE", reference: invoiceNumber, userId: user.id },
        })
        await tx.auditLog.create({
          data: {
            userId: user.id,
            action: "UPDATE",
            entityType: "IMEIRecord",
            entityId: label,
            oldValue: "IN_STOCK",
            newValue: JSON.stringify({ status: "SOLD", invoice: invoiceNumber, shelfDrawn: item.quantity || 1 }),
            branchId: saleShopId,
          },
        })
      }

      for (const [productId, wanted] of wantByProduct) {
        await drawStock(tx, {
          productId,
          branchId: saleShopId,
          quantity: wanted,
          label: productById.get(productId)?.name ?? "This item",
          move: { kind: "SALE", reference: invoiceNumber, userId: user.id },
        })
      }

      if (input.customerId) {
        // The database does the addition and hands back the real figure, so two
        // clerks posting to one customer at the same time cannot overwrite each
        // other's debt.
        // What is still owed goes on, and the credit note used comes off what
        // we owed them: both move the one balance up.
        const customer = await shiftCustomerBalance(tx, input.customerId, due + creditUse)
        const nextBalance = money(customer.currentBalance)
        if (creditUse > 0 && nextBalance - due > 0.005) {
          throw new ConflictError(
            `${customer.name}'s credit note was used on another sale while this one was being typed. Refresh and try again.`
          )
        }
        if (due > 0 && money(customer.creditLimit) > 0 && nextBalance > money(customer.creditLimit) && !canOverrideCredit) {
          throw new ConflictError(
            `${customer.name} went over their credit limit while this sale was being typed. They now owe ₦${nextBalance.toLocaleString("en-NG")}. Collect first, or ask the main admin.`
          )
        }
        await tx.ledgerEntry.create({
          data: {
            customerId: input.customerId,
            type: "SALE",
            amount: subtotal.toFixed(2),
            balance: (nextBalance + paid).toFixed(2),
            reference: invoiceNumber,
            description: "Sale in the shop",
          },
        })
        if (creditUse > 0) {
          // The credit was already in the balance, below zero. The sale line
          // above used it up; this line says so in words.
          await tx.ledgerEntry.create({
            data: {
              customerId: input.customerId,
              type: "CREDIT_NOTE",
              amount: "0.00",
              balance: (nextBalance + paid).toFixed(2),
              reference: invoiceNumber,
              description: `${formatCurrency(creditUse)} of their credit note used on this sale`,
            },
          })
        }
        if (paid > 0) {
          await tx.ledgerEntry.create({
            data: {
              customerId: input.customerId,
              type: "PAYMENT",
              amount: (-paid).toFixed(2),
              balance: nextBalance.toFixed(2),
              reference: invoiceNumber,
              description: "Money paid on an invoice",
            },
          })
        }
      }

      if (paid > 0) {
        if (isSplit && landedSplits.length > 0) {
          for (const t of landedSplits) {
            await tx.financeEntry.create({
              data: {
                branchId: saleShopId,
                account: t.method === "CASH" ? "CASH" : "BANK",
                type: "INCOME",
                amount: t.amount.toFixed(2),
                reference: invoiceNumber,
                description: `Sales revenue received (${t.method}): ${invoiceNumber}`,
              },
            })
          }
        } else {
          await tx.financeEntry.create({
            data: {
              branchId: saleShopId,
              account: receivedChannel === "CASH" ? "CASH" : "BANK",
              type: "INCOME",
              amount: paid.toFixed(2),
              reference: invoiceNumber,
              description: `Sales revenue received (${receivedChannel}): ${invoiceNumber}`,
            },
          })
        }
      }

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "Sale",
          entityId: invoiceNumber,
          newValue: JSON.stringify({
            total: subtotal,
            paid,
            ...(creditUse > 0 ? { creditNoteUsed: creditUse } : {}),
            method,
            ...(input.collectLater ? { collectLater: true } : {}),
            ...(orderDiscount > 0 ? { orderDiscount, discountReason: discountReason || null } : {}),
            ...(isSplit ? { splitTenders: landedSplits, typedTenders: validSplits } : {}),
            ...(approvedBy ? { priceApprovedBy: approvedBy.name, priceApprovedById: approvedBy.id } : {}),
            ...(input.queuedAt ? { postedFromOffline: true, queuedAt: input.queuedAt, offlineId: input.offlineId ?? null } : {}),
          }),
          branchId: saleShopId,
        },
      })

      for (const [productId] of wantByProduct) {
        const stock = await tx.inventory.findUnique({
          where: { productId_branchId: { productId, branchId: saleShopId } },
          select: { quantity: true, minStock: true },
        })
        if (!stock) continue
        const limit = lowStockLimit(stock.minStock, settings.lowStockThreshold)
        if (stock.quantity <= limit) lowStockAlerts.push({ productId, quantity: stock.quantity, limit })
      }

      return created
    })
  ).catch(async (error: unknown) => {
    // Two sends of one sale at the same moment: the first won the unique id,
    // and this one rolled back whole. Answer with the first invoice.
    const fault = error as { code?: unknown; meta?: { target?: unknown } } | null
    const sent = fault?.code === "P2002" && String(fault.meta?.target ?? "").includes("clientRef") ? await findSentSale() : null
    if (!sent) throw error
    return { data: sent, repeat: true as const }
  })

  if ("error" in posted) return { error: posted.error }
  const sale = posted.data
  if ("repeat" in posted) return { success: true, saleId: sale.id }

  await fanOutSaleAlerts({
    branchId: saleShopId,
    invoiceNumber,
    saleId: sale.id,
    due,
    customerId: input.customerId,
    lowStockAlerts: lowStockAlerts.map((row) => ({
      ...row,
      name: productById.get(row.productId)?.name ?? "Item",
    })),
  })

  if (input.offlineId) await markParkedPosted(input.offlineId, sale.id)
  if (input.priceRequestId && approvedBy) {
    // The approved ask has now been sold; it cannot be used again.
    await prisma.priceRequest.updateMany({
      where: { id: input.priceRequestId, sellerId: user.id, status: "APPROVED" },
      data: { status: "USED", saleId: sale.id },
    })
  }

  revalidatePath("/sales")
  revalidatePath("/pos")
  revalidatePath("/dashboard")
  revalidatePath("/finance")
  revalidatePath("/reports")
  revalidatePath("/profits")
  revalidatePath("/customers")
  revalidatePath("/imei")
  revalidatePath("/inventory")
  revalidatePath("/audit/books")
  revalidatePath("/notifications")
  return { success: true, saleId: sale.id }
}

/**
 * Low stock and unpaid-invoice alerts, sent after the sale is safely written.
 * One createMany per alert type rather than a row at a time, so a shop with
 * twenty staff still costs two writes.
 */
async function fanOutSaleAlerts(input: {
  branchId: string
  invoiceNumber: string
  saleId: string
  due: number
  customerId?: string
  lowStockAlerts: Array<{ name: string; quantity: number; limit: number }>
}) {
  try {
    if (input.lowStockAlerts.length) {
      const staff = await prisma.user.findMany({
        where: {
          isActive: true,
          OR: [{ branchId: input.branchId }, { role: { in: ["VAULT_MANAGER", "CEO", "SUPER_ADMIN", "BRANCH_MANAGER"] } }],
        },
        select: { id: true },
      })
      const rows = staff.flatMap((person) =>
        input.lowStockAlerts.map((alert) => ({
          userId: person.id,
          type: "LOW_STOCK" as const,
          title: "An item is running low",
          message: `Only ${alert.quantity} ${alert.name} left in this shop. We warn you at ${alert.limit}.`,
          actionUrl: "/inventory",
        }))
      )
      if (rows.length) await prisma.notification.createMany({ data: rows })
    }

    if (input.due > 0 && input.customerId) {
      const [watchers, customer] = await Promise.all([
        prisma.user.findMany({
          where: {
            isActive: true,
            OR: [{ role: { in: ["ACCOUNTANT", "CEO", "SUPER_ADMIN"] } }, { role: "BRANCH_MANAGER", branchId: input.branchId }],
          },
          select: { id: true },
        }),
        prisma.customer.findUnique({ where: { id: input.customerId }, select: { name: true } }),
      ])
      if (watchers.length) {
        await prisma.notification.createMany({
          data: watchers.map((person) => ({
            userId: person.id,
            type: "DUE_PAYMENT" as const,
            title: "This invoice is not fully paid",
            message: `${customer?.name ?? "The customer"} still owes ₦${input.due.toLocaleString("en-NG")} on ${input.invoiceNumber}`,
            actionUrl: `/sales/${input.saleId}`,
          })),
        })
      }
    }
  } catch {
    // The sale is already written and correct. A failed alert must never make
    // the till think the sale did not go through.
  }
}

export async function collectPayment(formData: FormData) {
  const user = await requireUser()
  // Same door as collecting on an invoice: it used to accept any signed-in job.
  if (!(await canSell(user.role)) && !(await canManageFinance(user.role))) {
    return { error: "You are not allowed to collect money from a customer. Ask the main admin." }
  }
  const customerId = String(formData.get("customerId"))
  const bankAccountIdRaw = String(formData.get("bankAccountId") || "").trim()
  const paymentReference = String(formData.get("paymentReference") || "").trim() || null
  const cashPart = Math.max(0, Number(formData.get("cashAmount") || 0) || 0)
  const bankPart = Math.max(0, Number(formData.get("bankAmount") || 0) || 0)
  const legacyAmount = Number(formData.get("amount") || 0)
  const legacyMethod = shopPayChannel(String(formData.get("method") || "TRANSFER"))
  // A down payment: money past what they owe (or with nothing owed) kept on
  // their account as credit to spend at the till, instead of change.
  const keepExtra = formData.get("keepExtra") === "1"

  const tenders: Array<{ method: "CASH" | "TRANSFER"; amount: number }> = []
  if (cashPart > 0 || bankPart > 0) {
    if (cashPart > 0) tenders.push({ method: "CASH", amount: cashPart })
    if (bankPart > 0) tenders.push({ method: "TRANSFER", amount: bankPart })
  } else if (legacyAmount > 0) {
    tenders.push({ method: legacyMethod, amount: legacyAmount })
  }

  const amount = money(tenders.reduce((sum, row) => sum + row.amount, 0))
  if (!customerId || amount <= 0) return { error: "Type how much was paid in cash, bank, or both." }

  const wantsBank = tenders.some((row) => row.method === "TRANSFER")
  if (wantsBank && !bankAccountIdRaw) {
    return { error: "Pick which bank account received this money." }
  }
  // The admin matches every bank collection to the bank statement by this.
  if (wantsBank && !paymentReference) {
    return { error: "Type the payment reference for the bank money." }
  }

  const payRef = generateDocNumber("PAY")
  const settleMethod = tenders.length > 1 ? ("SPLIT_PAYMENT" as const) : tenders[0].method

  // Asked here, not inside the posting: it can read permissions, and a
  // transaction waiting on a second connection can deadlock the pool.
  const seesAllShops = await canSeeAllBranches(user.role)
  const posted = await settle(() =>
    prisma.$transaction(async (tx) => {
      // Read the debt inside the posting, not before it. Two clerks taking money
      // from the same customer at once used to each work from the balance they
      // saw on their own screen, and the second write wiped out the first.
      const customer = await tx.customer.findUnique({
        where: { id: customerId },
        select: { id: true, name: true, branchId: true, currentBalance: true },
      })
      if (!customer) throw new ConflictError("We could not find that customer.")
      if (!seesAllShops && user.branchId !== customer.branchId) throw new ConflictError(OTHER_SHOP)
      const owing = money(customer.currentBalance)
      if (owing <= 0 && !keepExtra) {
        throw new ConflictError("This customer does not owe us anything. Tick Keep it as a down payment to take money in advance.")
      }

      let bankAccountId: string | null = null
      if (wantsBank) {
        const bank = await tx.bankAccount.findFirst({
          where: { id: bankAccountIdRaw, isActive: true, branchId: customer.branchId },
          select: { id: true },
        })
        if (!bank) throw new ConflictError("That bank account is not on the books for this shop.")
        bankAccountId = bank.id
      }

      // A transfer cannot be handed back over the counter. Bank money past what
      // is owed used to be cut down without a word: the bank statement showed
      // all of it and the books only the debt.
      const bankIn = tenders.filter((row) => row.method === "TRANSFER").reduce((sum, row) => sum + row.amount, 0)
      if (!keepExtra && bankIn > owing + 0.005) {
        throw new ConflictError(
          `${customer.name} owes ${formatCurrency(owing)}. ${formatCurrency(bankIn)} by bank is more than that, and bank money cannot be handed back as change. Tick Keep it as a down payment, or record ${formatCurrency(owing)} by bank here and pay the rest back to them by bank.`
        )
      }
      // With a down payment all of it is taken; otherwise only what is owed,
      // and cash past that is change.
      const toDebt = Math.max(0, Math.min(amount, owing))
      const collected = keepExtra ? amount : toDebt
      const advance = money(collected - toDebt)
      // Scale tenders down if they typed more than still owed.
      let leftToTake = collected
      const applied: Array<{ method: "CASH" | "TRANSFER"; amount: number }> = []
      // Bank first: a transfer is exactly what the statement shows, while cash
      // typed past what is owed is change handed back.
      for (const row of bankFirst(tenders)) {
        if (leftToTake <= 0) break
        const take = Math.min(row.amount, leftToTake)
        if (take > 0) {
          applied.push({ method: row.method, amount: take })
          leftToTake -= take
        }
      }

      const after = await shiftCustomerBalance(tx, customerId, -collected)
      const next = money(after.currentBalance)
      // Lower than this, someone else took money from them while this was
      // typed. A down payment may go below nought, from where it started.
      const floor = keepExtra ? money(owing - collected) : 0
      if (next < floor - 0.005) {
        throw new ConflictError(
          `${customer.name} was collected from while you were typing. Open their page again to see what is still owed.`
        )
      }

      await tx.ledgerEntry.create({
        data: {
          customerId,
          type: "PAYMENT",
          amount: (-collected).toFixed(2),
          balance: next.toFixed(2),
          reference: payRef,
          description:
            advance > 0.005
              ? toDebt > 0.005
                ? `Money collected on the customer account: ${formatCurrency(toDebt)} cleared what they owed, ${formatCurrency(advance)} kept as a down payment to spend at the till`
                : `Down payment of ${formatCurrency(advance)} kept on their account to spend at the till`
              : "Money collected on the customer account. Nothing on the invoice was changed",
        },
      })
      // Peel cash then bank across open invoices so each payment line keeps its channel.
      const pool = applied.map((row) => ({ ...row }))
      const openSales = await tx.sale.findMany({
        where: { customerId, status: "COMPLETED" },
        orderBy: { saleDate: "asc" },
        select: { id: true, totalAmount: true, paidAmount: true, paymentMethod: true },
      })
      // What a return already took off each invoice. Without this a payment was
      // spread onto an invoice whose goods had come back, and that invoice
      // read as paid while a still-open one stayed owing.
      const returnedOn = await returnedValueBySale(
        tx,
        openSales.map((sale) => sale.id)
      )
      for (const sale of openSales) {
        let due = dueAfterReturns(sale, returnedOn.get(sale.id) ?? 0)
        if (due <= 0) continue
        let appliedHere = 0
        for (const row of pool) {
          if (due <= 0 || row.amount <= 0) continue
          const take = Math.min(due, row.amount)
          await tx.payment.create({
            data: {
              saleId: sale.id,
              amount: take.toFixed(2),
              method: row.method,
              bankAccountId: row.method === "TRANSFER" ? bankAccountId : null,
              reference: row.method === "TRANSFER" ? paymentReference : payRef,
              notes: "Taken from what the customer paid on their account. The invoice was not changed.",
              receivedByUserId: user.id,
            },
          })
          row.amount -= take
          due -= take
          appliedHere += take
        }
        if (appliedHere > 0) {
          const credited = await creditInvoice(tx, sale.id, appliedHere)
          if (money(credited.paidAmount) >= money(credited.totalAmount)) {
            const finalMethod = settleMethod === "SPLIT_PAYMENT" || applied.length > 1 ? "SPLIT_PAYMENT" : applied[0].method
            await tx.sale.update({ where: { id: sale.id }, data: { paymentMethod: finalMethod } })
          }
        }
      }

      // The money-in lines. What paid invoices is already counted from the
      // payments above. What no invoice was waiting for (an opening balance,
      // a repair charge, a return's balance) has no payment, so it gets its
      // own line, which the till, the bank and money-in read. It used to be
      // written like the rest and read by none of them: the shop had the cash
      // and the books did not.
      for (const row of applied) {
        const unplaced = money(pool.find((left) => left.method === row.method)?.amount ?? 0)
        const placed = money(row.amount - unplaced)
        const account = row.method === "CASH" ? "CASH" : "BANK"
        if (placed > 0) {
          await tx.financeEntry.create({
            data: {
              branchId: customer.branchId,
              account,
              type: "INCOME",
              amount: placed.toFixed(2),
              reference: payRef,
              description: `Money collected from ${customer.name}`,
            },
          })
        }
        if (unplaced > 0) {
          await tx.financeEntry.create({
            data: {
              branchId: customer.branchId,
              account,
              bankAccountId: account === "BANK" ? bankAccountId : null,
              type: "INCOME",
              amount: unplaced.toFixed(2),
              reference: payRef,
              description: `${ON_ACCOUNT_NOTE}${customer.name}${row.method === "TRANSFER" && paymentReference ? ` · ref ${paymentReference}` : ""}`,
            },
          })
        }
      }

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "LedgerEntry",
          entityId: payRef,
          newValue: JSON.stringify({ customerId, collected, advance, tenders: applied, bankAccountId }),
          branchId: customer.branchId,
        },
      })
      return { collected, advance }
    })
  )

  if ("error" in posted) return { error: posted.error }

  revalidatePath("/customers")
  revalidatePath(`/customers/${customerId}`)
  revalidatePath("/finance")
  revalidatePath("/sales")
  revalidatePath("/dashboard")
  return { success: true, message: takenMessage(posted.data.collected, amount, posted.data.advance) }
}

/** What the cashier is told: what was recorded, and any cash to hand back. */
function takenMessage(collected: number, typed: number, advance = 0) {
  const change = money(typed - collected)
  if (advance > 0.005) {
    return collected - advance > 0.005
      ? `${formatCurrency(collected)} recorded: ${formatCurrency(collected - advance)} cleared what they owed, ${formatCurrency(advance)} kept as a down payment.`
      : `${formatCurrency(advance)} down payment kept on their account. They can spend it at the till.`
  }
  return change > 0.005
    ? `${formatCurrency(collected)} recorded, all that was owed. Hand back ${formatCurrency(change)} change.`
    : `${formatCurrency(collected)} recorded.`
}

export async function collectInvoicePayment(formData: FormData) {
  const user = await requireUser()
  if (!(await canSell(user.role)) && !(await canManageFinance(user.role))) {
    return { error: "You are not allowed to collect money on a sale. Ask the main admin." }
  }
  const saleId = String(formData.get("saleId") || "")
  const bankAccountIdRaw = String(formData.get("bankAccountId") || "").trim()
  const paymentReference = String(formData.get("paymentReference") || "").trim() || null
  const cashPart = Math.max(0, Number(formData.get("cashAmount") || 0) || 0)
  const bankPart = Math.max(0, Number(formData.get("bankAmount") || 0) || 0)
  const legacyAmount = Number(formData.get("amount") || 0)
  const legacyMethod = shopPayChannel(String(formData.get("method") || "TRANSFER"))

  const tenders: Array<{ method: "CASH" | "TRANSFER"; amount: number }> = []
  if (cashPart > 0 || bankPart > 0) {
    if (cashPart > 0) tenders.push({ method: "CASH", amount: cashPart })
    if (bankPart > 0) tenders.push({ method: "TRANSFER", amount: bankPart })
  } else if (legacyAmount > 0) {
    tenders.push({ method: legacyMethod, amount: legacyAmount })
  }

  const amount = tenders.reduce((sum, row) => sum + row.amount, 0)
  // A discount agreed after the sale: the customer met the CEO and settled for
  // less than the invoice. It takes the invoice down (the sale was worth less),
  // not the money: nothing comes into the till or the bank for it.
  const discount = Math.max(0, Math.round(Number(formData.get("discountAmount") || 0) || 0))
  const discountReason = String(formData.get("discountReason") || "").trim()
  if (!saleId || (amount <= 0 && discount <= 0)) {
    return { error: "Enter the amount collected in cash, bank, or both, or the discount given." }
  }
  if (discount > 0 && discountReason.length < 4) {
    return { error: "Say who agreed the discount and why, for example: Abu agreed by phone, customer paid early." }
  }

  const sale = await prisma.sale.findUnique({
    where: { id: saleId },
    select: {
      id: true,
      status: true,
      branchId: true,
      customerId: true,
      invoiceNumber: true,
      totalAmount: true,
      paidAmount: true,
      discountReason: true,
    },
  })
  if (!sale) return { error: "We could not find that sale." }
  if (!(await canReachBranch(user, sale.branchId))) return { error: OTHER_SHOP }
  if (sale.status !== "COMPLETED") return { error: "You can only collect money on a sale that is finished." }
  const returned = (await returnedValueBySale(prisma, [sale.id])).get(sale.id) ?? 0
  // Read against the customer's account too. An invoice whose debt an
  // exchange, a credit or a payment on the account already cleared used to
  // offer to collect it again, and the buyer could be charged twice.
  const owed = await invoiceDue(sale)
  if (owed.due <= 0) {
    return {
      error:
        owed.onAccount > 0
          ? "Nothing is owed on this sale: the buyer's account has already cleared it (an exchange, a credit or money paid on the account). See their page under Customers."
          : returned > 0
            ? "Nothing is owed on this sale: a return has already cleared it."
            : "This sale is already fully paid.",
    }
  }

  const wantsBank = tenders.some((row) => row.method === "TRANSFER")
  let bankAccountId: string | null = null
  if (wantsBank) {
    if (!bankAccountIdRaw) return { error: "Pick which bank account received this money." }
    // The admin matches every bank collection to the bank statement by this.
    if (!paymentReference) return { error: "Type the payment reference for the bank money." }
    const bank = await prisma.bankAccount.findFirst({
      where: { id: bankAccountIdRaw, isActive: true, branchId: sale.branchId },
      select: { id: true },
    })
    if (!bank) return { error: "That bank account is not on the books for this shop." }
    bankAccountId = bank.id
  }

  const posted = await settle(() =>
    prisma.$transaction(async (tx) => {
      // What is still owed is read inside the posting. Two clerks collecting on
      // one invoice used to both work from the same starting figure, so the shop
      // banked two payments but the invoice only recorded one.
      const fresh = await tx.sale.findUnique({
        where: { id: saleId },
        select: { id: true, customerId: true, status: true, totalAmount: true, paidAmount: true, discount: true },
      })
      if (!fresh) throw new ConflictError("We could not find that sale.")
      // Read against the customer's account too (see account-settled), so a
      // debt an exchange or a credit already cleared is not collected again.
      const owedBefore = (await invoiceDue(fresh, tx)).due
      if (owedBefore <= 0) {
        throw new ConflictError(`${sale.invoiceNumber} was settled while you were typing. Nothing is owed on it now.`)
      }
      if (discount > owedBefore + 0.005) {
        throw new ConflictError(
          `Only ${formatCurrency(owedBefore)} is owed on ${sale.invoiceNumber}. A discount cannot be more than what is still owed.`
        )
      }
      if (discount > 0) {
        // Only over the figures read above, so a collection or a correction
        // made in the meantime is not written over.
        const reasonLine = `Discount ${formatCurrency(discount)} on collection: ${discountReason}`
        const lowered = await tx.sale.updateMany({
          where: { id: sale.id, totalAmount: fresh.totalAmount, paidAmount: fresh.paidAmount },
          data: {
            discount: (money(fresh.discount) + discount).toFixed(2),
            totalAmount: (money(fresh.totalAmount) - discount).toFixed(2),
            discountReason: sale.discountReason ? `${sale.discountReason}\n${reasonLine}` : reasonLine,
          },
        })
        if (lowered.count !== 1) {
          throw new ConflictError(`${sale.invoiceNumber} changed while you were typing. Open it again to see what is still owed.`)
        }
        if (sale.customerId) {
          const after = await shiftCustomerBalance(tx, sale.customerId, -discount)
          await tx.ledgerEntry.create({
            data: {
              customerId: sale.customerId,
              type: "DISCOUNT",
              amount: (-discount).toFixed(2),
              balance: money(after.currentBalance).toFixed(2),
              reference: sale.invoiceNumber,
              description: `Discount on ${sale.invoiceNumber}: ${discountReason}`,
            },
          })
        }
      }
      const due = money(owedBefore - discount)
      const bankTyped = tenders.filter((row) => row.method === "TRANSFER").reduce((sum, row) => sum + row.amount, 0)
      if (due <= 0.005 && bankTyped > 0) {
        throw new ConflictError(
          `The discount clears all that was owed on ${sale.invoiceNumber}, so no bank money can be taken on it. Clear the bank box, or make the discount smaller.`
        )
      }
      if (amount <= 0 || due <= 0.005) {
        // Nothing to take, or the discount cleared it all.
        if (due <= 0.005) {
          const settled = await tx.sale.findUnique({ where: { id: sale.id }, select: { payments: { select: { method: true } } } })
          const channels = new Set((settled?.payments ?? []).map((row) => (row.method === "CASH" ? "CASH" : "TRANSFER")))
          const method: PaymentMethod =
            channels.size > 1 ? "SPLIT_PAYMENT" : channels.has("CASH") ? "CASH" : channels.size ? "TRANSFER" : "CREDIT"
          if (method !== "CREDIT") await tx.sale.update({ where: { id: sale.id }, data: { paymentMethod: method } })
        }
        await tx.auditLog.create({
          data: {
            userId: user.id,
            action: "UPDATE",
            entityType: "Sale",
            entityId: sale.invoiceNumber,
            oldValue: JSON.stringify({ total: money(fresh.totalAmount), owed: owedBefore }),
            newValue: JSON.stringify({
              discount,
              reason: discountReason,
              total: money(fresh.totalAmount) - discount,
              owed: due,
              collected: 0,
            }),
            branchId: sale.branchId,
            risk: "HIGH",
          },
        })
        return { collected: 0 }
      }
      // Bank money past what is owed cannot be handed back as change (see collectPayment).
      const bankIn = tenders.filter((row) => row.method === "TRANSFER").reduce((sum, row) => sum + row.amount, 0)
      if (bankIn > due + 0.005) {
        throw new ConflictError(
          `${formatCurrency(due)} is owed on ${sale.invoiceNumber}. ${formatCurrency(bankIn)} by bank is more than that, and bank money cannot be handed back as change. Record ${formatCurrency(due)} by bank here and pay the rest back to the buyer by bank.`
        )
      }
      const collected = Math.min(amount, due)
      let leftToTake = collected
      const applied: Array<{ method: "CASH" | "TRANSFER"; amount: number }> = []
      // Bank first: a transfer is exactly what the statement shows, while cash
      // typed past what is owed is change handed back.
      for (const row of bankFirst(tenders)) {
        if (leftToTake <= 0) break
        const take = Math.min(row.amount, leftToTake)
        if (take > 0) {
          applied.push({ method: row.method, amount: take })
          leftToTake -= take
        }
      }

      const credited = await creditInvoice(tx, sale.id, collected)
      if (money(credited.paidAmount) >= money(credited.totalAmount)) {
        const finalMethod = applied.length > 1 ? "SPLIT_PAYMENT" : applied[0].method
        await tx.sale.update({ where: { id: sale.id }, data: { paymentMethod: finalMethod } })
      }
      for (const row of applied) {
        await tx.payment.create({
          data: {
            saleId: sale.id,
            amount: row.amount.toFixed(2),
            method: row.method,
            bankAccountId: row.method === "TRANSFER" ? bankAccountId : null,
            reference: row.method === "TRANSFER" ? paymentReference : null,
            notes: "Money collected on a finished invoice. The items and IMEIs were not changed",
            receivedByUserId: user.id,
          },
        })
        await tx.financeEntry.create({
          data: {
            branchId: sale.branchId,
            account: row.method === "CASH" ? "CASH" : "BANK",
            type: "INCOME",
            amount: row.amount.toFixed(2),
            reference: sale.invoiceNumber,
            description: `Money collected on ${sale.invoiceNumber}`,
          },
        })
      }
      if (sale.customerId) {
        const after = await shiftCustomerBalance(tx, sale.customerId, -collected)
        // The statement line carries the real balance. Held at zero, a buyer
        // with a credit note read as owing nothing while the account said
        // we owed them, and the statement stopped adding up.
        const next = money(after.currentBalance)
        await tx.ledgerEntry.create({
          data: {
            customerId: sale.customerId,
            type: "PAYMENT",
            amount: (-collected).toFixed(2),
            balance: next.toFixed(2),
            reference: sale.invoiceNumber,
            description: `Money collected on ${sale.invoiceNumber}`,
          },
        })
      }
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entityType: "Payment",
          entityId: sale.invoiceNumber,
          newValue: JSON.stringify({
            collected,
            tenders: applied,
            bankAccountId,
            itemsUntouched: true,
            ...(discount > 0 ? { discount, discountReason, totalBefore: money(fresh.totalAmount) } : {}),
          }),
          branchId: sale.branchId,
          ...(discount > 0 ? { risk: "HIGH" as const } : {}),
        },
      })
      return { collected }
    })
  )

  if ("error" in posted) return { error: posted.error }

  // The CEO agrees a discount; whoever records it is not always the CEO. The
  // owners and the books hear of every one, so a discount nobody agreed is seen.
  if (discount > 0 && user.role !== "CEO") {
    try {
      await alertWatchers(
        "Discount given on a credit sale",
        `${user.name || user.email} took ${formatCurrency(discount)} off ${sale.invoiceNumber}. Reason: ${discountReason}`,
        `/sales/${sale.id}`
      )
    } catch {
      // The discount is written. A failed alert must not report it as failed.
    }
  }

  revalidatePath("/sales")
  revalidatePath(`/sales/${sale.id}`)
  if (sale.customerId) revalidatePath(`/customers/${sale.customerId}`)
  revalidatePath("/finance")
  revalidatePath("/dashboard")
  if (discount > 0) {
    revalidatePath("/reports")
    revalidatePath("/profits")
  }
  const taken = posted.data.collected > 0 || amount > 0 ? takenMessage(posted.data.collected, amount) : ""
  const off = discount > 0 ? `${formatCurrency(discount)} discount taken off the invoice.` : ""
  return { success: true, message: [taken, off].filter(Boolean).join(" ") }
}

export async function attachSaleCustomer(formData: FormData) {
  const user = await requireUser()
  if (!(await canSell(user.role)) && !(await canManageFinance(user.role))) {
    return { error: "You are not allowed to put a buyer name on this sale. Ask the main admin." }
  }

  const saleId = String(formData.get("saleId") || "")
  const existingId = String(formData.get("customerId") || "").trim()
  const name = String(formData.get("name") || "").trim()
  const phone = String(formData.get("phone") || "").trim()

  const sale = await prisma.sale.findUnique({
    where: { id: saleId },
    include: { items: true, imeis: true },
  })
  if (!sale) return { error: "We could not find that sale." }
  // Putting the wrong buyer right is a correction: the CEO and the main admin.
  const previousCustomerId = sale.customerId
  if (previousCustomerId) {
    if (!isShopOwner(user.role)) {
      return { error: "This sale already has a buyer name. Only the CEO or the main admin can change it." }
    }
    if (sale.status === "CANCELLED") return { error: "This sale was cancelled. Its buyer stays as it was." }
    if (money(sale.creditNoteUsed) > 0) {
      return {
        error:
          "Part of this sale was paid from the buyer's credit note, so the buyer cannot be changed. Cancel the sale and sell it again.",
      }
    }
    const returned = await prisma.stockReturn.count({ where: { saleId: sale.id } })
    if (returned > 0) {
      return { error: "Something on this sale was already returned, so the buyer cannot be changed. Cancel the sale and sell it again." }
    }
  }

  const scoped = await scopedBranchId(user.role, user.branchId)
  if (scoped && sale.branchId !== scoped) return { error: "You can only add a customer name on sales from your own shop." }

  let customer = existingId
    ? await prisma.customer.findUnique({ where: { id: existingId } })
    : phone
      ? await prisma.customer.findUnique({ where: { phone } })
      : null

  if (!customer) {
    if (!name || !phone) return { error: "Pick an existing customer or enter name and phone." }
    customer = await prisma.customer.create({
      data: {
        name,
        phone,
        branchId: sale.branchId,
      },
    })
  } else if (name && customer.name !== name && !existingId) {
    return { error: `Phone ${phone} already belongs to ${customer.name}. Pick them from the list.` }
  }

  if (scoped && customer.branchId !== scoped && customer.branchId !== sale.branchId) {
    return { error: "That customer belongs to another shop." }
  }

  const due = money(sale.totalAmount) - money(sale.paidAmount)
  if (previousCustomerId === customer.id) return { error: `${customer.name} is already the buyer on this sale.` }
  if (due > 0) {
    const next = money(customer.currentBalance) + due
    const limit = money(customer.creditLimit)
    const hq = await can(user.role, "action.override_floor")
    if (limit > 0 && next > limit && !hq) {
      return { error: `Adding this unpaid sale would take ${customer.name} over their credit limit.` }
    }
  }

  const buyer = customer

  const posted = await settle(() =>
    prisma.$transaction(async (tx) => {
      // Only attach if the sale is still a walk-in. Two clerks naming the same
      // invoice at once would otherwise post the debt to the customer twice.
      const claimed = await tx.sale.updateMany({
        where: { id: sale.id, customerId: previousCustomerId },
        data: { customerId: buyer.id },
      })
      if (claimed.count !== 1) {
        throw new ConflictError("Someone else just put a customer name on this sale. Refresh to see it.")
      }
      // What the wrong buyer still owed on this sale comes off their account.
      if (previousCustomerId && due > 0) {
        const before = await shiftCustomerBalance(tx, previousCustomerId, -due)
        await tx.ledgerEntry.create({
          data: {
            customerId: previousCustomerId,
            type: "ADJUSTMENT",
            amount: (-due).toFixed(2),
            balance: money(before.currentBalance).toFixed(2),
            reference: sale.invoiceNumber,
            description: `${sale.invoiceNumber} moved to ${buyer.name}: it was put on the wrong buyer`,
          },
        })
      }
      await tx.imeiRecord.updateMany({
        where: { saleId: sale.id },
        data: { customerId: buyer.id },
      })
      if (due > 0) {
        const after = await shiftCustomerBalance(tx, buyer.id, due)
        await tx.ledgerEntry.create({
          data: {
            customerId: buyer.id,
            type: "SALE",
            amount: due.toFixed(2),
            balance: money(after.currentBalance).toFixed(2),
            reference: sale.invoiceNumber,
            description: previousCustomerId
              ? `${sale.invoiceNumber} moved here from another buyer`
              : `A buyer name was put on the unpaid sale ${sale.invoiceNumber}`,
          },
        })
      }
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Sale",
          entityId: sale.invoiceNumber,
          oldValue: previousCustomerId ? JSON.stringify({ customerId: previousCustomerId }) : "WALK_IN",
          newValue: JSON.stringify({ customerId: buyer.id, customer: buyer.name, itemsUntouched: true, due }),
          branchId: sale.branchId,
        },
      })
    })
  )

  if ("error" in posted) return { error: posted.error }

  revalidatePath("/sales")
  revalidatePath(`/sales/${sale.id}`)
  revalidatePath(`/customers/${customer.id}`)
  if (previousCustomerId) revalidatePath(`/customers/${previousCustomerId}`)
  revalidatePath("/customers")
  revalidatePath("/returns")
  revalidatePath("/imei")
  revalidatePath("/pos")
  return { success: true }
}

/**
 * Every receipt for a stretch of days, for filing or handing to accounts.
 *
 * Read only. It reprints what the sales already say and changes nothing.
 */
export async function getReceiptsForRange(from: string, to: string) {
  const user = await requireUser()
  if (!(await can(user.role, "view.sales"))) return { error: "You are not allowed to see sales. Ask the main admin." as const }

  const branchId = await viewBranchFilter(user)
  // Shop days run midnight to midnight in Lagos, not on the server's clock.
  if (!isWatDayKey(from) || !isWatDayKey(to)) {
    return { error: "Pick the first day and the last day." as const }
  }
  const start = watBounds(from).start
  const end = new Date(watBounds(to).end.getTime() - 1)
  if (start > end) return { error: "The first day must come before the last day." as const }

  const sales = await prisma.sale.findMany({
    where: {
      status: "COMPLETED",
      saleDate: { gte: start, lte: end },
      ...(branchId ? { branchId } : {}),
    },
    include: {
      branch: true,
      user: { select: { name: true } },
      customer: { select: { name: true, phone: true } },
      items: { include: { product: true, imei: { select: { imei1: true } } } },
    },
    orderBy: { saleDate: "asc" },
    take: 500,
  })

  const settings = await getAppSettings()
  const brand = letterheadFromSettings(settings)
  return {
    receipts: sales.map((sale) => ({
      company: brand.name,
      tagline: brand.tagline,
      logoSrc: brand.logoSrc,
      footer: brand.footer,
      invoiceNumber: sale.invoiceNumber,
      branch: sale.branch.name,
      address: brand.address || sale.branch.address,
      shopPhone: brand.phone || sale.branch.phone,
      email: brand.email,
      cashier: sale.user.name ?? "Staff",
      customer: sale.customer?.name ?? null,
      customerPhone: sale.customer?.phone ?? null,
      soldAt: sale.saleDate.toISOString(),
      items: sale.items.map((item) => ({
        name: item.product.name,
        imei: item.imei?.imei1 ?? null,
        quantity: item.quantity,
        amount: money(item.totalPrice),
      })),
      total: money(sale.totalAmount),
      paid: money(sale.paidAmount),
      method: String(sale.paymentMethod),
      notes: sale.notes,
    })),
  }
}

/**
 * Correct the price typed on one line of a finished sale.
 *
 * Invoices are not rewritten by staff. This is the CEO's and the main admin's
 * correction for a price typed wrong, with the reason kept and the old figure
 * in Who did what. The invoice total and the buyer's balance follow:
 * whatever the sale now comes to, less what was paid, is what they owe. A
 * correction cannot leave a sale paid past its total: money handed back goes
 * through a return, where it is counted out properly.
 *
 * `moneyTypedWrong` is for when the money taken was typed with the same slip:
 * the one payment on the sale is brought to the corrected total. It is only
 * allowed while that day has not been closed.
 */
export async function correctSaleLinePrice(formData: FormData) {
  const user = await requireUser()
  if (user.role !== "CEO" && user.role !== "SUPER_ADMIN") {
    return { error: "Only the CEO or the main admin can correct a finished sale." }
  }
  const saleItemId = String(formData.get("saleItemId") || "")
  const priceTyped = String(formData.get("unitPrice") ?? "").trim()
  const quantityTyped = String(formData.get("quantity") ?? "").trim()
  const reason = String(formData.get("reason") || "").trim()
  const moneyTypedWrong = String(formData.get("moneyTypedWrong") || "") === "on"
  if (!saleItemId) return { error: "Pick the line to correct." }
  if (!priceTyped && !quantityTyped) return { error: "Type the right price, the right quantity, or both." }
  if (reason.length < 4) return { error: "Say why the line is being corrected, for Who did what." }

  const line = await prisma.saleItem.findUnique({
    where: { id: saleItemId },
    include: {
      product: { select: { name: true } },
      sale: { include: { items: true, payments: true, customer: { select: { id: true, name: true } } } },
    },
  })
  if (!line) return { error: "We could not find that line." }
  const sale = line.sale
  if (!(await canReachBranch(user, sale.branchId))) return { error: OTHER_SHOP }
  if (sale.status !== "COMPLETED") return { error: "Only a finished sale can be corrected." }
  const oldPrice = money(line.unitPrice)
  // Left blank, the price or the quantity stays as it is.
  const nextPrice = priceTyped ? money(Number(priceTyped)) : oldPrice
  if (!Number.isFinite(nextPrice) || nextPrice < 0) return { error: "Type the right price for one unit." }
  const nextQty = quantityTyped ? Number(quantityTyped) : line.quantity
  if (!Number.isInteger(nextQty) || nextQty < 1) {
    return { error: "Type the right quantity, 1 or more. To take the whole line off, use a return or cancel the sale." }
  }
  if (line.imeiId && nextQty !== 1) return { error: "A phone line is always 1. To change the phone, use Change the phone." }
  if (Math.abs(oldPrice - nextPrice) < 0.005 && nextQty === line.quantity) {
    return { error: "That is already the price and quantity on this line." }
  }
  const returns = await prisma.stockReturn.count({ where: { saleId: sale.id, status: { not: "REJECTED" } } })
  if (returns) {
    return {
      error:
        "Something on this sale has been returned, and the return was valued from these prices. Correct the return first, or ask for help.",
    }
  }

  const delta = money(nextPrice * nextQty - oldPrice * line.quantity)
  const subtotal = money(money(sale.subtotal) + delta)
  const discount = money(sale.discount)
  if (discount > subtotal + 0.005) return { error: "The order discount on this sale would be more than the corrected sale." }
  const total = money(subtotal - discount)
  const settled = money(sale.paidAmount)
  const creditUsed = money(sale.creditNoteUsed)
  const moneyIn = money(settled - creditUsed)

  // When the money was typed wrong too: the one payment line comes to what
  // the sale now asks, less any credit note used.
  let paymentFix: { id: string; from: number; to: number; method: string } | null = null
  if (moneyTypedWrong) {
    if (sale.payments.length !== 1) {
      return { error: "This sale was paid in more than one go, so its money cannot be corrected here. Correct the price only." }
    }
    const pay = sale.payments[0]
    const to = Math.max(0, money(total - creditUsed))
    if (Math.abs(to - money(pay.amount)) < 0.005) return { error: "The money on this sale already matches. Untick money typed wrong." }
    paymentFix = { id: pay.id, from: money(pay.amount), to, method: pay.method }
  }
  const nextSettled = paymentFix ? money(paymentFix.to + creditUsed) : settled
  // The shop's walk-in name is a record too, but nobody owes on it.
  const buyerId = sale.customer && !/walk-?in/i.test(sale.customer.name) ? sale.customerId : null
  const overpaid = Math.max(0, money(nextSettled - total))
  if (overpaid > 0.005) {
    return {
      error: `${formatCurrency(nextSettled)} was paid on this sale, more than the corrected ${formatCurrency(total)}. If the money was typed with the same slip, tick that box. If the buyer really paid it, give the ${formatCurrency(overpaid)} back through a return.`,
    }
  }
  if (total > nextSettled + 0.005 && !buyerId) {
    return {
      error: `The corrected sale is ${formatCurrency(total)} but ${formatCurrency(nextSettled)} was paid. A walk-in cannot owe. Put the buyer's name on the sale first.`,
    }
  }
  const nextPaid = Math.min(nextSettled, total)
  const oldDue = Math.max(0, money(sale.totalAmount) - settled)
  const newDue = Math.max(0, total - nextPaid)
  const balanceShift = money(newDue - oldDue)
  // Still owing is a credit sale. Settled now, it takes the name of how it was paid.
  const channels = new Set(sale.payments.map((pay) => (pay.method === "CASH" ? "CASH" : "TRANSFER")))
  const settledAs: PaymentMethod =
    channels.size > 1
      ? "SPLIT_PAYMENT"
      : channels.has("CASH")
        ? "CASH"
        : channels.size
          ? "TRANSFER"
          : creditUsed > 0
            ? "CREDIT_NOTE"
            : sale.paymentMethod
  const nextMethod: PaymentMethod = newDue > 0.005 ? "CREDIT" : sale.paymentMethod === "CREDIT" ? settledAs : sale.paymentMethod

  try {
    await prisma.$transaction(async (tx) => {
      await tx.saleItem.update({
        where: { id: line.id },
        data: {
          quantity: nextQty,
          unitPrice: nextPrice.toFixed(2),
          totalPrice: (nextPrice * nextQty).toFixed(2),
          discount: discountOff(money(line.listPrice), nextPrice, nextQty).toFixed(2),
          priceReason: `Corrected: ${reason}`,
        },
      })
      // More pieces sold come off the shelf; fewer go back on it.
      if (nextQty > line.quantity) {
        await drawStock(tx, {
          productId: line.productId,
          branchId: sale.branchId,
          quantity: nextQty - line.quantity,
          label: line.product.name,
          move: { kind: "SALE", reference: sale.invoiceNumber, userId: user.id },
        })
      } else if (nextQty < line.quantity) {
        await returnStock(tx, {
          productId: line.productId,
          branchId: sale.branchId,
          quantity: line.quantity - nextQty,
          move: { kind: "SALE_REVERSED", reference: sale.invoiceNumber, userId: user.id },
        })
      }
      // Only over the figures read above. Money collected on this invoice, or
      // another line corrected, in the meantime would otherwise be written over.
      const rewritten = await tx.sale.updateMany({
        where: { id: sale.id, subtotal: sale.subtotal, totalAmount: sale.totalAmount, paidAmount: sale.paidAmount },
        data: {
          subtotal: subtotal.toFixed(2),
          totalAmount: total.toFixed(2),
          paidAmount: nextPaid.toFixed(2),
          paymentMethod: nextMethod,
        },
      })
      if (rewritten.count !== 1) {
        throw new ConflictError(`${sale.invoiceNumber} changed while you were correcting it. Open it again and redo the correction.`)
      }
      if (paymentFix) {
        await tx.payment.update({ where: { id: paymentFix.id }, data: { amount: paymentFix.to.toFixed(2) } })
        const entry = await tx.financeEntry.findFirst({
          where: { reference: sale.invoiceNumber, type: "INCOME", amount: paymentFix.from.toFixed(2) },
          orderBy: { createdAt: "asc" },
        })
        if (entry) await tx.financeEntry.update({ where: { id: entry.id }, data: { amount: paymentFix.to.toFixed(2) } })
      }
      if (buyerId && Math.abs(balanceShift) > 0.005) {
        const after = await shiftCustomerBalance(tx, buyerId, balanceShift)
        await tx.ledgerEntry.create({
          data: {
            customerId: buyerId,
            type: "ADJUSTMENT",
            amount: balanceShift.toFixed(2),
            balance: money(after.currentBalance).toFixed(2),
            reference: sale.invoiceNumber,
            description: `Line corrected on ${sale.invoiceNumber}: sale now ${formatCurrency(total)}`,
          },
        })
      }
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Sale",
          entityId: sale.invoiceNumber,
          oldValue: JSON.stringify({
            item: line.product.name,
            quantity: line.quantity,
            unitPrice: oldPrice,
            total: money(sale.totalAmount),
            paid: settled,
          }),
          newValue: JSON.stringify({
            item: line.product.name,
            quantity: nextQty,
            unitPrice: nextPrice,
            total,
            paid: nextPaid,
            moneyCorrected: paymentFix ? { from: paymentFix.from, to: paymentFix.to, method: paymentFix.method } : null,
            reason,
            note: `${line.product.name} on ${sale.invoiceNumber} corrected from ${line.quantity} × ${formatCurrency(oldPrice)} to ${nextQty} × ${formatCurrency(nextPrice)}. Sale now ${formatCurrency(total)}.`,
          }),
          branchId: sale.branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: error instanceof ConflictError ? error.message : "Could not correct this sale. Nothing was changed." }
  }

  revalidatePath(`/sales/${sale.id}`)
  revalidatePath("/sales")
  revalidatePath("/finance")
  revalidatePath("/dashboard")
  revalidatePath("/reports")
  revalidatePath("/profits")
  if (nextQty !== line.quantity) {
    revalidatePath("/inventory")
    revalidatePath("/pos")
  }
  if (sale.customerId) revalidatePath(`/customers/${sale.customerId}`)
  return { success: true }
}

/**
 * The wrong phone was scanned on a sale: put the right one on the line. The
 * phone typed wrong goes back In shop, the right one is sold in its place.
 * The price stays as it was (correct it on its own if it was wrong too); the
 * line takes the right phone's item and cost, so profit reads true.
 */
export async function changeSalePhone(formData: FormData) {
  const user = await requireUser()
  if (!isShopOwner(user.role)) return { error: "Only the CEO or the main admin can change the phone on a finished sale." }
  const saleItemId = String(formData.get("saleItemId") || "")
  const code = String(formData.get("imei") || "")
    .replace(/[\s-]/g, "")
    .trim()
  const reason = String(formData.get("reason") || "").trim()
  if (!saleItemId) return { error: "Pick the line with the wrong phone." }
  if (!code) return { error: "Scan or type the IMEI of the phone that was really sold." }
  if (reason.length < 4) return { error: "Say why the phone is being changed, for Who did what." }

  const line = await prisma.saleItem.findUnique({
    where: { id: saleItemId },
    include: { product: { select: { name: true } }, imei: true, sale: true },
  })
  if (!line) return { error: "We could not find that line." }
  const sale = line.sale
  if (!(await canReachBranch(user, sale.branchId))) return { error: OTHER_SHOP }
  if (sale.status !== "COMPLETED") return { error: "Only a finished sale can be corrected." }
  if (!line.imei) return { error: "That line has no phone on it. Correct its quantity instead." }
  if (line.imei.status !== "SOLD" || line.imei.saleId !== sale.id) {
    return { error: `${line.imei.imei1} is no longer sold on this sale (it was returned or moved). Undo that first.` }
  }
  const returns = await prisma.stockReturn.count({ where: { saleId: sale.id, status: { not: "REJECTED" } } })
  if (returns) return { error: "Something on this sale has been returned. Correct the return first." }

  const sameNumber: Prisma.ImeiRecordWhereInput[] = [
    { imei1: code },
    { imei2: code },
    { serialNumber: { equals: code, mode: "insensitive" } },
  ]
  const right = await prisma.imeiRecord.findFirst({
    where: { status: "IN_STOCK", branchId: sale.branchId, OR: sameNumber },
    include: { product: { select: { name: true, costPrice: true } } },
  })
  if (!right) return { error: await whyNotOnTill(sameNumber, sale.branchId) }
  if (right.id === line.imei.id) return { error: "That is already the phone on this line." }
  const [onTransfer, onSwap] = await Promise.all([reservedTransferImeiSet(sale.branchId), reservedSwapImeiSet(sale.branchId)])
  if (onTransfer.has(right.imei1) || onSwap.has(right.imei1)) {
    return { error: `${right.imei1} is waiting on a transfer or a Swap Deal, so it cannot be sold.` }
  }
  const wrong = line.imei

  try {
    await prisma.$transaction(async (tx) => {
      const back = await tx.imeiRecord.updateMany({
        where: { id: wrong.id, status: "SOLD", saleId: sale.id },
        data: { status: "IN_STOCK", saleId: null, customerId: null, branchId: sale.branchId },
      })
      if (back.count !== 1) throw new ConflictError(`${wrong.imei1} moved while you were correcting the sale. Open it again.`)
      await returnStock(tx, {
        productId: line.productId,
        branchId: sale.branchId,
        quantity: 1,
        move: { kind: "SALE_REVERSED", reference: sale.invoiceNumber, userId: user.id },
      })
      await claimImei(tx, {
        imeiId: right.id,
        branchId: sale.branchId,
        label: right.imei1,
        data: { status: "SOLD", saleId: sale.id, customerId: sale.customerId },
      })
      await drawStock(tx, {
        productId: right.productId,
        branchId: sale.branchId,
        quantity: 1,
        label: right.product.name,
        move: { kind: "SALE", reference: sale.invoiceNumber, userId: user.id },
      })
      await tx.saleItem.update({
        where: { id: line.id },
        data: {
          imeiId: right.id,
          productId: right.productId,
          costPrice: money(right.product.costPrice).toFixed(2),
          priceReason: [line.priceReason, `Phone changed from ${wrong.imei1}: ${reason}`].filter(Boolean).join(" · "),
        },
      })
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          entityType: "Sale",
          entityId: sale.invoiceNumber,
          oldValue: JSON.stringify({ item: line.product.name, imei: wrong.imei1 }),
          newValue: JSON.stringify({
            item: right.product.name,
            imei: right.imei1,
            reason,
            note: `Phone on ${sale.invoiceNumber} changed from ${wrong.imei1} to ${right.imei1}. ${wrong.imei1} is back In shop.`,
          }),
          branchId: sale.branchId,
          risk: "HIGH",
        },
      })
    })
  } catch (error) {
    return { error: error instanceof ConflictError ? error.message : "Could not change the phone. Nothing was changed." }
  }

  for (const path of [`/sales/${sale.id}`, "/sales", "/imei", "/inventory", "/pos", "/profits", "/reports"]) revalidatePath(path)
  return { success: true, message: `${right.imei1} is now on ${sale.invoiceNumber}. ${wrong.imei1} is back In shop.` }
}

/**
 * The buyer (or their rider) came for goods paid for earlier. Only the
 * hand-over is written: the stock left the shelf at the sale and the money is
 * on the invoice, so neither moves again. Guarded, so two people pressing at
 * once hand it over once.
 */
export async function handOverSale(formData: FormData) {
  const user = await requireUser()
  if (!(await canSell(user.role))) return { error: "You are not allowed to hand goods over. Ask the main admin." }
  const saleId = String(formData.get("saleId") || "")
  const collectedBy = String(formData.get("collectedBy") || "")
    .trim()
    .slice(0, 120)
  const sale = await prisma.sale.findUnique({
    where: { id: saleId },
    select: {
      id: true,
      invoiceNumber: true,
      branchId: true,
      status: true,
      collectLater: true,
      handedOverAt: true,
      customer: { select: { name: true } },
    },
  })
  if (!sale || !(await canReachBranch(user, sale.branchId))) return { error: "We could not find that sale." }
  if (!sale.collectLater) return { error: "This sale was handed over at the till." }
  if (sale.status !== "COMPLETED") return { error: "This sale is not finished, so there is nothing to hand over." }
  const to = collectedBy || sale.customer?.name || "The buyer"
  const { count } = await prisma.sale.updateMany({
    where: { id: sale.id, handedOverAt: null },
    data: { handedOverAt: new Date(), handedOverById: user.id, handedOverTo: to },
  })
  if (count !== 1) return { error: `${sale.invoiceNumber} was already handed over.` }
  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "UPDATE",
      entityType: "Sale",
      entityId: sale.invoiceNumber,
      newValue: JSON.stringify({ handedOverTo: to }),
      branchId: sale.branchId,
    },
  })
  revalidatePath("/sales")
  revalidatePath(`/sales/${sale.id}`)
  revalidatePath("/dashboard")
  revalidatePath("/imei")
  return { success: true }
}

/** Paid-for goods still in the shop, waiting for their buyer, oldest first. */
export async function getAwaitingPickup() {
  const user = await requireUser()
  if (!(await can(user.role, "view.sales"))) return []
  const shop = await viewBranchFilter(user)
  const rows = await prisma.sale.findMany({
    where: { collectLater: true, handedOverAt: null, status: "COMPLETED", ...(shop ? { branchId: shop } : {}) },
    select: {
      id: true,
      invoiceNumber: true,
      saleDate: true,
      totalAmount: true,
      paidAmount: true,
      branch: { select: { code: true } },
      customer: { select: { name: true, phone: true } },
      items: { select: { quantity: true, product: { select: { name: true } } } },
    },
    orderBy: { saleDate: "asc" },
    take: 100,
  })
  return rows.map((row) => ({
    id: row.id,
    invoiceNumber: row.invoiceNumber,
    saleDate: row.saleDate.toISOString(),
    shop: row.branch.code,
    buyer: row.customer?.name ?? "",
    phone: row.customer?.phone ?? "",
    items: row.items.map((item) => `${item.quantity > 1 ? `${item.quantity} × ` : ""}${item.product.name}`).join(", "),
    owed: Math.max(0, money(row.totalAmount) - money(row.paidAmount)),
  }))
}
