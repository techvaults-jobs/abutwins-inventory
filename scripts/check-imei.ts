// READ-ONLY history of one phone, to see why a screen cannot find it. Only find* calls.
// railway run --service Postgres -- npx tsx scripts/check-imei.ts <IMEI or serial>
import { PrismaClient } from "@prisma/client"

const env = process.env
const url =
  env.DATABASE_PUBLIC_URL ||
  (env.RAILWAY_TCP_PROXY_DOMAIN && env.PGUSER && env.PGPASSWORD
    ? `postgresql://${encodeURIComponent(env.PGUSER)}:${encodeURIComponent(env.PGPASSWORD)}@${env.RAILWAY_TCP_PROXY_DOMAIN}:${env.RAILWAY_TCP_PROXY_PORT}/${env.PGDATABASE ?? "railway"}`
    : env.DATABASE_URL)
if (!url) throw new Error("No database address: run it with railway run --service Postgres")
const prisma = new PrismaClient({ datasources: { db: { url } } })
const code = (process.argv[2] ?? "").replace(/[\s-]/g, "")
if (!code) throw new Error("Pass the IMEI or serial")
const day = (d: Date) => d.toISOString().slice(0, 16)

async function main() {
  const tail = code.slice(-8)
  const units = await prisma.imeiRecord.findMany({
    where: {
      OR: [
        { imei1: { contains: tail } },
        { imei2: { contains: tail } },
        { serialNumber: { contains: tail } },
        { notes: { contains: code } },
      ],
    },
    include: {
      product: { select: { name: true, tracking: true } },
      branch: { select: { name: true } },
      customer: { select: { name: true } },
      sale: { select: { invoiceNumber: true, status: true, customerId: true, branchId: true } },
    },
  })
  console.log(`UNITS matching ${code} (by last 8 digits): ${units.length}`)
  for (const u of units) {
    console.log(
      `  ${u.imei1} / ${u.imei2 ?? "-"} / sn ${u.serialNumber ?? "-"} · ${u.product.name} · ${u.branch.name} · status ${u.status} · buyer ${u.customer?.name ?? "NONE"} · sale ${u.sale ? `${u.sale.invoiceNumber} ${u.sale.status} customer ${u.sale.customerId ?? "NONE"}` : "NONE"} · updated ${day(u.updatedAt)}`
    )
    if (u.notes) console.log(`    notes: ${u.notes.slice(0, 300)}`)
  }

  for (const u of units) {
    console.log(`\n=== ${u.imei1}`)
    const items = await prisma.saleItem.findMany({
      where: { imeiId: u.id },
      include: {
        sale: {
          select: {
            invoiceNumber: true,
            status: true,
            saleDate: true,
            customerId: true,
            customer: { select: { name: true } },
            branch: { select: { name: true } },
            notes: true,
          },
        },
      },
    })
    console.log(`SALE LINES: ${items.length}`)
    for (const i of items)
      console.log(
        `  ${day(i.sale.saleDate)} ${i.sale.invoiceNumber} ${i.sale.status} ${i.sale.branch.name} buyer ${i.sale.customer?.name ?? "NONE"} @ ${i.unitPrice}${i.sale.notes ? ` notes: ${i.sale.notes.slice(0, 120)}` : ""}`
      )
    const returns = await prisma.stockReturn.findMany({
      where: { OR: [{ imeiId: u.id }, { replacementImeiId: u.id }] },
      select: { returnNumber: true, outcome: true, status: true, imeiId: true, createdAt: true, returnValue: true },
    })
    console.log(`RETURNS: ${returns.length}`)
    for (const r of returns)
      console.log(`  ${day(r.createdAt)} ${r.returnNumber} ${r.outcome} ${r.status} ${r.imeiId === u.id ? "came back" : "given as replacement"} ₦${r.returnValue}`)
    const swaps = await prisma.swap.findMany({
      where: { OR: [{ oldImeiId: u.id }, { newImeiId: u.id }] },
      select: { swapNumber: true, status: true, oldImeiId: true, createdAt: true },
    })
    console.log(`SWAPS: ${swaps.length}`)
    for (const s of swaps) console.log(`  ${day(s.createdAt)} ${s.swapNumber} ${s.status} ${s.oldImeiId === u.id ? "taken in" : "handed out"}`)
    const logs = await prisma.auditLog.findMany({
      where: { OR: [{ entityId: u.id }, { entityId: u.imei1 }, { newValue: { contains: u.imei1 } }] },
      orderBy: { createdAt: "asc" },
      take: 40,
      select: { createdAt: true, action: true, entityType: true, entityId: true, newValue: true },
    })
    console.log(`AUDIT: ${logs.length}`)
    for (const l of logs) console.log(`  ${day(l.createdAt)} ${l.action} ${l.entityType} ${l.entityId} ${l.newValue?.slice(0, 200) ?? ""}`)
  }
}

main().finally(() => prisma.$disconnect())
