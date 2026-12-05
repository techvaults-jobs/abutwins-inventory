/**
 * Reports puts returns, payments and debts in the right period.
 *
 *   npm run check:report-periods
 *
 * The client (December 2026): a return taken today on a sale from three days
 * ago "should not affect today's sales ... it should go back and reduce that
 * earlier day's sales"; Payments received should say which money was for the
 * period's own invoices and which was a late payment on an older one; and
 * Customers still owe should say what was owed from before the period and what
 * from it.
 *
 * Writes a few marked records into a dedicated test shop (an older invoice
 * and a newer one, returns, payments, an opening balance), reads Reports for
 * October and November as the CEO through the real server action, checks
 * every figure, then deletes everything it wrote. Run it on a local or
 * staging database, never on production.
 */
import { prisma } from "../src/lib/prisma"
import { actAs } from "./action-harness/session"
import { getReportData } from "../src/app/actions/finance"

const TAG = `CHKRP-${Date.now()}`
const at = (iso: string) => new Date(`${iso}+01:00`)
let failures = 0

function expect(label: string, actual: number | boolean | string, wanted: number | boolean | string) {
  const ok = typeof wanted === "number" ? Math.abs(Number(actual) - wanted) < 0.01 : actual === wanted
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${actual}${ok ? "" : ` (wanted ${wanted})`}`)
  if (!ok) failures += 1
}

async function main() {
  if (/railway|rlwy|amazonaws|neon\.tech|supabase/i.test(process.env.DATABASE_URL ?? "")) {
    throw new Error("This writes test records: point DATABASE_URL at a local or staging database.")
  }
  const ceo = await actAs(process.env.CHECK_AS ?? "ceo@abutwins.com")

  const shop = await prisma.branch.create({ data: { name: `${TAG} shop`, code: TAG.slice(-6), address: "Test" } })
  // Owes 5,000 from before this software (on no invoice), plus what the two
  // invoices below leave unpaid: 20,000 on A and 120,000 on B.
  const customer = await prisma.customer.create({
    data: { name: `${TAG} buyer`, phone: TAG, branchId: shop.id, currentBalance: 145000 },
  })
  const sale = (invoice: string, when: string, total: number, paid: number) =>
    prisma.sale.create({
      data: {
        invoiceNumber: `${TAG}-${invoice}`,
        branchId: shop.id,
        userId: ceo.id,
        customerId: customer.id,
        subtotal: total,
        totalAmount: total,
        paidAmount: paid,
        paymentMethod: "CASH",
        status: "COMPLETED",
        saleDate: at(when),
      },
    })
  // A: 10 October, 100,000. Paid 40,000 then, 30,000 late on 20 November.
  //    10,000 refunded on 15 November.
  // B: 10 November, 200,000. Paid 50,000 then, 10,000 on 1 December.
  //    20,000 refunded on 2 December.
  const saleA = await sale("A", "2026-10-10T12:00:00", 100000, 70000)
  const saleB = await sale("B", "2026-11-10T12:00:00", 200000, 60000)
  await prisma.payment.createMany({
    data: [
      { saleId: saleA.id, amount: 40000, method: "CASH", paidAt: at("2026-10-10T12:00:00") },
      { saleId: saleA.id, amount: 30000, method: "TRANSFER", paidAt: at("2026-11-20T12:00:00") },
      { saleId: saleB.id, amount: 50000, method: "CASH", paidAt: at("2026-11-10T12:00:00") },
      { saleId: saleB.id, amount: 10000, method: "POS", paidAt: at("2026-12-01T12:00:00") },
    ],
  })
  const back = (n: string, saleId: string, when: string, value: number) =>
    prisma.stockReturn.create({
      data: {
        returnNumber: `${TAG}-${n}`,
        customerId: customer.id,
        saleId,
        branchId: shop.id,
        userId: ceo.id,
        reason: "CUSTOMER_DISSATISFACTION",
        outcome: "REFUND",
        status: "COMPLETED",
        returnValue: value,
        refundAmount: value,
        completedAt: at(when),
      },
    })
  await back("R1", saleA.id, "2026-11-15T12:00:00", 10000)
  await back("R2", saleB.id, "2026-12-02T12:00:00", 20000)

  try {
    console.log("\nNovember 2026 (sale B's month)")
    const nov = await getReportData(shop.id, "custom", "2026-11-30", "2026-11-01")
    const revenue = nov.sales.reduce((sum, row) => sum + Number(row.totalAmount), 0)
    expect("Total sales", revenue, 200000)
    expect("Returns: only B's, though taken back in December", nov.salesReturns, 20000)
    expect("Shop's Returns figure", nov.returnsByShop.find((row) => row.branchId === shop.id)?.value ?? 0, 20000)
    const r1 = nov.returnLines.find((row) => row.returnNumber.endsWith("R1"))
    const r2 = nov.returnLines.find((row) => row.returnNumber.endsWith("R2"))
    expect("A's return, taken in November, shown but not counted", r1?.counted ?? "missing", false)
    expect("B's return counted", r2?.counted ?? "missing", true)
    expect("B's return marked taken back after the period", r2?.takenAfter ?? "missing", true)
    expect("Money for this period's invoices", nov.receipts.onPeriodSales, 50000)
    expect("Late payments on earlier invoices", nov.receipts.debtsCollected, 30000)
    expect("Payments received", nov.receipts.total, 80000)
    expect(
      "Payment lines add up",
      nov.receipts.lines.reduce((sum, row) => sum + row.amount, 0),
      80000
    )
    const late = nov.receipts.lines.find((row) => row.bucket === "earlier")
    expect("Late payment names invoice A", late?.invoice ?? "missing", saleA.invoiceNumber)
    expect("Paid after November on November's invoices", nov.paidAfter.amount, 10000)
    const novDebt = nov.debtors.find((row) => row.id === customer.id)
    expect("Owes in total", Number(novDebt?.currentBalance ?? 0), 145000)
    expect("Owed from before November (A + opening balance)", novDebt?.owedBefore ?? -1, 25000)
    expect("Owed from November (B)", novDebt?.owedCurrent ?? -1, 120000)
    expect("Owed from after November", novDebt?.owedLater ?? -1, 0)

    console.log("\nOctober 2026 (sale A's month)")
    const oct = await getReportData(shop.id, "custom", "2026-10-31", "2026-10-01")
    expect("Returns: A's, taken back in November, lowers October", oct.salesReturns, 10000)
    expect(
      "A's return marked taken back after the period",
      oct.returnLines.find((row) => row.returnNumber.endsWith("R1"))?.takenAfter ?? "missing",
      true
    )
    expect("Money for this period's invoices", oct.receipts.onPeriodSales, 40000)
    expect("Late payments", oct.receipts.debtsCollected, 0)
    expect("Paid after October on October's invoices", oct.paidAfter.amount, 30000)
    const octDebt = oct.debtors.find((row) => row.id === customer.id)
    expect("Owed from before October (opening balance)", octDebt?.owedBefore ?? -1, 5000)
    expect("Owed from October (A)", octDebt?.owedCurrent ?? -1, 20000)
    expect("Owed from after October (B)", octDebt?.owedLater ?? -1, 120000)

    console.log("\nDecember 2026 (when B's return and last payment came in)")
    const dec = await getReportData(shop.id, "custom", "2026-12-31", "2026-12-01")
    expect("No sales, so no returns, though B's return was taken back now", dec.salesReturns, 0)
    expect("B's return shown, not counted", dec.returnLines.find((row) => row.returnNumber.endsWith("R2"))?.counted ?? "missing", false)
    expect("B's payment is a late payment here", dec.receipts.debtsCollected, 10000)
  } finally {
    await prisma.stockReturn.deleteMany({ where: { returnNumber: { startsWith: TAG } } })
    await prisma.payment.deleteMany({ where: { saleId: { in: [saleA.id, saleB.id] } } })
    await prisma.sale.deleteMany({ where: { id: { in: [saleA.id, saleB.id] } } })
    await prisma.customer.delete({ where: { id: customer.id } })
    await prisma.branch.delete({ where: { id: shop.id } })
  }

  console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.")
  process.exitCode = failures ? 1 : 0
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
