/**
 * A made-up phone dealer for a throwaway database: three branches, a supplier,
 * a neighbouring shop, phones with IMEIs, accessories, two sales and a debt.
 * Used by CI before `npm run check:all`, by local testing, and by the product
 * demo. Every name, phone number and IMEI here is invented.
 *
 *   NEXT_PUBLIC_EDITION=stockvaults SEED_DEMO_USERS=true npx tsx prisma/seed-users.ts
 *   SEED_DEMO_DATA=true npx tsx prisma/seed-demo.ts
 *
 * seed-users gives the head-office logins (@stockvaults.test). This adds the
 * shop staff for the demo branches, on the same reserved .test addresses.
 *
 * Refuses to run unless SEED_DEMO_DATA=true, and refuses on a database that
 * already holds sales, so it can never write into a real company's books.
 * Stock goes on the shelf through the same guarded helpers the app uses, so
 * every shelf figure is explained by the stock ledger.
 */
import { PrismaClient, type UserRole } from "@prisma/client"
import * as bcrypt from "bcryptjs"
import { claimImei, drawStock, returnStock, shiftCustomerBalance } from "../src/lib/concurrency"

const prisma = new PrismaClient()

const BRANCHES = [
  { code: "MAIN", name: "Warehouse, Ikeja", address: "Demo warehouse, Ikeja, Lagos", isHq: true },
  { code: "CVL", name: "Computer Village shop", address: "Demo shop, Otigba Street, Ikeja, Lagos", isHq: false },
  { code: "ALB", name: "Alaba shop", address: "Demo shop, Alaba International Market, Lagos", isHq: false },
] as const

type DemoProduct = {
  sku: string
  name: string
  brand: string
  category: string
  condition: "BRAND_NEW" | "UK_USED"
  tracking: "IMEI" | "SERIAL" | "NONE"
  storage?: string
  color?: string
  cost: number
  min: number
  price: number
  warrantyDays: number
  /** Units per branch code. */
  stock: Partial<Record<(typeof BRANCHES)[number]["code"], number>>
}

const PRODUCTS: DemoProduct[] = [
  { sku: "DEMO-IP13-128", name: "iPhone 13 128GB", brand: "Apple", category: "Phones", condition: "UK_USED", tracking: "IMEI", storage: "128GB", color: "Blue", cost: 520000, min: 560000, price: 590000, warrantyDays: 30, stock: { MAIN: 2, CVL: 3, ALB: 1 } },
  { sku: "DEMO-SA15-128", name: "Samsung Galaxy A15 128GB", brand: "Samsung", category: "Phones", condition: "BRAND_NEW", tracking: "IMEI", storage: "128GB", color: "Black", cost: 185000, min: 199000, price: 215000, warrantyDays: 365, stock: { MAIN: 4, CVL: 2, ALB: 2 } },
  { sku: "DEMO-TSP20-256", name: "Tecno Spark 20 256GB", brand: "Tecno", category: "Phones", condition: "BRAND_NEW", tracking: "IMEI", storage: "256GB", color: "Gold", cost: 142000, min: 152000, price: 165000, warrantyDays: 365, stock: { CVL: 3, ALB: 3 } },
  { sku: "DEMO-HP840", name: "HP EliteBook 840 G6", brand: "HP", category: "Laptops", condition: "UK_USED", tracking: "SERIAL", storage: "256GB SSD", cost: 310000, min: 335000, price: 360000, warrantyDays: 30, stock: { MAIN: 1, CVL: 1 } },
  { sku: "DEMO-ORM-20W", name: "Oraimo 20W charger", brand: "Oraimo", category: "Accessories", condition: "BRAND_NEW", tracking: "NONE", cost: 4500, min: 5500, price: 7000, warrantyDays: 0, stock: { MAIN: 40, CVL: 15, ALB: 12 } },
  { sku: "DEMO-USBC-1M", name: "USB-C cable 1m", brand: "Oraimo", category: "Accessories", condition: "BRAND_NEW", tracking: "NONE", cost: 1200, min: 1800, price: 2500, warrantyDays: 0, stock: { MAIN: 60, CVL: 25, ALB: 20 } },
]

