/**
 * Products for the Abu Twins online shop (WooCommerce), as a CSV its product
 * importer reads. READ ONLY: it never writes to the database.
 *
 *   railway run -- npx tsx scripts/export-woocommerce-products.ts [options]
 *   (or DATABASE_URL=... npx tsx scripts/export-woocommerce-products.ts)
 *
 * Options
 *   --out <file>        where to write (default ~/Downloads/abutwins-woocommerce-products.csv)
 *   --limit <n>         only the first n rows, for a test import (e.g. --limit 10)
 *   --in-stock-only     leave out items with nothing on the shelf
 *   --from <file>       build from the Shop stock download (CSV or Excel, All shops, no filters)
 *                       instead of the database. No database address needed.
 *   --template <file>   the developer's CSV template: its header row is kept exactly,
 *                       and each column is filled by name; columns we have no data for stay empty
 *
 * Price is the shop selling price. Cost prices never leave the system.
 * Stock is what is on the shelf in every open shop: phones and laptops by the
 * IMEI / serial list, accessories by the shop count. Faulty items are left out.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { PrismaClient } from "@prisma/client"
import * as XLSX from "xlsx"
import { productSpecs } from "../src/lib/product-specs"
import { normalizeStorage } from "../src/lib/item-specs"
import { shopConditionLabel } from "../src/lib/conditions"
import { formatCondition } from "../src/lib/status"

type Item = {
  sku: string
  name: string
  description: string
  condition: string
  color: string
  storage: string
  ram: string
  price: number
  warrantyDays: number
  stock: number
  category: string
  brand: string
}

async function fromDatabase(): Promise<Item[]> {
  const prisma = new PrismaClient()
  try {
    return await readDatabase(prisma)
  } finally {
    await prisma.$disconnect()
  }
}

/**
 * Items from the Shop stock download (one row per item per shop). Stock is the
 * IMEI count for phones and laptops, the shelf count for the rest, over all shops.
 */
function fromShopStockFile(file: string): Item[] {
  const book = /\.csv$/i.test(file)
    ? XLSX.read(readFileSync(file, "utf8").replace(/^\uFEFF/, ""), { type: "string", raw: true })
    : XLSX.read(readFileSync(file), { type: "buffer" })
  const sheet = book.Sheets[book.SheetNames[0]]
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(sheet, { defval: "", raw: false })
  const col = (row: Record<string, string>, name: string) => {
    const key = Object.keys(row).find((k) => k.replace(/^\uFEFF/, "").trim().toLowerCase() === name.toLowerCase())
    return key ? String(row[key] ?? "").trim() : ""
  }
  const need = ["Product name", "Item code", "Brand", "Category", "Sell price", "On shelf"]
  const first = rows[0] ?? {}
  const missing = need.filter((name) => !Object.keys(first).some((k) => k.replace(/^\uFEFF/, "").trim().toLowerCase() === name.toLowerCase()))
  if (rows.length && missing.length) throw new Error(`${file} is not the Shop stock download: no column ${missing.join(", ")}`)

  const bySku = new Map<string, Item>()
  for (const row of rows) {
    const sku = col(row, "Item code")
    if (!sku) continue
    const imei = col(row, "IMEI count")
    const units = /^\d+$/.test(imei) ? Number(imei) : Number(col(row, "On shelf").replace(/,/g, "")) || 0
    const item = bySku.get(sku) ?? {
      sku,
      name: col(row, "Product name"),
      description: "",
      condition: col(row, "How it looks").toUpperCase().replace(/\s+/g, "_"),
      color: "",
      storage: "",
      ram: "",
      price: Number(col(row, "Sell price").replace(/[^\d.]/g, "")) || 0,
      warrantyDays: 0,
      stock: 0,
      category: col(row, "Category"),
      brand: col(row, "Brand"),
    }
    item.stock += Math.max(0, Math.floor(units))
    bySku.set(sku, item)
  }
  return [...bySku.values()]
    .filter((item) => item.condition !== "FAULTY")
    .sort((a, b) => a.category.localeCompare(b.category) || a.brand.localeCompare(b.brand) || a.name.localeCompare(b.name))
}

