// READ-ONLY account check for the customer behind one invoice. Only find* calls.
// npx tsx scripts/check-customer-account.ts <invoice number>, with DATABASE_PUBLIC_URL set
// (railway run --service Postgres -- npx tsx scripts/check-customer-account.ts INV-...).
import { PrismaClient } from "@prisma/client"
import { summariseAccount } from "@/lib/customer-statement"

// From outside Railway the database is reached through its public TCP proxy;
// DATABASE_URL names the private host, which only Railway's network can see.
const env = process.env
const url =
  env.DATABASE_PUBLIC_URL ||
  (env.RAILWAY_TCP_PROXY_DOMAIN && env.PGUSER && env.PGPASSWORD
    ? `postgresql://${encodeURIComponent(env.PGUSER)}:${encodeURIComponent(env.PGPASSWORD)}@${env.RAILWAY_TCP_PROXY_DOMAIN}:${env.RAILWAY_TCP_PROXY_PORT}/${env.PGDATABASE ?? "railway"}`
    : env.DATABASE_URL)
if (!url) throw new Error("No database address: run it with railway run --service Postgres")
const prisma = new PrismaClient({ datasources: { db: { url } } })
const n = (v: unknown) => Math.round(Number(v ?? 0) * 100) / 100
const fmt = (v: number) => (v < 0 ? "-" : "") + "₦" + Math.abs(v).toLocaleString("en-NG")
const INVOICE = process.argv[2] ?? "INV-MX8WMW7L-716X"

