"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Handshake } from "lucide-react"
import { toast } from "sonner"
import { billDealer, takeBackFromDealer } from "@/app/actions/dealers"
import { ActionForm } from "@/components/action-form"
import { EmptyState, ShopTag, TonePill, Toolbar } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { DecisionModal } from "@/components/ui/decision-modal"
import { cn, formatCurrency } from "@/lib/utils"
import { formatShopWhen } from "@/lib/lagos-day"

type Row = {
  id: string
  number: string
  status: "OPEN" | "SETTLED"
  shop: { code: string; name: string }
  dealer: { id: string; name: string; phone: string }
  givenBy: string
  createdAt: Date
  dueDate: Date | null
  overdue: boolean
  notes: string | null
  out: { units: number; atAgreed: number; atCost: number | null }
  money: { billed: number; collected: number; owed: number }
  bills: Array<{ id: string; invoiceNumber: string; total: number; paid: number; date: Date; cancelled: boolean }>
  lines: Array<{
    id: string
    item: string
    sku: string
    unit: { id: string; imei1: string } | null
    quantity: number
    returned: number
    billed: number
    stillOut: number
    agreedPrice: number
  }>
}

type View = "OPEN" | "SETTLED" | "ALL"

export function DealersList({ rows, canAct }: { rows: Row[]; canAct: boolean }) {
  const [view, setView] = useState<View>("OPEN")
  const [query, setQuery] = useState("")
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter((row) => {
      if (view !== "ALL" && row.status !== view) return false
      if (!q) return true
      return (
        row.number.toLowerCase().includes(q) ||
        row.dealer.name.toLowerCase().includes(q) ||
        row.dealer.phone.includes(q) ||
        row.lines.some((line) => line.item.toLowerCase().includes(q) || line.unit?.imei1.includes(q))
      )
    })
  }, [rows, view, query])

  const counts = { OPEN: rows.filter((r) => r.status === "OPEN").length, SETTLED: rows.filter((r) => r.status === "SETTLED").length, ALL: rows.length }

  return (
    <div className="space-y-3">
      <Toolbar>
        <div role="tablist" aria-label="Which hand-overs" className="flex flex-wrap gap-1">
          {(["OPEN", "SETTLED", "ALL"] as const).map((key) => (
            <Button
              key={key}
              role="tab"
              aria-selected={view === key}
              type="button"
              size="sm"
              variant={view === key ? "default" : "ghost"}
              onClick={() => setView(key)}
            >
              {key === "OPEN" ? "Still with dealers" : key === "SETTLED" ? "Settled" : "All"} ({counts[key]})
            </Button>
          ))}
        </div>
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Dealer, phone, IMEI or item"
          aria-label="Search hand-overs"
          className="h-9 min-w-0 flex-1 sm:max-w-xs"
        />
      </Toolbar>

      {shown.length === 0 ? (
        <EmptyState
          icon={Handshake}
          title={rows.length ? "Nothing matches" : "No goods with other dealers"}
          hint={
            rows.length
              ? "Try another name, or pick All."
              : "When a neighbour collects goods to sell on, record it here so you always know where they are and what is owed."
          }
        />
      ) : (
        shown.map((row) => <HandOver key={row.id} row={row} canAct={canAct} />)
      )}
    </div>
  )
}