const DEFAULT_HEADER = [
  "Type",
  "SKU",
  "Name",
  "Published",
  "Is featured?",
  "Visibility in catalog",
  "Short description",
  "Description",
  "Tax status",
  "In stock?",
  "Stock",
  "Backorders allowed?",
  "Regular price",
  "Sale price",
  "Categories",
  "Tags",
  "Images",
  "Attribute 1 name",
  "Attribute 1 value(s)",
  "Attribute 1 visible",
  "Attribute 1 global",
  "Attribute 2 name",
  "Attribute 2 value(s)",
  "Attribute 2 visible",
  "Attribute 2 global",
  "Attribute 3 name",
  "Attribute 3 value(s)",
  "Attribute 3 visible",
  "Attribute 3 global",
  "Attribute 4 name",
  "Attribute 4 value(s)",
  "Attribute 4 visible",
  "Attribute 4 global",
]

function arg(name: string) {
  const at = process.argv.indexOf(name)
  return at >= 0 ? process.argv[at + 1] : undefined
}

function csvCell(value: unknown) {
  const text = value == null ? "" : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** Reads the first line of a CSV into column names, honouring quotes. */
function headerOf(file: string) {
  const line = readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/)[0]
  const cells: string[] = []
  let cell = ""
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i++ }
      else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ",") { cells.push(cell); cell = "" }
    else cell += ch
  }
  cells.push(cell)
  return cells
}

function tidy(word: string) {
  return word.trim().replace(/\s+/g, " ").replace(/>/g, "-")
}

/** One website category for each kind of item, whatever spelling the shop used. */
const CATEGORY_WORDS: Record<string, string> = {
  PHONES: "Phones",
  PHONE: "Phones",
  IPHONE: "Phones",
  SMARTPHONES: "Phones",
  LAPTOPS: "Laptops",
  LAPTOP: "Laptops",
  TABLET: "Tablets",
  TABLETS: "Tablets",
  IPAD: "Tablets",
  IWATCH: "Smart Watches",
  WATCH: "Smart Watches",
  WATCHES: "Smart Watches",
  SCREEN: "Screens",
  SCREENS: "Screens",
  ACCESSORIES: "Accessories",
  ACCESSORY: "Accessories",
  POWER: "Accessories",
}

/** Brand words that mean the same maker, or no maker at all. */
const BRAND_WORDS: Record<string, string> = {
  APPLE: "Apple",
  IPHONE: "Apple",
  IPAD: "Apple",
  MACBOOK: "Apple",
  IWATCH: "Apple",
  PIXEL: "Google",
  GOOGLE: "Google",
  HP: "HP",
  UNBRANDED: "",
  "N/A": "",
  NA: "",
  GENERIC: "",
  NONE: "",
  // Not makers: what the item is, typed in the brand box.
  TABLET: "",
  AMERICAN: "",
  SMART: "",
  FOLD: "",
  AI: "",
  // Same maker, two spellings.
  "GREEEN LION": "Green Lion",
  "G-POWER": "Gpower",
}

/** Condition words for customers. "UK" alone means UK Used in the shop. */
const WEBSITE_CONDITION: Record<string, string> = {
  BRAND_NEW: "Brand New",
  BRAND_NEW_LOCKED: "Brand New (Locked)",
  BRAND_NEW_NA: "Brand New (N/A)",
  UK_USED: "UK Used",
  UK_LOCKED: "UK Used (Locked)",
  OPEN_BOX: "Open Box",
  STANDARD: "Standard",
  REFURBISHED: "Refurbished",
}

/** Devices priced under this are almost certainly typed wrong in the shop. */
const DEVICE_PRICE_FLOOR = 20000
const DEVICE_CATEGORIES = new Set(["Phones", "Laptops", "Tablets", "Smart Watches"])

/** Words that read better in their usual spelling than in capitals. */
const NAME_WORDS: Record<string, string> = {
  IPHONE: "iPhone",
  IPAD: "iPad",
  IWATCH: "iWatch",
  MACBOOK: "MacBook",
  AIRPODS: "AirPods",
  IMAC: "iMac",
  HP: "HP",
  USB: "USB",
  "USB-C": "USB-C",
  OLED: "OLED",
  LCD: "LCD",
  SE: "SE",
  PM: "PM",
}