async function main() {
  const sale = await prisma.sale.findFirst({ where: { invoiceNumber: INVOICE }, select: { customerId: true } })
  if (!sale?.customerId) throw new Error(`No customer on ${INVOICE}`)
  const customer = await prisma.customer.findUniqueOrThrow({
    where: { id: sale.customerId },
    include: { branch: { select: { name: true } } },
  })
  console.log(`CUSTOMER ${customer.name} (${customer.branch.name}) created ${customer.createdAt.toISOString().slice(0, 10)}`)
  console.log(`Stored balance ${fmt(n(customer.currentBalance))}  (minus = we owe them)\n`)

  const lines = await prisma.ledgerEntry.findMany({ where: { customerId: customer.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
  const sales = await prisma.sale.findMany({
    where: { customerId: customer.id },
    orderBy: { saleDate: "asc" },
    select: {
      id: true,
      invoiceNumber: true,
      saleDate: true,
      subtotal: true,
      discount: true,
      discountReason: true,
      totalAmount: true,
      paidAmount: true,
      creditNoteUsed: true,
      status: true,
      paymentMethod: true,
      _count: { select: { items: true } },
    },
  })
  const returns = await prisma.stockReturn.findMany({
    where: { customerId: customer.id },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      returnNumber: true,
      saleId: true,
      saleItemId: true,
      imeiId: true,
      outcome: true,
      status: true,
      quantity: true,
      returnValue: true,
      refundAmount: true,
      createdAt: true,
      userId: true,
    },
  })
  const refs = lines.filter((l) => l.type === "REFUND" && l.reference?.startsWith("RTN-")).map((l) => l.reference!)
  const paidBack = new Set(
    (await prisma.financeEntry.findMany({ where: { reference: { in: refs }, type: "EXPENSE" }, select: { reference: true } })).map(
      (r) => r.reference
    )
  )

  console.log(
    `LEDGER: ${lines.length} lines, first ${lines[0]?.createdAt.toISOString().slice(0, 10)}, last ${lines.at(-1)?.createdAt.toISOString().slice(0, 10)}`
  )
  let prev = 0
  const breaks: string[] = []
  for (const l of lines) {
    const moves = l.type === "REFUND" && !(l.reference?.startsWith("RTN-") && !paidBack.has(l.reference)) ? 0 : n(l.amount)
    const expect = Math.round((prev + moves) * 100) / 100
    if (Math.abs(expect - n(l.balance)) > 0.005)
      breaks.push(
        `  ${l.createdAt.toISOString().slice(0, 16)} ${l.type} ${l.reference} amount ${fmt(n(l.amount))} bal ${fmt(n(l.balance))} expected ${fmt(expect)}`
      )
    prev = n(l.balance)
  }
  console.log(`Balance chain breaks: ${breaks.length}`)
  breaks.slice(0, 20).forEach((b) => console.log(b))

  const s = summariseAccount({ lines, start: 0, end: n(customer.currentBalance), paidBack, sales })
  console.log("\nSUMMARY", JSON.stringify(s, null, 1))

  console.log(`\nSALES: ${sales.length}`)
  const bySale = new Map<string, typeof returns>()
  for (const r of returns) if (r.saleId) bySale.set(r.saleId, [...(bySale.get(r.saleId) ?? []), r])
  for (const x of sales) {
    const rs = bySale.get(x.id) ?? []
    const back = rs.reduce((t, r) => t + n(r.returnValue), 0)
    const flag = back > n(x.totalAmount) + 0.005 ? "  <<< RETURNED MORE THAN SOLD" : ""
    console.log(
      `  ${x.saleDate.toISOString().slice(0, 10)} ${x.invoiceNumber} ${x.status} ${x.paymentMethod} subtotal ${fmt(n(x.subtotal))} discount ${fmt(n(x.discount))}${x.discountReason ? ` (${x.discountReason.replace(/\s+/g, " ").slice(0, 60)})` : ""} total ${fmt(n(x.totalAmount))} paid ${fmt(n(x.paidAmount))} creditUsed ${fmt(n(x.creditNoteUsed))} items ${x._count.items} returns ${rs.length} (${fmt(back)})${flag}`
    )
  }

  console.log(`\nRETURNS: ${returns.length}`)
  // A device returned twice is fine when it was sold to them again in between:
  // each return must be on a sale that has that device on it, and no sale may
  // take the same device back twice.
  const devices = await prisma.saleItem.findMany({
    where: { saleId: { in: sales.map((x) => x.id) }, imeiId: { not: null } },
    select: { saleId: true, imeiId: true },
  })
  const onSale = new Set(devices.map((d) => `${d.saleId}:${d.imeiId}`))
  const invoiceOf = new Map(sales.map((x) => [x.id, x.invoiceNumber]))
  const seen = new Map<string, string>()
  for (const r of returns) {
    const key = r.imeiId && r.saleId ? `${r.saleId}:${r.imeiId}` : null
    const dup = !key
      ? ""
      : !onSale.has(key)
        ? `  <<< DEVICE NOT ON ${invoiceOf.get(r.saleId!) ?? r.saleId}`
        : seen.has(key)
          ? `  <<< SAME DEVICE BACK TWICE ON ONE SALE (${seen.get(key)})`
          : ""
    if (key) seen.set(key, r.returnNumber)
    process.stdout.write(`  on ${invoiceOf.get(r.saleId ?? "") ?? "-"} `)
    console.log(
      `  ${r.createdAt.toISOString().slice(0, 16)} ${r.returnNumber} ${r.outcome} ${r.status} qty ${r.quantity ?? "-"} value ${fmt(n(r.returnValue))} refund ${fmt(n(r.refundAmount))} imei ${r.imeiId ? "yes" : "no"} item ${r.saleItemId ? r.saleItemId.slice(-6) : "-"}${dup}`
    )
  }
  const items = await prisma.saleItem.findMany({
    where: { sale: { invoiceNumber: INVOICE } },
    select: { quantity: true, unitPrice: true, totalPrice: true, imeiId: true, product: { select: { name: true } } },
  })
  console.log(`\nITEMS ON ${INVOICE}:`)
  for (const i of items)
    console.log(`  ${i.product.name} x${i.quantity} @ ${fmt(n(i.unitPrice))} = ${fmt(n(i.totalPrice))}${i.imeiId ? " (IMEI)" : ""}`)

  console.log("\nLAST 60 LEDGER LINES (oldest first):")
  for (const l of lines.slice(-60))
    console.log(
      `  ${l.createdAt.toISOString().slice(0, 16)} ${l.type.padEnd(11)} ${String(l.reference).padEnd(22)} ${fmt(n(l.amount)).padStart(13)} bal ${fmt(n(l.balance)).padStart(13)}  ${l.description?.slice(0, 70)}`
    )
}

main().finally(() => prisma.$disconnect())