function HandOver({ row, canAct }: { row: Row; canAct: boolean }) {
  const router = useRouter()
  const [bill, setBill] = useState<Record<string, number>>({})
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const picked = row.lines.filter((line) => (bill[line.id] ?? 0) > 0)
  const billTotal = picked.reduce((sum, line) => sum + line.agreedPrice * (bill[line.id] ?? 0), 0)
  const billUnits = picked.reduce((sum, line) => sum + (bill[line.id] ?? 0), 0)

  async function sendBill() {
    setBusy(true)
    const data = new FormData()
    data.set("consignmentId", row.id)
    data.set("lines", JSON.stringify(picked.map((line) => ({ lineId: line.id, quantity: bill[line.id] }))))
    const outcome = await billDealer(data)
    setBusy(false)
    setConfirming(false)
    if ("error" in outcome) {
      toast.error(outcome.error)
      return
    }
    toast.success(`${outcome.invoiceNumber} written to ${row.dealer.name}. Collect on it from the invoice.`)
    setBill({})
    router.refresh()
  }

  return (
    <section className="surface-card overflow-hidden" aria-labelledby={`h-${row.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-3.5">
        <div className="min-w-0">
          <h2 id={`h-${row.id}`} className="flex flex-wrap items-center gap-2 text-sm font-semibold">
            {row.dealer.name}
            <ShopTag>{row.shop.code}</ShopTag>
            {row.status === "SETTLED" ? (
              <TonePill tone="success">Settled</TonePill>
            ) : row.overdue ? (
              <TonePill tone="danger">Past the promised day</TonePill>
            ) : (
              <TonePill tone="warning">With the dealer</TonePill>
            )}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {row.number} · {row.dealer.phone} · given {formatShopWhen(row.createdAt)}
            {row.givenBy ? ` by ${row.givenBy}` : ""}
            {row.dueDate ? ` · pay or bring back by ${formatShopWhen(row.dueDate).split(",")[0]}` : ""}
          </p>
          {row.notes ? <p className="mt-1 text-xs text-muted-foreground">{row.notes}</p> : null}
        </div>
      </div>

      <div className="grid gap-px bg-border sm:grid-cols-2">
        <div className="bg-card px-5 py-3">
          <p className="eyebrow">Where the goods are</p>
          <p className="mt-1 text-sm">
            <span className="font-semibold">{row.out.units}</span> still with the dealer
            {row.out.units ? ` (${formatCurrency(row.out.atAgreed)})` : ""}
          </p>
          <p className="text-xs text-muted-foreground">
            {row.lines.reduce((s, l) => s + l.returned, 0)} came back · {row.lines.reduce((s, l) => s + l.billed, 0)} kept and billed
          </p>
        </div>
        <div className="bg-card px-5 py-3">
          <p className="eyebrow">Money</p>
          {row.money.billed > 0 ? (
            <>
              <p className="mt-1 text-sm">
                Billed <span className="font-semibold">{formatCurrency(row.money.billed)}</span> · collected {formatCurrency(row.money.collected)}
              </p>
              <p className={cn("text-xs", row.money.owed > 0 ? "text-warning" : "text-success")}>
                {row.money.owed > 0 ? `${formatCurrency(row.money.owed)} still owed` : "Paid in full"}
                {" · "}
                {row.bills.filter((b) => !b.cancelled).map((b, i) => (
                  <span key={b.id}>
                    {i ? ", " : ""}
                    <Link href={`/sales/${b.id}`} className="font-medium text-primary hover:underline">{b.invoiceNumber}</Link>
                  </span>
                ))}
              </p>
            </>
          ) : (
            <>
              <p className="mt-1 text-sm">Nothing billed yet</p>
              <p className="text-xs text-muted-foreground">Nobody owes anything until goods are billed</p>
            </>
          )}
          {row.bills.some((b) => b.cancelled) ? (
            <p className="mt-1 text-xs text-muted-foreground">
              Cancelled, owed by nobody:{" "}
              {row.bills.filter((b) => b.cancelled).map((b, i) => (
                <span key={b.id}>
                  {i ? ", " : ""}
                  <Link href={`/sales/${b.id}`} className="line-through hover:underline">{b.invoiceNumber}</Link>
                </span>
              ))}
            </p>
          ) : null}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead className="bg-muted text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-5 py-2 font-semibold">Item</th>
              <th className="px-3 py-2 text-center font-semibold">Given</th>
              <th className="px-3 py-2 text-center font-semibold">Still out</th>
              <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">Dealer price</th>
              {canAct && row.status === "OPEN" ? <th className="px-3 py-2 text-right font-semibold">What happened</th> : null}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {row.lines.map((line) => (
              <tr key={line.id}>
                <td className="px-5 py-2">
                  <p className="font-medium">{line.item}</p>
                  {line.unit ? (
                    <Link href={`/imei/${line.unit.id}`} className="font-mono text-xs text-primary hover:underline">{line.unit.imei1}</Link>
                  ) : (
                    <p className="font-mono text-xs text-muted-foreground">{line.sku}</p>
                  )}
                </td>
                <td className="px-3 py-2 text-center tabular-nums">{line.quantity}</td>
                <td className="px-3 py-2 text-center tabular-nums">
                  {line.stillOut ? line.stillOut : <span className="text-muted-foreground">{line.billed ? "Billed" : "Back"}</span>}
                </td>
                <td className="hidden px-3 py-2 text-right tabular-nums sm:table-cell">{formatCurrency(line.agreedPrice)}</td>
                {canAct && row.status === "OPEN" ? (
                  <td className="px-3 py-2">
                    {line.stillOut > 0 ? (
                      <LineActions
                        line={line}
                        billQty={bill[line.id] ?? 0}
                        onBillQty={(qty) => setBill((current) => ({ ...current, [line.id]: qty }))}
                      />
                    ) : null}
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {canAct && row.status === "OPEN" ? (
        <div className="flex flex-col gap-2 border-t border-border px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-muted-foreground">
            {billUnits
              ? `${billUnits} ticked to bill: ${formatCurrency(billTotal)}`
              : "Tick Kept on what the dealer kept, then bill them in one invoice."}
          </p>
          <Button type="button" size="sm" disabled={!billUnits || busy} onClick={() => setConfirming(true)}>
            Bill {row.dealer.name}
          </Button>
        </div>
      ) : null}

      <DecisionModal
        open={confirming}
        onOpenChange={setConfirming}
        tone="primary"
        title={`Bill ${row.dealer.name} ${formatCurrency(billTotal)}?`}
        description={`${billUnits} ${billUnits === 1 ? "unit" : "units"} the dealer kept become a credit invoice to them.`}
        impactItems={[
          "It goes on their statement as money they owe.",
          "Collect it from the invoice when they pay, in cash or by bank.",
          "The goods already left your shelf, so stock does not move again.",
        ]}
        confirmLabel="Yes, bill them"
        busy={busy}
        onConfirm={sendBill}
        onCancel={() => setConfirming(false)}
      />
    </section>
  )
}

function LineActions({
  line,
  billQty,
  onBillQty,
}: {
  line: Row["lines"][number]
  billQty: number
  onBillQty: (qty: number) => void
}) {
  const [backQty, setBackQty] = useState(line.stillOut)
  const label = line.unit?.imei1 ?? line.item
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <label className="flex items-center gap-1.5 text-xs font-medium">
        <input
          type="checkbox"
          className="h-4 w-4 accent-[hsl(var(--primary))]"
          checked={billQty > 0}
          onChange={(event) => onBillQty(event.target.checked ? line.stillOut : 0)}
        />
        Kept
        {!line.unit && billQty > 0 ? (
          <Input
            type="number"
            min={1}
            max={line.stillOut}
            value={billQty}
            aria-label={`How many ${line.item} the dealer kept`}
            onChange={(event) => onBillQty(Math.max(1, Math.min(line.stillOut, Math.floor(Number(event.target.value) || 1))))}
            className="h-8 w-16 text-center"
          />
        ) : null}
      </label>
      <ActionForm
        action={takeBackFromDealer}
        submit="Came back"
        pendingLabel="Saving"
        size="sm"
        variant="outline"
        buttonClassName=""
        className="flex items-center gap-1.5"
        successMessage={`${label} is back on the shelf`}
        confirmModal={{
          title: line.unit ? `${label} came back?` : `${backQty} ${line.item} came back?`,
          description: "It goes back on this shop's shelf and can be sold again.",
          confirmLabel: "Yes, it came back",
          tone: "info",
        }}
      >
        <input type="hidden" name="lineId" value={line.id} />
        {line.unit ? (
          <input type="hidden" name="quantity" value={1} />
        ) : (
          <Input
            name="quantity"
            type="number"
            min={1}
            max={line.stillOut}
            value={backQty}
            aria-label={`How many ${line.item} came back`}
            onChange={(event) => setBackQty(Math.max(1, Math.min(line.stillOut, Math.floor(Number(event.target.value) || 1))))}
            className="h-8 w-16 text-center"
          />
        )}
      </ActionForm>
    </div>
  )
}