/** A Luhn-valid, obviously fake 15-digit IMEI starting 35-000000-. */
function fakeImei(seq: number) {
  const body = `35000000${String(seq).padStart(6, "0")}`
  let sum = 0
  for (let i = 0; i < body.length; i++) {
    let d = Number(body[body.length - 1 - i])
    if (i % 2 === 0) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return body + String((10 - (sum % 10)) % 10)
}

const naira = (value: number) => value.toFixed(2)

async function main() {
  if (process.env.SEED_DEMO_DATA !== "true") {
    throw new Error("Set SEED_DEMO_DATA=true to load the made-up demo company. Never on a real company's database.")
  }
  if ((await prisma.sale.count()) > 0) {
    console.log("This database already has sales, so the demo company was not loaded.")
    return
  }
  const admin = await prisma.user.findFirst({ where: { role: "SUPER_ADMIN" }, orderBy: { createdAt: "asc" } })
  if (!admin) throw new Error("Run prisma/seed-users.ts with NEXT_PUBLIC_EDITION=stockvaults SEED_DEMO_USERS=true first.")

  console.log("Loading the made-up demo company...")

  const shop: Record<string, string> = {}
  for (const branch of BRANCHES) {
    const row = await prisma.branch.upsert({
      where: { code: branch.code },
      update: { name: branch.name, address: branch.address, isHq: branch.isHq, isActive: true },
      create: { ...branch, phone: "08000000000" },
    })
    shop[branch.code] = row.id
  }

  // Shop staff for the demo branches. Made-up people on reserved .test mail.
  const STAFF: Array<{ email: string; password: string; name: string; role: UserRole; shop: string }> = [
    { email: "manager@stockvaults.test", password: "manager123", name: "Halima Yusuf", role: "BRANCH_MANAGER", shop: "MAIN" },
    { email: "vault@stockvaults.test", password: "vault123", name: "Ibrahim Lawal", role: "VAULT_MANAGER", shop: "MAIN" },
    { email: "cashier@stockvaults.test", password: "cashier123", name: "Blessing Adeyemi", role: "CASHIER", shop: "MAIN" },
    { email: "cvl.manager@stockvaults.test", password: "manager123", name: "Tunde Adebayo", role: "BRANCH_MANAGER", shop: "CVL" },
    { email: "cvl.cashier@stockvaults.test", password: "cashier123", name: "Ngozi Eze", role: "CASHIER", shop: "CVL" },
    { email: "alb.manager@stockvaults.test", password: "manager123", name: "Emeka Obi", role: "BRANCH_MANAGER", shop: "ALB" },
  ]
  for (const person of STAFF) {
    await prisma.user.upsert({
      where: { email: person.email },
      update: { name: person.name, role: person.role, branchId: shop[person.shop], isActive: true },
      create: {
        email: person.email,
        name: person.name,
        role: person.role,
        branchId: shop[person.shop],
        password: await bcrypt.hash(person.password, 10),
      },
    })
  }

  const supplier = await prisma.supplier.create({
    data: { name: "Demo Imports Ltd", phone: "08000000101", city: "Guangzhou", country: "China", kind: "SUPPLIER" },
  })
  await prisma.supplier.create({
    data: { name: "Next Door Gadgets (demo)", phone: "08000000102", city: "Ikeja", country: "Nigeria", kind: "NEIGHBOR" },
  })

  let imeiSeq = 1
  const unitsByProduct = new Map<string, Array<{ id: string; imei1: string; branchId: string }>>()
  const productBySku = new Map<string, { id: string; cost: number; price: number; tracking: string }>()

  for (const code of Object.keys(shop)) {
    const lines = PRODUCTS.filter((p) => (p.stock[code as keyof DemoProduct["stock"]] ?? 0) > 0)
    if (!lines.length) continue
    const invoiceNumber = `DEMO-BILL-${code}`
    const total = lines.reduce((s, p) => s + p.cost * (p.stock[code as keyof DemoProduct["stock"]] ?? 0), 0)

    await prisma.$transaction(async (tx) => {
      const products = []
      for (const spec of lines) {
        const known = productBySku.get(spec.sku)
        if (known) {
          products.push({ spec, id: known.id })
          continue
        }
        const brand = await tx.brand.upsert({ where: { name: spec.brand }, update: {}, create: { name: spec.brand } })
        const category = await tx.category.upsert({ where: { name: spec.category }, update: {}, create: { name: spec.category } })
        const created = await tx.product.create({
          data: {
            sku: spec.sku,
            name: spec.name,
            brandId: brand.id,
            categoryId: category.id,
            condition: spec.condition,
            tracking: spec.tracking,
            storage: spec.storage ?? null,
            color: spec.color ?? null,
            costPrice: naira(spec.cost),
            minimumPrice: naira(spec.min),
            sellingPrice: naira(spec.price),
            warrantyDays: spec.warrantyDays,
          },
        })
        productBySku.set(spec.sku, { id: created.id, cost: spec.cost, price: spec.price, tracking: spec.tracking })
        products.push({ spec, id: created.id })
      }

      const purchase = await tx.purchase.create({
        data: {
          invoiceNumber,
          supplierId: supplier.id,
          branchId: shop[code],
          userId: admin.id,
          status: "RECEIVED",
          totalAmount: naira(total),
          paidAmount: naira(code === "MAIN" ? total : 0),
          receivedDate: new Date(),
          notes: "Demo supplier bill",
          items: {
            create: products.map(({ spec, id }) => {
              const qty = spec.stock[code as keyof DemoProduct["stock"]] ?? 0
              return { productId: id, quantity: qty, receivedQty: qty, costPrice: naira(spec.cost), totalAmount: naira(spec.cost * qty) }
            }),
          },
        },
      })

      for (const { spec, id } of products) {
        const qty = spec.stock[code as keyof DemoProduct["stock"]] ?? 0
        if (spec.tracking !== "NONE") {
          for (let i = 0; i < qty; i++) {
            const imei1 = spec.tracking === "IMEI" ? fakeImei(imeiSeq++) : `DEMOSN${String(imeiSeq++).padStart(6, "0")}`
            const unit = await tx.imeiRecord.create({
              data: {
                imei1,
                serialNumber: spec.tracking === "SERIAL" ? imei1 : null,
                productId: id,
                supplierId: supplier.id,
                purchaseId: purchase.id,
                branchId: shop[code],
                status: "IN_STOCK",
                cosmeticGrade: spec.condition === "UK_USED" ? "UK" : null,
              },
            })
            const list = unitsByProduct.get(id) ?? []
            list.push({ id: unit.id, imei1, branchId: shop[code] })
            unitsByProduct.set(id, list)
          }
        }
        await returnStock(tx, {
          productId: id,
          branchId: shop[code],
          quantity: qty,
          move: { kind: "RECEIVED", reference: invoiceNumber, userId: admin.id },
        })
      }
    })
  }

  // Every item has a shelf row at every branch, as the app keeps it.
  for (const { id } of productBySku.values()) {
    for (const branchId of Object.values(shop)) {
      await prisma.inventory.upsert({
        where: { productId_branchId: { productId: id, branchId } },
        update: {},
        create: { productId: id, branchId, quantity: 0 },
      })
    }
  }

  const trader = await prisma.customer.create({
    data: { name: "Emeka Phones (demo dealer)", phone: "08000000201", branchId: shop.CVL, creditLimit: naira(2000000) },
  })
  await prisma.customer.create({
    data: { name: "Aisha Bello (demo)", phone: "08000000202", branchId: shop.CVL },
  })

  // A walk-in cash sale: one Samsung and a charger at Computer Village.
  const samsung = productBySku.get("DEMO-SA15-128")!
  const charger = productBySku.get("DEMO-ORM-20W")!
  const samsungUnit = unitsByProduct.get(samsung.id)!.find((u) => u.branchId === shop.CVL)!
  await prisma.$transaction(async (tx) => {
    const invoiceNumber = "DEMO-INV-0001"
    const total = samsung.price + charger.price
    const sale = await tx.sale.create({
      data: {
        invoiceNumber,
        branchId: shop.CVL,
        userId: admin.id,
        status: "COMPLETED",
        subtotal: naira(total),
        totalAmount: naira(total),
        paidAmount: naira(total),
        paymentMethod: "CASH",
        items: {
          create: [
            { productId: samsung.id, imeiId: samsungUnit.id, quantity: 1, unitPrice: naira(samsung.price), totalPrice: naira(samsung.price), costPrice: naira(samsung.cost), listPrice: naira(samsung.price), warrantyDays: 365 },
            { productId: charger.id, quantity: 1, unitPrice: naira(charger.price), totalPrice: naira(charger.price), costPrice: naira(charger.cost), listPrice: naira(charger.price) },
          ],
        },
        payments: { create: { amount: naira(total), method: "CASH", receivedByUserId: admin.id } },
      },
    })
    await claimImei(tx, { imeiId: samsungUnit.id, branchId: shop.CVL, label: samsungUnit.imei1, data: { status: "SOLD", saleId: sale.id } })
    const move = { kind: "SALE" as const, reference: invoiceNumber, userId: admin.id }
    await drawStock(tx, { productId: samsung.id, branchId: shop.CVL, quantity: 1, label: samsungUnit.imei1, move })
    await drawStock(tx, { productId: charger.id, branchId: shop.CVL, quantity: 1, label: "Charger", move })
    await tx.financeEntry.create({
      data: { branchId: shop.CVL, account: "CASH", type: "INCOME", amount: naira(total), reference: invoiceNumber, description: `Sales revenue received (CASH): ${invoiceNumber}` },
    })
  })

  // A dealer takes two Tecnos on credit and pays part now.
  const tecno = productBySku.get("DEMO-TSP20-256")!
  const tecnoUnits = unitsByProduct.get(tecno.id)!.filter((u) => u.branchId === shop.CVL).slice(0, 2)
  await prisma.$transaction(async (tx) => {
    const invoiceNumber = "DEMO-INV-0002"
    const total = tecno.price * 2
    const paid = 150000
    const sale = await tx.sale.create({
      data: {
        invoiceNumber,
        branchId: shop.CVL,
        userId: admin.id,
        customerId: trader.id,
        saleType: "WHOLESALE",
        isWholesale: true,
        status: "COMPLETED",
        subtotal: naira(total),
        totalAmount: naira(total),
        paidAmount: naira(paid),
        paymentMethod: "CREDIT",
        items: {
          create: tecnoUnits.map((u) => ({
            productId: tecno.id, imeiId: u.id, quantity: 1, unitPrice: naira(tecno.price), totalPrice: naira(tecno.price),
            costPrice: naira(tecno.cost), listPrice: naira(tecno.price), warrantyDays: 365,
          })),
        },
        payments: { create: { amount: naira(paid), method: "CASH", receivedByUserId: admin.id } },
      },
    })
    for (const u of tecnoUnits) {
      await claimImei(tx, { imeiId: u.id, branchId: shop.CVL, label: u.imei1, data: { status: "SOLD", saleId: sale.id, customerId: trader.id } })
      await drawStock(tx, { productId: tecno.id, branchId: shop.CVL, quantity: 1, label: u.imei1, move: { kind: "SALE", reference: invoiceNumber, userId: admin.id } })
    }
    const after = await shiftCustomerBalance(tx, trader.id, total - paid)
    const balance = Number(after.currentBalance)
    await tx.ledgerEntry.create({
      data: { customerId: trader.id, type: "SALE", amount: naira(total), balance: naira(balance + paid), reference: invoiceNumber, description: "Sale in the shop" },
    })
    await tx.ledgerEntry.create({
      data: { customerId: trader.id, type: "PAYMENT", amount: naira(-paid), balance: naira(balance), reference: invoiceNumber, description: "Money paid on an invoice" },
    })
    await tx.financeEntry.create({
      data: { branchId: shop.CVL, account: "CASH", type: "INCOME", amount: naira(paid), reference: invoiceNumber, description: `Sales revenue received (CASH): ${invoiceNumber}` },
    })
  })

  await prisma.setting.upsert({
    where: { key: "demo.seeded" },
    update: { value: new Date().toISOString() },
    create: { key: "demo.seeded", value: new Date().toISOString(), description: "This database holds the made-up demo company." },
  })
  console.log(`Demo company loaded: ${BRANCHES.length} branches, ${PRODUCTS.length} items, ${imeiSeq - 1} numbered units, 2 sales.`)
}

main()
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
