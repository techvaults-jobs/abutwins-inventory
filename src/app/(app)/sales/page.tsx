import { ReceiptBatchButton } from "@/components/receipt-batch-button"
import { productSpecLine } from "@/lib/product-specs"
import Link from "next/link"
import { getAwaitingPickup, getReturnsFinishedIn, getSales } from "@/app/actions/sales"
import { PageHeader, SectionCard, ShopTag } from "@/components/shared"
import { formatShopWhen } from "@/lib/lagos-day"
import { Button } from "@/components/ui/button"
import { formatCurrency, money } from "@/lib/utils"
import { prisma } from "@/lib/prisma"
import { returnedValueBySale } from "@/lib/returned-value"
import { buildPaymentTrails, trailReferences } from "@/lib/payment-trail"
import { SalesList, type SaleRow } from "./sales-list"
import { CachePageData } from "@/components/cache-page-data"
import { invoiceDues } from "@/lib/account-settled"
import { isWatDayKey } from "@/lib/lagos-day"
import { saleComebacks } from "@/lib/sale-comebacks"

export default async function SalesPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string; q?: string; limit?: string }>
}) {
  const params = await searchParams
  const from = params.from && isWatDayKey(params.from) ? params.from : ""
  const to = params.to && isWatDayKey(params.to) ? params.to : ""
  const q = (params.q ?? "").trim().slice(0, 80)
  const [{ rows: raw, more, limit }, waiting, finishedReturns] = await Promise.all([
    getSales({ from, to, q, limit: Number(params.limit) || undefined }),
    getAwaitingPickup(),
    // Only for a picked stretch of days, and not while searching: the figure
    // Reports takes off total sales for those days.
    !q ? getReturnsFinishedIn({ from, to }) : Promise.resolve([]),
  ])
  const saleIds = raw.map((sale) => sale.id)
  // Refunds and credit notes already finished against each sale, so the
  // figures show the real sales value. What is still owed is read against the
  // customer's account too (see account-settled), so an invoice cleared by an
  // exchange, a credit or a payment on the account stops showing as owing the
  // moment the account changes.
  const [returned, trails, dues, comebacksBySale] = await Promise.all([
    returnedValueBySale(prisma, saleIds),
    // Every payment on each sale in order: at the till and each part payment
    // after, with its reference and who took it.
    buildPaymentTrails(prisma, raw),
    invoiceDues(raw),
    // Returns and exchanges on these sales, so the list shows them where the
    // sale is, not only on Returns.
    saleComebacks(prisma, saleIds),
  ])
  // Money paid out to a customer on a Swap Deal is not a payment on the
  // invoice; it sits in the money ledger under the invoice number. Read it so
  // a swap invoice still shows which bank the money left from.
  const swapInvoices = raw.filter((sale) => sale.notes?.startsWith("Swap ")).map((sale) => sale.invoiceNumber)
  const payouts = swapInvoices.length
    ? await prisma.financeEntry.findMany({
        where: { reference: { in: swapInvoices }, type: "EXPENSE" },
        select: { reference: true, account: true, bankAccount: { select: { bankName: true, accountNumber: true } } },
      })
    : []
  const payoutWords = new Map(
    payouts.map((row) => [
      row.reference ?? "",
      row.bankAccount
        ? `Paid out · ${row.bankAccount.bankName} · ${row.bankAccount.accountNumber}`
        : row.account === "CASH"
          ? "Paid out in cash"
          : "Paid out by bank",
    ])
  )
  // Plain numbers and strings only. Database money values are not plain
  // objects, and handing them to the browser raised a warning per figure.
  const sales: SaleRow[] = raw.map((sale) => ({
    id: sale.id,
    invoiceNumber: sale.invoiceNumber,
    saleDate: sale.saleDate.toISOString(),
    totalAmount: money(sale.totalAmount),
    paidAmount: money(sale.paidAmount),
    discount: money(sale.discount),
    paymentMethod: sale.paymentMethod,
    status: sale.status,
    isWholesale: sale.isWholesale,
    customer: sale.customer ? { name: sale.customer.name, phone: sale.customer.phone } : null,
    branch: { code: sale.branch.code, name: sale.branch.name },
    soldBy: sale.user?.name ?? null,
    returned: returned.get(sale.id) ?? 0,
    onAccount: dues.get(sale.id)?.onAccount ?? 0,
    due: dues.get(sale.id)?.due ?? 0,
    comebacks: comebacksBySale.get(sale.id) ?? [],
    paymentRefs: trailReferences(trails.get(sale.id) ?? []),
    payments: trails.get(sale.id) ?? [],
    // Every bank the money went into, so a sale split across two accounts
    // shows both on the list without opening it.
    paymentBank: (() => {
      const banks = [
        ...new Set(
          sale.payments
            .filter((p) => p.method !== "CASH" && p.bankAccount)
            .map((p) => `${p.bankAccount!.bankName} · ${p.bankAccount!.accountNumber}`)
        ),
      ]
      const out = payoutWords.get(sale.invoiceNumber)
      if (out) banks.push(out)
      return banks.length ? banks.join(" + ") : null
    })(),
    items: sale.items.map((item) => ({
      id: item.id,
      name: item.product.name,
      // Storage, condition and colour, faint under the name.
      specs: productSpecLine(item.product),
      imei: item.imei?.imei1 ?? null,
      quantity: item.quantity,
      unitPrice: money(item.unitPrice),
      totalPrice: money(item.totalPrice),
    })),
  }))
  return (
    <div className="space-y-6">
      {/* The phone's saved copy is the everyday list, not a search or a past period. */}
      {!from && !to && !q ? <CachePageData pageKey="sales" title="Sales" data={sales} /> : null}
      <PageHeader
        title="Sales"
        description="Every bill, what was paid and what is still owed."
        actions={
          <Button asChild>
            <Link href="/pos">Sell now</Link>
          </Button>
        }
      />
      {waiting.length ? (
        <SectionCard
          title={`Waiting for pickup (${waiting.length})`}
          description="Sold and off the shelf, still in the shop for the buyer. Open one and press Hand over when they come."
          flush
        >
          <ul className="divide-y divide-border">
            {waiting.map((row) => (
              <li key={row.id}>
                <Link
                  href={`/sales/${row.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-sm hover:bg-muted"
                >
                  <span className="min-w-0">
                    <span className="font-medium">{row.buyer}</span>
                    <span className="text-muted-foreground">
                      {" "}
                      · {row.phone} · {row.items}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                    <ShopTag>{row.shop}</ShopTag>
                    {row.invoiceNumber} · sold {formatShopWhen(new Date(row.saleDate))}
                    {row.owed > 0 ? (
                      <span className="font-semibold text-warning">{formatCurrency(row.owed)} owed</span>
                    ) : (
                      <span className="font-semibold text-success">Paid</span>
                    )}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
      <SalesList sales={sales} from={from} to={to} q={q} more={more} limit={limit} />
      {finishedReturns.length ? <ReturnsInDays rows={finishedReturns} listed={new Set(raw.map((sale) => sale.id))} /> : null}
      <ReceiptBatchButton />
    </div>
  )
}

/**
 * The refunds and credit notes taken back over the picked days. Reports, like
 * the Returned column above, counts each on the day its invoice was made, so
 * one taken back on a sale from an earlier day lowers that day, not these.
 * Each is named here with the invoice it came off, so nothing goes unseen.
 */
function ReturnsInDays({ rows, listed }: { rows: Awaited<ReturnType<typeof getReturnsFinishedIn>>; listed: Set<string> }) {
  const total = rows.reduce((sum, row) => sum + row.value, 0)
  const onListed = rows.filter((row) => row.saleId && listed.has(row.saleId))
  const onListedValue = onListed.reduce((sum, row) => sum + row.value, 0)
  const elsewhere = total - onListedValue
  return (
    <SectionCard
      title={`Returns taken back on these days · −${formatCurrency(total)}`}
      description={
        elsewhere > 0.5
          ? `${formatCurrency(elsewhere)} of it came back on sales made on other days. Reports and the Returned column above count a return on the day its invoice was made, so that part lowers those earlier days' sales, not these days'.`
          : "Each one is in the Returned column above, on its invoice, and in Reports for the day that invoice was made."
      }
      flush
    >
      <ul className="divide-y divide-border">
        {rows.map((row) => {
          const here = row.saleId ? listed.has(row.saleId) : false
          return (
            <li key={row.id} className="grid gap-1 px-5 py-2.5 text-sm sm:grid-cols-[1fr_auto] sm:items-center sm:gap-4">
              <div className="min-w-0">
                <p className="font-medium">
                  {row.item}
                  {row.imei ? <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">{row.imei}</span> : null}
                </p>
                <p className="text-xs text-muted-foreground">
                  <span className="font-mono">{row.returnNumber}</span> · {row.customer} · <ShopTag>{row.shop}</ShopTag> · finished{" "}
                  {formatShopWhen(new Date(row.completedAt))}
                </p>
                <p className="text-xs text-muted-foreground">
                  {row.saleId && row.invoice ? (
                    <>
                      Came off{" "}
                      <Link href={`/sales/${row.saleId}`} className="font-medium text-primary hover:underline">
                        {row.invoice}
                      </Link>
                      {row.saleDate ? `, sold ${formatShopWhen(new Date(row.saleDate))}` : ""}
                      <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">
                        {here ? "On this list" : "Earlier sale"}
                      </span>
                    </>
                  ) : (
                    "Not linked to a sale"
                  )}
                </p>
              </div>
              <div className="flex items-baseline justify-between gap-3 sm:block sm:text-right">
                <span className="text-xs text-muted-foreground sm:block">{row.outcome === "CREDIT_NOTE" ? "Credit note" : "Refund"}</span>
                <span className="font-semibold tabular-nums text-warning">−{formatCurrency(row.value)}</span>
              </div>
            </li>
          )
        })}
      </ul>
    </SectionCard>
  )
}
