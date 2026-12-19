"use client"

import { useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { Loader2, Search, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { findInStockImei, searchTillStock } from "@/app/actions/sales"
import { giveToDealer, type GiveLine } from "@/app/actions/dealers"
import { ScanField } from "@/components/scan-field"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { DecisionModal } from "@/components/ui/decision-modal"
import { openingPrice } from "@/lib/pricing"
import { formatCurrency } from "@/lib/utils"
import { useShopPick } from "@/hooks/use-shop-pick"

type Dealer = { id: string; name: string; phone: string; owed: number; creditLimit: number }
type Prices = { sellingPrice: number; minimumPrice: number; costPrice: number; resellerMarkup?: number; resellerQuote?: number }

type Line = {
  key: string
  productId: string
  imeiId: string | null
  label: string
  detail: string
  quantity: number
  /** Pieces on the shelf, for an item with no number. */
  onShelf: number | null
  price: string
}

/** The dealer price the till would offer: the reseller quote, else the standard price. */
function dealerPrice(prices: Prices) {
  if ((prices.resellerQuote ?? 0) > 0) return prices.resellerQuote as number
  return openingPrice(
    {
      costPrice: prices.costPrice,
      minimumPrice: prices.minimumPrice,
      sellingPrice: prices.sellingPrice,
      resellerMarkup: prices.resellerMarkup ?? 0,
    },
    { reseller: true }
  )
}

function inDays(days: number) {
  const date = new Date(Date.now() + days * 86_400_000)
  return date.toISOString().slice(0, 10)
}

const fieldLabel = "text-xs font-semibold uppercase tracking-wide text-muted-foreground"

export function GiveForm({
  branches,
  defaultBranchId,
  dealers,
}: {
  branches: Array<{ id: string; name: string; code: string }>
  defaultBranchId: string
  dealers: Dealer[]
}) {
  const router = useRouter()
  // Follows the shop picked in the header.
  const { shopId: branchId, setShopId: setBranchId } = useShopPick(defaultBranchId, null)
  const [dealerQuery, setDealerQuery] = useState("")
  const [dealerId, setDealerId] = useState("")
  const [newDealer, setNewDealer] = useState(false)
  const [newName, setNewName] = useState("")
  const [newPhone, setNewPhone] = useState("")
  const [dueDate, setDueDate] = useState(inDays(7))
  const [notes, setNotes] = useState("")
  const [lines, setLines] = useState<Line[]>([])
  const [query, setQuery] = useState("")
  const [searching, setSearching] = useState(false)
  const [results, setResults] = useState<Array<{ key: string; label: string; detail: string; add: () => void }>>([])
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)

  const dealer = dealers.find((row) => row.id === dealerId) ?? null
  const dealerMatches = useMemo(() => {
    const q = dealerQuery.trim().toLowerCase()
    if (!q) return dealers.slice(0, 8)
    return dealers.filter((row) => row.name.toLowerCase().includes(q) || row.phone.includes(q)).slice(0, 8)
  }, [dealerQuery, dealers])

  const units = lines.reduce((sum, line) => sum + line.quantity, 0)
  const total = lines.reduce((sum, line) => sum + line.quantity * (Number(line.price) || 0), 0)
  const missingPrice = lines.some((line) => !(Number(line.price) > 0))
  const hasDealer = newDealer ? newName.trim().length > 1 && newPhone.trim().length >= 7 : Boolean(dealer)
  const ready = hasDealer && lines.length > 0 && !missingPrice

  function addUnit(unit: { id: string; imei1: string; productId: string; product: { name: string } & Prices }) {
    if (lines.some((line) => line.imeiId === unit.id)) {
      toast.error(`${unit.imei1} is already on the list.`)
      return
    }
    setLines((current) => [
      ...current,
      {
        key: unit.id,
        productId: unit.productId,
        imeiId: unit.id,
        label: unit.product.name,
        detail: unit.imei1,
        quantity: 1,
        onShelf: null,
        price: String(dealerPrice(unit.product)),
      },
    ])
    setResults([])
    setQuery("")
  }

  function addPieces(item: { id: string; name: string; sku: string; stock: Array<{ branchId: string; quantity: number }> } & Prices) {
    const onShelf = item.stock.find((row) => row.branchId === branchId)?.quantity ?? 0
    if (onShelf < 1) {
      toast.error(`No ${item.name} on the shelf at this shop.`)
      return
    }
    if (lines.some((line) => line.productId === item.id && !line.imeiId)) {
      toast.error(`${item.name} is already on the list. Change how many there.`)
      return
    }
    setLines((current) => [
      ...current,
      {
        key: item.id,
        productId: item.id,
        imeiId: null,
        label: item.name,
        detail: item.sku,
        quantity: 1,
        onShelf,
        price: String(dealerPrice(item)),
      },
    ])
    setResults([])
    setQuery("")
  }

  async function scan(code: string) {
    const found = await findInStockImei(code, branchId)
    if ("error" in found && found.error) {
      toast.error(found.error)
      return
    }
    if ("imei" in found && found.imei) addUnit(found.imei)
  }

  async function search() {
    const q = query.trim()
    if (q.length < 2) return
    setSearching(true)
    const found = await searchTillStock(q, branchId)
    setSearching(false)
    if ("error" in found && found.error) {
      toast.error(found.error)
      return
    }
    const imeis = "imeis" in found ? found.imeis ?? [] : []
    const accessories = "accessories" in found ? found.accessories ?? [] : []
    const rows = [
      ...imeis.map((unit) => ({
        key: unit.id,
        label: unit.product.name,
        detail: unit.imei1,
        add: () => addUnit(unit),
      })),
      ...accessories
        .filter((item) => !item.serialized)
        .map((item) => ({
          key: item.id,
          label: item.name,
          detail: `${item.stock.find((row) => row.branchId === branchId)?.quantity ?? 0} on the shelf`,
          add: () => addPieces(item),
        })),
    ]
    if (!rows.length) toast.error(`Nothing In shop here matches "${q}".`)
    setResults(rows.slice(0, 12))
  }

  function update(key: string, change: Partial<Line>) {
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)))
  }

  async function submit() {
    setBusy(true)
    const payload: GiveLine[] = lines.map((line) => ({
      productId: line.productId,
      imeiId: line.imeiId,
      quantity: line.quantity,
      agreedPrice: Number(line.price),
    }))
    const outcome = await giveToDealer({
      branchId,
      customerId: newDealer ? undefined : dealerId,
      newDealerName: newDealer ? newName : undefined,
      newDealerPhone: newDealer ? newPhone : undefined,
      dueDate,
      notes,
      lines: payload,
    })
    setBusy(false)
    setConfirming(false)
    if ("error" in outcome) {
      toast.error(outcome.error)
      return
    }
    toast.success(`${outcome.number}: ${units} ${units === 1 ? "unit is" : "units are"} now with the dealer.`)
    router.push("/dealers")
    router.refresh()
  }

  const dealerName = newDealer ? newName.trim() || "the dealer" : dealer?.name ?? "the dealer"

  return (
    // No <form>: a scanner presses Enter after every number, and that must add
    // the unit, never send the hand-over. Only the confirm button sends.
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2">
        {branches.length > 1 ? (
          <label className="block space-y-2 text-sm">
            <span className={fieldLabel}>From which shop</span>
            <Select
              value={branchId}
              onChange={(event) => {
                setBranchId(event.target.value)
                setLines([])
              }}
            >
              {branches.map((row) => (
                <option key={row.id} value={row.id}>{row.name}</option>
              ))}
            </Select>
          </label>
        ) : null}
        <label className="block space-y-2 text-sm">
          <span className={fieldLabel}>Pay or bring back by</span>
          <Input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} />
        </label>
      </div>

      <fieldset className="space-y-3 rounded-xl border border-border p-4">
        <legend className="px-1 text-sm font-semibold">Who is taking the goods</legend>
        {newDealer ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-2 text-sm">
              <span className={fieldLabel}>Dealer or shop name</span>
              <Input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="For example: Emeka Phones, shop 12" />
            </label>
            <label className="block space-y-2 text-sm">
              <span className={fieldLabel}>Their phone</span>
              <Input value={newPhone} onChange={(event) => setNewPhone(event.target.value)} inputMode="tel" placeholder="080..." />
            </label>
          </div>
        ) : dealer ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted px-3 py-2.5">
            <div className="min-w-0 text-sm">
              <p className="font-semibold">{dealer.name}</p>
              <p className="text-xs text-muted-foreground">
                {dealer.phone} · owes {formatCurrency(dealer.owed)}
                {dealer.creditLimit > 0 ? ` · limit ${formatCurrency(dealer.creditLimit)}` : " · no credit limit set"}
              </p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => setDealerId("")}>Change</Button>
          </div>
        ) : (
          <div className="space-y-2">
            <label className="block space-y-2 text-sm">
              <span className={fieldLabel}>Find the dealer by name or phone</span>
              <Input value={dealerQuery} onChange={(event) => setDealerQuery(event.target.value)} placeholder="Type a name or phone" />
            </label>
            {dealerMatches.length ? (
              <ul className="divide-y divide-border rounded-lg border border-border" role="listbox" aria-label="Dealers">
                {dealerMatches.map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={false}
                      className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                      onClick={() => setDealerId(row.id)}
                    >
                      <span className="min-w-0 truncate font-medium">{row.name}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">{row.phone}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">No dealer matches. Add them as new below.</p>
            )}
          </div>
        )}
        <button
          type="button"
          className="text-sm font-medium text-primary hover:underline"
          onClick={() => {
            setNewDealer((on) => !on)
            setDealerId("")
          }}
        >
          {newDealer ? "Pick a dealer already on the list" : "A new dealer, not on the list yet"}
        </button>
      </fieldset>

      <fieldset className="space-y-3 rounded-xl border border-border p-4">
        <legend className="px-1 text-sm font-semibold">What they are taking</legend>
        <ScanField kind="ANY" onScan={scan} placeholder="Scan or type the IMEI or serial" hint="Each phone the dealer takes, one at a time." />
        <div className="flex gap-2">
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") search()
            }}
            placeholder="Or find chargers, cords and pieces by name"
            aria-label="Find items by name"
          />
          <Button type="button" variant="outline" onClick={search} disabled={searching || query.trim().length < 2}>
            {searching ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Search className="h-4 w-4" aria-hidden />}
            <span className="sr-only sm:not-sr-only sm:ml-1.5">Find</span>
          </Button>
        </div>
        {results.length ? (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {results.map((row) => (
              <li key={row.key}>
                <button type="button" onClick={row.add} className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-muted">
                  <span className="min-w-0 truncate font-medium">{row.label}</span>
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">{row.detail}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {lines.length ? (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="min-w-full text-sm">
              <thead className="bg-muted text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-semibold">Item</th>
                  <th className="w-24 px-3 py-2 text-center font-semibold">How many</th>
                  <th className="w-40 px-3 py-2 font-semibold">Dealer pays each</th>
                  <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">Line</th>
                  <th className="w-10 px-2 py-2"><span className="sr-only">Remove</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {lines.map((line) => (
                  <tr key={line.key}>
                    <td className="px-3 py-2">
                      <p className="font-medium">{line.label}</p>
                      <p className="font-mono text-xs text-muted-foreground">{line.detail}</p>
                    </td>
                    <td className="px-3 py-2 text-center">
                      {line.imeiId ? (
                        "1"
                      ) : (
                        <Input
                          type="number"
                          min={1}
                          max={line.onShelf ?? undefined}
                          value={line.quantity}
                          aria-label={`How many ${line.label}`}
                          onChange={(event) =>
                            update(line.key, {
                              quantity: Math.max(1, Math.min(line.onShelf ?? 1, Math.floor(Number(event.target.value) || 1))),
                            })
                          }
                          className="h-9 text-center"
                        />
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <Input
                        type="number"
                        min={0}
                        inputMode="decimal"
                        value={line.price}
                        aria-label={`Dealer price for ${line.label}`}
                        onChange={(event) => update(line.key, { price: event.target.value })}
                        className="h-9"
                      />
                    </td>
                    <td className="hidden px-3 py-2 text-right tabular-nums sm:table-cell">
                      {formatCurrency(line.quantity * (Number(line.price) || 0))}
                    </td>
                    <td className="px-2 py-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove ${line.label}`}
                        onClick={() => setLines((current) => current.filter((row) => row.key !== line.key))}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Nothing on the list yet.</p>
        )}
      </fieldset>

      <label className="block space-y-2 text-sm">
        <span className={fieldLabel}>Note (optional)</span>
        <Textarea value={notes} onChange={(event) => setNotes(event.target.value)} rows={2} placeholder="For example: for his customer at shop 12, Otigba" />
      </label>

      <div className="flex flex-col gap-3 rounded-xl bg-muted px-4 py-3 sm:flex-row sm:items-center sm:justify-between" aria-live="polite">
        <div className="text-sm">
          <p className="font-semibold">
            {units} {units === 1 ? "unit" : "units"} · {formatCurrency(total)} at the dealer price
          </p>
          <p className="text-xs text-muted-foreground">Leaves your shelf now. Nothing is owed until you bill the dealer.</p>
        </div>
        <Button type="button" disabled={!ready || busy} onClick={() => setConfirming(true)}>
          Give to {dealerName}
        </Button>
      </div>

      <DecisionModal
        open={confirming}
        onOpenChange={setConfirming}
        tone="warning"
        title={`Give ${units} ${units === 1 ? "unit" : "units"} to ${dealerName}?`}
        description="The goods are still ours, so this is not a sale."
        impactItems={[
          "They leave this shop's shelf now and cannot be sold here.",
          "Nothing is owed yet. When the dealer reports back, mark what came back, and bill what they kept.",
          `If they keep everything, the bill will be ${formatCurrency(total)}.`,
        ]}
        confirmLabel="Yes, give them"
        busy={busy}
        onConfirm={submit}
        onCancel={() => setConfirming(false)}
      />
    </div>
  )
}
