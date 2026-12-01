import { redirect } from "next/navigation"
import { findBatch, getBatchOverview, type BatchRow } from "@/app/actions/batches"
import { EmptyState, PageHeader } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { edition } from "@/lib/edition"
import { formatDate, formatDateTime } from "@/lib/utils"

/** Soon enough that staff should put these at the front or plan a return. */
const SOON_DAYS = 30

const MOVE_WORDS: Record<string, string> = {
  OPENING: "Opening stock",
  RECEIVED: "Received",
  SALE: "Sold",
  SALE_REVERSED: "Sale undone",
  TRANSFER_OUT: "Sent to another shop",
  TRANSFER_IN: "Received from another shop",
  RETURN_IN: "Returned by customer",
  REPLACEMENT_OUT: "Given as replacement",
  RETURN_TO_SUPPLIER: "Sent back to supplier",
  SWAP_OUT: "Swapped out",
  SWAP_IN: "Swapped in",
  REPAIR_OUT: "Out for repair",
  REPAIR_IN: "Back from repair",
  COUNT_ADJUST: "Stock count",
  HAND_CORRECTION: "Correction",
}

function whenWords(days: number) {
  if (days < 0) return `expired ${-days} day${days === -1 ? "" : "s"} ago`
  if (days === 0) return "expires today"
  return `in ${days} day${days === 1 ? "" : "s"}`
}