function titleWord(word: string) {
  const known = NAME_WORDS[word.toUpperCase()]
  if (known) return known
  // Model codes keep their capitals: S24, A55, 12PM, 3120.
  if (/\d/.test(word) || word.length <= 2) return word
  if (word === word.toUpperCase() && /^[A-Z][A-Z'&.-]*$/.test(word)) return word[0] + word.slice(1).toLowerCase()
  return word
}

function websiteCategory(raw: string, name: string) {
  const key = raw.trim().toUpperCase()
  const category = CATEGORY_WORDS[key] ?? tidy(key.split(/\s+/).map(titleWord).join(" "))
  // iPads and Galaxy Tabs booked under Phones belong with the tablets.
  if (category === "Phones" && /\b(ipad|tab)\b/i.test(name)) return "Tablets"
  // Chargers, cords and bags booked under Laptops are accessories for them.
  if (category === "Laptops" && /\b(charger|cord|cable|adapter|b\/m|bag|stand|pouch|sleeve)\b/i.test(name)) return "Accessories"
  return category
}

/** When the brand box is empty or not a maker, the name often says it. */
function brandFromName(name: string) {
  if (/\b(iph|ipad|imac|macbook|iwatch|airpods)/i.test(name)) return "Apple"
  if (/\b(samsung|galaxy)\b/i.test(name)) return "Samsung"
  if (/\bpixel\b/i.test(name)) return "Google"
  return ""
}

function websiteBrand(raw: string) {
  const key = raw.trim().toUpperCase()
  if (key in BRAND_WORDS) return BRAND_WORDS[key]
  if (!key) return ""
  // Short codes stay in capitals (DD OLED, CH); words become Dell, Samsung.
  return tidy(raw.trim().split(/\s+/).map((w) => (w.length <= 3 ? w.toUpperCase() : titleWord(w.toUpperCase()))).join(" "))
}

function websiteName(raw: string) {
  return raw.trim().replace(/\s+/g, " ").split(" ").map(titleWord).join(" ")
}

/** Storage named in the item code, e.g. APPLE-IPHONE-11-64GB-UK-USED -> 64GB. */
function storageFromSku(sku: string) {
  const hit = sku.toUpperCase().match(/(?:^|-)(\d+(?:GB|TB))(?:-|$)/)
  return hit ? hit[1] : ""
}

/** Price as a plain number: no symbol, no commas, no ".00". */
function plainPrice(value: unknown) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return ""
  return Number.isInteger(n) ? String(n) : n.toFixed(2)
}

async function readDatabase(prisma: PrismaClient): Promise<Item[]> {
  const [products, units, counts] = await Promise.all([
    prisma.product.findMany({
      where: { isActive: true, condition: { not: "FAULTY" } },
      select: {
        id: true,
        sku: true,
        name: true,
        description: true,
        condition: true,
        color: true,
        storage: true,
        ram: true,
        sellingPrice: true,
        warrantyDays: true,
        tracking: true,
        brand: { select: { name: true } },
        category: { select: { name: true } },
      },
      orderBy: [{ category: { name: "asc" } }, { brand: { name: "asc" } }, { name: "asc" }],
    }),
    // Phones and laptops: one row per unit on the shelf in an open shop.
    prisma.imeiRecord.groupBy({
      by: ["productId"],
      where: { status: "IN_STOCK", branch: { isActive: true } },
      _count: { _all: true },
    }),
    // Accessories and other items with no IMEI: the shop count.
    prisma.inventory.groupBy({
      by: ["productId"],
      where: { branch: { isActive: true } },
      _sum: { quantity: true },
    }),
  ])

  const unitsOf = new Map(units.map((row) => [row.productId, row._count._all]))
  const countOf = new Map(counts.map((row) => [row.productId, row._sum.quantity ?? 0]))
  return products.map((p) => ({
    sku: p.sku,
    name: p.name,
    description: p.description ?? "",
    condition: p.condition,
    color: p.color ?? "",
    storage: p.storage ?? "",
    ram: p.ram ?? "",
    price: Number(p.sellingPrice),
    warrantyDays: p.warrantyDays,
    stock: Math.max(0, Math.floor(p.tracking === "NONE" ? countOf.get(p.id) ?? 0 : unitsOf.get(p.id) ?? 0)),
    category: p.category.name,
    brand: p.brand.name,
  }))
}

async function build() {
  const out = arg("--out") ?? join(homedir(), "Downloads", "abutwins-woocommerce-products.csv")
  const limit = Number(arg("--limit") ?? 0)
  const inStockOnly = process.argv.includes("--in-stock-only")
  const template = arg("--template")
  const header = template ? headerOf(template) : DEFAULT_HEADER
  const from = arg("--from")
  const items = from ? fromShopStockFile(from) : await fromDatabase()

  const picked: Array<{ group: string; name: string; sku: string; brand: string; values: Record<string, string> }> = []
  const unpriced: Item[] = []
  const oddPrices: Item[] = []
  for (const p of items) {
    const stock = p.stock
    if (inStockOnly && stock <= 0) continue
    const price = plainPrice(p.price)
    if (!price) {
      // No selling price set: not ready to sell online. Listed for the shop to price.
      unpriced.push(p)
      continue
    }

    if (!p.storage) p.storage = storageFromSku(p.sku)
    p.name = websiteName(p.name)
    const condition = WEBSITE_CONDITION[p.condition] || shopConditionLabel(p.condition) || formatCondition(p.condition)
    // The shop's spec line, with the condition in customers' words.
    const specs = [...productSpecs({ ...p, condition: null }), condition].filter(Boolean)
    const storage = normalizeStorage(p.storage)
    const extra = specs.filter((s) => !p.name.toLowerCase().replace(/\s+/g, "").includes(s.toLowerCase().replace(/\s+/g, "")))
    const category = websiteCategory(p.category, p.name)
    const brand = websiteBrand(p.brand) || (category === "Accessories" || category === "Screens" ? "" : brandFromName(p.name))
    if (DEVICE_CATEGORIES.has(category) && Number(price) < DEVICE_PRICE_FLOOR) oddPrices.push({ ...p, price: Number(price) })
    // Storage, condition and colour go on the name when it does not say them,
    // so "iPhone 11" reads "iPhone 11 (64GB, UK Used)" on the website.
    const name = extra.length ? `${p.name.trim()} (${extra.join(", ")})` : p.name.trim()
    const short = [specs.join(" · "), p.warrantyDays > 0 ? `${p.warrantyDays}-day warranty` : ""].filter(Boolean).join(". ")

    const attributes: Array<[string, string]> = [
      ["Condition", condition],
      ["Storage", storage],
      ["RAM", (p.ram || "").trim()],
      ["Colour", (p.color || "").trim()],
    ].filter(([, v]) => v) as Array<[string, string]>

    const values: Record<string, string> = {
      "type": "simple",
      "sku": p.sku,
      "name": name,
      "published": "1",
      "is featured?": "0",
      "visibility in catalog": "visible",
      "short description": short,
      "description": (p.description || "").trim() || short,
      "tax status": "taxable",
      "in stock?": stock > 0 ? "1" : "0",
      "stock": String(stock),
      "manage stock?": "1",
      "backorders allowed?": "0",
      "regular price": price,
      "sale price": "",
      "categories": brand ? `${category} > ${brand}` : category,
      "tags": [brand, condition].filter(Boolean).join(", "),
      "images": "",
      "brand": brand,
      "brands": brand,
    }
    attributes.forEach(([label, value], index) => {
      const n = index + 1
      values[`attribute ${n} name`] = label
      values[`attribute ${n} value(s)`] = value
      values[`attribute ${n} visible`] = "1"
      values[`attribute ${n} global`] = "1"
    })

    picked.push({ group: category, name, sku: p.sku, brand, values })
  }

  // Names still alike after the specs: first the maker tells them apart
  // (a DD OLED screen from a plain one), then, if still alike, the item code,
  // so no two products on the website read the same.
  const countNames = () => {
    const seen = new Map<string, number>()
    for (const row of picked) seen.set(row.values["name"].toLowerCase(), (seen.get(row.values["name"].toLowerCase()) ?? 0) + 1)
    return seen
  }
  const brandsByName = new Map<string, Set<string>>()
  for (const row of picked) {
    const key = row.values["name"].toLowerCase()
    brandsByName.set(key, (brandsByName.get(key) ?? new Set()).add(row.brand))
  }
  for (const row of picked) {
    const differ = (brandsByName.get(row.values["name"].toLowerCase())?.size ?? 0) > 1
    if (differ && row.brand && !row.name.toLowerCase().includes(row.brand.toLowerCase())) {
      row.values["name"] = `${row.name} - ${row.brand}`
    }
  }
  const seen = countNames()
  for (const row of picked) {
    if ((seen.get(row.values["name"].toLowerCase()) ?? 0) > 1) row.values["name"] = `${row.values["name"]} [${row.sku}]`
  }

  // A test file takes items from every category in turn, so the trial import
  // covers phones, laptops and accessories rather than the first ten of one.
  const score = (row: (typeof picked)[number]) =>
    (Number(row.values["stock"]) > 0 ? 2 : 0) + (row.values["name"].includes("[") ? 0 : 1)
  let chosen = picked
  if (limit > 0) {
    const groups = new Map<string, typeof picked>()
    // In-stock items with a clean name first: they make the best trial products.
    const tidyFirst = [...picked].sort((a, b) => score(b) - score(a))
    for (const row of tidyFirst) groups.set(row.group, [...(groups.get(row.group) ?? []), row])
    const queues = [...groups.values()]
    chosen = []
    while (chosen.length < limit && queues.some((q) => q.length)) {
      for (const q of queues) {
        const next = q.shift()
        if (next && chosen.length < limit) chosen.push(next)
      }
    }
  }
  const rows = chosen.map((row) => header.map((column) => row.values[column.trim().toLowerCase()] ?? ""))

  // UTF-8 with a BOM so Excel opens ₦ and accents correctly; WooCommerce reads it fine.
  const text = "﻿" + [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n"
  writeFileSync(out, text, "utf8")

  const inStock = rows.filter((row) => header.findIndex((h) => h.trim().toLowerCase() === "stock") >= 0 && Number(row[header.findIndex((h) => h.trim().toLowerCase() === "stock")]) > 0).length
  console.log(`Wrote ${rows.length} products (${inStock} in stock) to ${out}`)
  if (unpriced.length && !(limit > 0)) {
    const listFile = out.replace(/\.csv$/i, "") + "-NO-PRICE.csv"
    const list = [
      ["Item code", "Product name", "Category", "Brand", "How it looks", "Stock"],
      ...unpriced.map((p) => [p.sku, p.name, p.category, p.brand, p.condition, String(p.stock)]),
    ]
    writeFileSync(listFile, "\uFEFF" + list.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n", "utf8")
    const onShelf = unpriced.filter((p) => p.stock > 0).length
    console.log(`${unpriced.length} items have no sell price (${onShelf} of them in stock), left out and listed in ${listFile}`)
  }
  if (oddPrices.length && !(limit > 0)) {
    const listFile = out.replace(/\.csv$/i, "") + "-CHECK-PRICE.csv"
    const list = [
      ["Item code", "Product name", "Category", "Brand", "How it looks", "Sell price", "Stock"],
      ...oddPrices.map((p) => [p.sku, p.name, p.category, p.brand, p.condition, String(p.price), String(p.stock)]),
    ]
    writeFileSync(listFile, "\uFEFF" + list.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n", "utf8")
    console.log(`${oddPrices.length} phones, laptops, tablets or watches cost under ${DEVICE_PRICE_FLOOR}: included, but listed to check in ${listFile}`)
  }
  const missing = ["SKU", "Name", "Regular price", "Stock", "Categories"].filter(
    (need) => !header.some((h) => h.trim().toLowerCase() === need.toLowerCase())
  )
  if (missing.length) console.log(`Note: the header has no column named ${missing.join(", ")}; those values were not written.`)
}

build().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
