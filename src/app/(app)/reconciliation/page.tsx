import Link from "next/link"
import { FileText } from "lucide-react"
import { getInventory } from "@/app/actions/imei"
import { getReconciliations } from "@/app/actions/finance"
import { getBranches } from "@/app/actions/parties"
import { getPosLookups } from "@/app/actions/sales"
import { EmptyState, PageHeader, StatusBadge } from "@/components/shared"
import { letterheadFromSettings } from "@/lib/letterhead"
import { getAppSettings } from "@/lib/settings"
import { canSeeCost } from "@/lib/rbac"
import { requireUser } from "@/lib/session"
import { formatCurrency, formatDate, money } from "@/lib/utils"
import { StockCountView } from "./stock-count-view"

export default async function ReconciliationPage() {
  // Counts are valued at cost for the CEO and at sell price for everyone else.
  const atCost = canSeeCost((await requireUser()).role)
  const [rows, inventory, branches, lookups, settings] = await Promise.all([
    getReconciliations(),
    getInventory(),
    getBranches(),
    getPosLookups(),
    getAppSettings(),
  ])

  const activeBranches = branches.filter((b) => b.isActive).map((b) => ({ id: b.id, name: b.name, code: b.code }))

  const formattedInventory = inventory.map((row) => ({
    id: row.id,
    productId: row.productId,
    branchId: row.branchId,
    quantity: row.quantity,
    product: {
      id: row.product.id,
      name: row.product.name,
      sku: row.product.sku,
      numbered: row.product.tracking !== "NONE",
      costPrice: money(atCost ? row.product.costPrice : row.product.sellingPrice),
      brand: { name: row.product.brand.name },
      category: row.product.category ? { name: row.product.category.name } : null,
    },
    branch: {
      id: row.branch.id,
      name: row.branch.name,
      code: row.branch.code,
    },
  }))

  return (
    <div className="space-y-8">
      <PageHeader
        title="Stock count"
        description="Count the shelf. A manager must say yes before numbers change."
      />

      {/* Stock count form and table */}
      <StockCountView
        branches={activeBranches}
        inventory={formattedInventory}
        defaultBranchId={lookups.branchId}
        viewShop={lookups.viewShop}
        brand={letterheadFromSettings(settings)}
        atCost={atCost}
      />

      {/* Past Stock Count Reports */}
      <div className="space-y-4 print:hidden">
        <h2 className="text-sm font-semibold tracking-tight">Past stock counts</h2>
        <div className="grid gap-4 md:grid-cols-2">
          {rows.map((row) => {
            // Saved counts carry their values at cost; everyone but the CEO sees pieces.
            const expectedUnits = row.items.reduce((sum, item) => sum + item.expectedQty, 0)
            const excessUnits = row.items.reduce((sum, item) => sum + Math.max(0, item.variance), 0)
            const shortageUnits = row.items.reduce((sum, item) => sum + Math.max(0, -item.variance), 0)
            // The same unit cost the report and the books use: the one the count saved.
            const unitOf = (item: (typeof row.items)[number]) =>
              item.variance !== 0 ? money(item.varianceValue) / item.variance : money(item.product.costPrice)
            const excessValue = row.items.reduce((sum, item) => sum + (item.variance > 0 ? money(item.varianceValue) : 0), 0)
            const shortageValue = row.items.reduce((sum, item) => sum + (item.variance < 0 ? -money(item.varianceValue) : 0), 0)
            const systemValue = row.items.reduce((sum, item) => sum + item.expectedQty * unitOf(item), 0)
            const show = (value: number, pieces: number, sign = "") =>
              atCost ? `${sign}${formatCurrency(value)}` : `${sign}${pieces.toLocaleString("en-NG")} pcs`
            const net = atCost ? excessValue - shortageValue : excessUnits - shortageUnits
            const offLines = row.items.filter((item) => item.variance !== 0)

            return (
              <div key={row.id} className="surface-card space-y-3 p-5">
                <div className="flex items-start justify-between gap-3 border-b border-border pb-3">
                  <div className="min-w-0">
                    <p className="font-medium">{row.branch.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {formatDate(row.createdAt)} · Counted by {row.user.name} · <span className="font-mono">{row.id.slice(-6).toUpperCase()}</span>
                    </p>
                  </div>
                  <StatusBadge value={row.status} />
                </div>

                <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                  <div className="min-w-0">
                    <p className="eyebrow">System stock</p>
                    <p className="num truncate font-medium">{show(systemValue, expectedUnits)}</p>
                  </div>
                  <div className="min-w-0">
                    <p className="eyebrow">Excess</p>
                    <p className="num truncate font-medium text-success">{show(excessValue, excessUnits, "+")}</p>
                  </div>
                  <div className="min-w-0">
                    <p className="eyebrow">Shortage</p>
                    <p className="num truncate font-medium text-danger">{show(shortageValue, shortageUnits, "−")}</p>
                  </div>
                  <div className="min-w-0">
                    <p className="eyebrow">{net < 0 ? "Net shortage" : "Net excess"}</p>
                    <p className={`num truncate font-semibold ${net > 0 ? "text-success" : net < 0 ? "text-danger" : ""}`}>
                      {atCost ? (net > 0 ? `+${formatCurrency(net)}` : net < 0 ? `−${formatCurrency(-net)}` : formatCurrency(0)) : `${net > 0 ? "+" : ""}${net} pcs`}
                    </p>
                  </div>
                </div>

                {row.notes ? (
                  <p className="rounded-md bg-muted/60 p-2 text-xs text-muted-foreground">{row.notes}</p>
                ) : null}

                <div className="space-y-1 text-xs">
                  {offLines.map((item) => (
                    <div key={item.id} className="flex justify-between gap-3 border-b border-border/50 py-1">
                      <span className="min-w-0 whitespace-normal break-words">{item.product.name}</span>
                      <span className="num shrink-0 font-medium">
                        {item.expectedQty} → {item.countedQty} ({item.variance > 0 ? `+${item.variance}` : item.variance})
                      </span>
                    </div>
                  ))}
                  {offLines.length === 0 ? (
                    <p className="font-medium text-success">Count matches the system.</p>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                  <p className="text-xs text-muted-foreground">
                    {row.status === "APPROVED" ? "Approved: ready to print and download." : row.status === "REJECTED" ? "Rejected: the shelf did not change." : "Waiting for a manager to approve."}
                  </p>
                  <Link
                    href={`/reconciliation/${row.id}`}
                    className="inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-primary transition-colors hover:border-primary/40 hover:bg-primary/5"
                  >
                    <FileText className="h-3.5 w-3.5" aria-hidden /> Open report
                  </Link>
                </div>
              </div>
            )
          })}

          {rows.length === 0 ? (
            <div className="md:col-span-2">
              <EmptyState
                title="No stock counts yet"
                hint="Count a shop above. Past counts show here."
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