function BatchTable({ rows, tone }: { rows: BatchRow[]; tone: "danger" | "warning" | "plain" }) {
  return (
    <div className="surface-card overflow-x-auto">
      <table className="w-full min-w-[36rem] text-sm">
        <thead className="border-b border-border text-left text-xs text-muted-foreground">
          <tr>
            <th className="px-4 py-2.5 font-medium">Item</th>
            <th className="px-4 py-2.5 font-medium">Shop</th>
            <th className="px-4 py-2.5 font-medium">Batch</th>
            <th className="px-4 py-2.5 font-medium">Expires</th>
            <th className="px-4 py-2.5 text-right font-medium">On shelf</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="border-b border-border/60 last:border-0">
              <td className="px-4 py-2.5">
                <p className="font-medium">{row.product.name}</p>
                <p className="text-xs text-muted-foreground">{row.product.sku}</p>
              </td>
              <td className="px-4 py-2.5">{row.branch.name}</td>
              <td className="px-4 py-2.5">
                <a href={`?batch=${encodeURIComponent(row.batchNo)}`} className="font-mono text-xs underline-offset-2 hover:underline">
                  {row.batchNo}
                </a>
              </td>
              <td className="px-4 py-2.5">
                <p>{formatDate(`${row.expiresOn}T12:00:00Z`)}</p>
                <p className={tone === "danger" ? "text-xs text-danger" : tone === "warning" ? "text-xs text-warning" : "text-xs text-muted-foreground"}>
                  {whenWords(row.days)}
                </p>
              </td>
              <td className="px-4 py-2.5 text-right font-semibold num">{row.quantity}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default async function BatchesPage({ searchParams }: { searchParams: Promise<{ batch?: string }> }) {
  // A StockVaults module: Abu Twins' shops do not carry expiry stock.
  if (edition.id !== "stockvaults") redirect("/inventory")
  const { batch = "" } = await searchParams
  const [overview, found] = await Promise.all([getBatchOverview(), batch ? findBatch(batch) : null])
  if ("error" in overview) {
    return <EmptyState title="Batches and expiry" hint={overview.error} />
  }

  const expired = overview.rows.filter((row) => row.days < 0)
  const soon = overview.rows.filter((row) => row.days >= 0 && row.days <= SOON_DAYS)
  const later = overview.rows.filter((row) => row.days > SOON_DAYS)
  const total = (rows: BatchRow[]) => rows.reduce((sum, row) => sum + row.quantity, 0)

  return (
    <div className="space-y-6">
      <PageHeader
        title="Batches and expiry"
        description="Every batch on a shelf, soonest expiry first. The till sells the soonest expiry first and never sells an expired pack."
        backHref="/inventory"
      />

      {overview.tracked === 0 ? (
        <EmptyState
          title="No item tracks batch and expiry yet"
          hint="Open an item counted by pieces on the item list, choose Change details, and tick Track batch and expiry. Its next delivery will ask for the batch and expiry on the packs."
        />
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            {[
              { label: "Expired, still on a shelf", value: total(expired), tone: "text-danger" },
              { label: `Expiring within ${SOON_DAYS} days`, value: total(soon), tone: "text-warning" },
              { label: "In date", value: total(later), tone: "" },
            ].map((tile) => (
              <div key={tile.label} className="surface-card p-4">
                <p className="text-xs text-muted-foreground">{tile.label}</p>
                <p className={`mt-1 text-2xl font-semibold num ${tile.tone}`}>{tile.value}</p>
              </div>
            ))}
          </div>

          <form className="surface-card flex flex-wrap items-end gap-3 p-4" action="">
            <label className="block min-w-[14rem] flex-1 text-xs text-muted-foreground">
              Find a batch, for a recall or a question
              <Input name="batch" defaultValue={batch} placeholder="Batch number as printed" className="mt-1 h-9 font-mono uppercase" />
            </label>
            <Button type="submit" size="sm">
              Find batch
            </Button>
          </form>

          {found && !("error" in found) ? (
            <section className="space-y-3">
              <h2 className="text-sm font-semibold">Batch {batch.trim().toUpperCase()}</h2>
              {found.batches.length === 0 ? (
                <p className="text-sm text-muted-foreground">No shop you can see has ever held this batch.</p>
              ) : (
                found.batches.map((held) => (
                  <div key={held.id} className="surface-card space-y-2 p-4">
                    <p className="text-sm">
                      <span className="font-medium">{held.product.name}</span> at {held.branch.name}: {held.quantity} on the shelf, expires{" "}
                      {formatDate(`${held.expiresOn}T12:00:00Z`)}
                    </p>
                    <ul className="divide-y divide-border/60 text-xs">
                      {held.moves.map((move) => (
                        <li key={move.id} className="flex flex-wrap justify-between gap-2 py-1.5">
                          <span>
                            {MOVE_WORDS[move.kind] ?? move.kind}
                            {move.reference ? <span className="font-mono text-muted-foreground"> · {move.reference}</span> : null}
                          </span>
                          <span className="text-muted-foreground">
                            <span className={`font-semibold num ${move.quantity < 0 ? "" : "text-success"}`}>
                              {move.quantity > 0 ? `+${move.quantity}` : move.quantity}
                            </span>{" "}
                            · {formatDateTime(move.at)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))
              )}
            </section>
          ) : null}

          {expired.length ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold text-danger">Expired: take these off the shelf</h2>
              <p className="text-xs text-muted-foreground">The till will not sell them. Send them back to the supplier or count them out.</p>
              <BatchTable rows={expired} tone="danger" />
            </section>
          ) : null}
          {soon.length ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold">Expiring within {SOON_DAYS} days</h2>
              <BatchTable rows={soon} tone="warning" />
            </section>
          ) : null}
          {later.length ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold">In date</h2>
              <BatchTable rows={later} tone="plain" />
            </section>
          ) : null}
          {overview.rows.length === 0 ? <p className="text-sm text-muted-foreground">No batch is on a shelf right now.</p> : null}

          {overview.unbatched.length ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold">Stock with no batch recorded</h2>
              <p className="text-xs text-muted-foreground">
                These came in before tracking was turned on, by a count that went up, or back from a sale or transfer made before
                their batch was recorded. Returns and transfers otherwise go back into the batch they left. The till sells these once
                the in-date batches run out. Count them and book them in again with their batch to clear this.
              </p>
              <div className="surface-card divide-y divide-border/60 text-sm">
                {overview.unbatched.map((row) => (
                  <div key={`${row.product.id}:${row.branch.id}`} className="flex justify-between gap-3 px-4 py-2.5">
                    <span>
                      {row.product.name} <span className="text-muted-foreground">at {row.branch.name}</span>
                    </span>
                    <span className={`font-semibold num ${row.quantity < 0 ? "text-danger" : ""}`}>{row.quantity}</span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </>
      )}
    </div>
  )
}
