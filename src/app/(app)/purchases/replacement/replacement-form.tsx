"use client"

import { useMemo, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { receiveReplacement, type WaitingReturn } from "@/app/actions/replacements"
import { FormField, FormSection } from "@/components/form-field"
import { Button } from "@/components/ui/button"
import { DecisionModal } from "@/components/ui/decision-modal"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { SearchSelect } from "@/components/search-select"
import { Textarea } from "@/components/ui/textarea"
import { readUnitCodes, replacementBillPlan } from "@/lib/supplier-replacement"
import { formatCurrency } from "@/lib/utils"
import { announceChange } from "@/store/live-sync"

type ProductChoice = { id: string; label: string; tracking: string; costPrice: number }
type ShopChoice = { id: string; name: string; code: string }
type Line = { key: number; productId: string; codes: string; quantity: string }

let nextKey = 1
const blankLine = (productId = ""): Line => ({ key: nextKey++, productId, codes: "", quantity: "" })

export function ReplacementForm({
  waiting,
  products,
  shops,
  defaultShopId,
}: {
  waiting: WaitingReturn[]
  products: ProductChoice[]
  shops: ShopChoice[]
  defaultShopId: string
}) {
  const router = useRouter()
  const [busy, startTransition] = useTransition()
  const [supplierId, setSupplierId] = useState("")
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [lines, setLines] = useState<Line[]>([blankLine()])
  const [branchId, setBranchId] = useState(defaultShopId)
  const [extra, setExtra] = useState("0")
  const [note, setNote] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)

  const productOptions = useMemo(() => products.map((row) => ({ value: row.id, label: row.label })), [products])
  const productById = useMemo(() => new Map(products.map((row) => [row.id, row])), [products])
  const suppliers = useMemo(() => {
    const seen = new Map<string, { id: string; name: string; count: number }>()
    for (const row of waiting) {
      const hit = seen.get(row.supplierId) ?? { id: row.supplierId, name: row.supplierName, count: 0 }
      hit.count += 1
      seen.set(row.supplierId, hit)
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [waiting])
  const forSupplier = waiting.filter((row) => row.supplierId === supplierId)
  const chosen = forSupplier.filter((row) => ticked.has(row.id))

  const unitsOf = (line: Line) => {
    const product = productById.get(line.productId)
    if (!product) return 0
    return product.tracking === "NONE" ? Math.max(0, Math.floor(Number(line.quantity) || 0)) : readUnitCodes(line.codes).length
  }
  const filled = lines.filter((line) => line.productId && unitsOf(line) > 0)
  const extraCharge = Math.max(0, Number(extra) || 0)
  const plan = replacementBillPlan({
    returned: chosen.map((row) => ({ cost: row.cost, moneyEffect: row.moneyEffect })),
    lines: filled.map((line) => ({ quantity: unitsOf(line), listCost: productById.get(line.productId)?.costPrice ?? 0 })),
    extraCharge,
  })
  const totalUnits = filled.reduce((sum, line) => sum + unitsOf(line), 0)
  const ready = chosen.length > 0 && filled.length > 0 && Boolean(branchId)

  function pickSupplier(id: string) {
    setSupplierId(id)
    setTicked(new Set())
    setLines([blankLine()])
    setError(null)
  }

  function toggle(id: string) {
    setTicked((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** One line per item sent back, ready for the new numbers. */
  function sameItemsAsSent() {
    const ids = [...new Set(chosen.map((row) => row.productId))].filter((id) => productById.has(id))
    if (ids.length) setLines(ids.map((id) => blankLine(id)))
  }

  function updateLine(key: number, patch: Partial<Line>) {
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)))
  }

  function submit() {
    setError(null)
    startTransition(async () => {
      const result = await receiveReplacement({
        supplierId,
        returnIds: chosen.map((row) => row.id),
        branchId,
        extraCharge,
        lines: filled.map((line) => ({ productId: line.productId, codes: line.codes, quantity: Number(line.quantity) || 0 })),
        note,
      })
      setConfirming(false)
      if ("error" in result && result.error) {
        setError(result.error)
        toast.error(result.error)
        return
      }
      if ("message" in result) toast.success(result.message)
      announceChange()
      if ("purchaseId" in result && result.purchaseId) router.push(`/purchases/${result.purchaseId}`)
      else router.refresh()
    })
  }

  if (!waiting.length) {
    return (
      <p className="text-sm text-muted-foreground">
        No unit sent back to a supplier is waiting for a replacement. Units appear here after Send back to supplier, or after a
        customer return sent on to the supplier.
      </p>
    )
  }

  return (
    <div className="space-y-6">
      {error ? <p className="rounded-xl border border-destructive/20 bg-destructive/10 p-3.5 text-sm text-destructive">{error}</p> : null}

      <FormSection title="1. What went back">
        <FormField label="Supplier">
          <Select value={supplierId} onChange={(event) => pickSupplier(event.target.value)}>
            <option value="">Pick the supplier who sent the replacement</option>
            {suppliers.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name} · {row.count} waiting
              </option>
            ))}
          </Select>
        </FormField>
        {supplierId ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">Tick each unit this replacement is for.</span>
              <button
                type="button"
                className="font-medium text-primary hover:underline"
                onClick={() => setTicked(ticked.size === forSupplier.length ? new Set() : new Set(forSupplier.map((row) => row.id)))}
              >
                {ticked.size === forSupplier.length ? "Untick all" : "Tick all"}
              </button>
            </div>
            <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-lg border border-border">
              {forSupplier.map((row) => (
                <li key={row.id}>
                  <label className="flex cursor-pointer items-start gap-3 px-3 py-2 text-sm hover:bg-muted/50">
                    <input type="checkbox" className="mt-1" checked={ticked.has(row.id)} onChange={() => toggle(row.id)} />
                    <span className="min-w-0 flex-1">
                      <span className="font-medium">{row.item}</span>
                      <span className="block font-mono text-xs text-muted-foreground">{row.imei}</span>
                      <span className="block text-xs text-muted-foreground">
                        {row.reference} · {new Date(row.sentAt).toLocaleDateString("en-NG")} · {row.shop} · {row.effectWords}
                      </span>
                    </span>
                    <span className="tabular-nums">{formatCurrency(row.cost)}</span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </FormSection>

      {chosen.length ? (
        <FormSection title="2. What the supplier sent">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="text-muted-foreground">The new goods can be the same model or a different one.</span>
            <button type="button" className="font-medium text-primary hover:underline" onClick={sameItemsAsSent}>
              Same items as sent back
            </button>
          </div>
          {lines.map((line, index) => {
            const product = productById.get(line.productId)
            const numbered = product ? product.tracking !== "NONE" : false
            const what = product?.tracking === "SERIAL" ? "Serial number" : "IMEI"
            const count = unitsOf(line)
            return (
              <div key={line.key} className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-[minmax(0,1fr)_auto]">
                <FormField label={`Item ${index + 1}`}>
                  <SearchSelect
                    ariaLabel={`Item ${index + 1}`}
                    placeholder="Type the item that came, then pick"
                    options={productOptions}
                    value={line.productId}
                    onChange={(productId) => updateLine(line.key, { productId })}
                  />
                </FormField>
                <div className="flex items-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove item ${index + 1}`}
                    disabled={lines.length === 1}
                    onClick={() => setLines((current) => current.filter((row) => row.key !== line.key))}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
                {product ? (
                  numbered ? (
                    <FormField
                      label={`${what} of each unit`}
                      hint={`One per line. Scan each box or paste a list.${count ? ` ${count} so far.` : ""}`}
                      className="sm:col-span-2"
                    >
                      <Textarea
                        rows={4}
                        className="font-mono"
                        value={line.codes}
                        onChange={(event) => updateLine(line.key, { codes: event.target.value })}
                      />
                    </FormField>
                  ) : (
                    <FormField label="How many came" className="sm:col-span-2">
                      <Input
                        type="number"
                        inputMode="numeric"
                        min={1}
                        step={1}
                        value={line.quantity}
                        onChange={(event) => updateLine(line.key, { quantity: event.target.value })}
                      />
                    </FormField>
                  )
                ) : null}
              </div>
            )
          })}
          <Button type="button" variant="outline" size="sm" onClick={() => setLines((current) => [...current, blankLine()])}>
            <Plus className="h-4 w-4" /> Another item
          </Button>
        </FormSection>
      ) : null}

      {chosen.length ? (
        <FormSection title="3. Money and shop">
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="Extra charge from the supplier (₦)" hint="0 when the replacement is free. Type what they charge on top when it is not.">
              <Input type="number" inputMode="decimal" min={0} step="0.01" value={extra} onChange={(event) => setExtra(event.target.value)} />
            </FormField>
            <FormField label="Shop receiving the goods">
              <Select value={branchId} onChange={(event) => setBranchId(event.target.value)}>
                <option value="">Pick a shop</option>
                {shops.map((shop) => (
                  <option key={shop.id} value={shop.id}>
                    {shop.name} ({shop.code})
                  </option>
                ))}
              </Select>
            </FormField>
            <FormField label="Note (optional)" className="sm:col-span-2">
              <Input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Waybill number, who brought it, anything to remember" />
            </FormField>
          </div>
          <dl className="grid gap-1 rounded-lg bg-muted/60 p-3 text-sm sm:grid-cols-2">
            <dt className="text-muted-foreground">Sent back ({chosen.length} unit{chosen.length === 1 ? "" : "s"})</dt>
            <dd className="text-right tabular-nums">{formatCurrency(plan.returnedValue)}</dd>
            <dt className="text-muted-foreground">Extra charge</dt>
            <dd className="text-right tabular-nums">{formatCurrency(plan.extraCharge)}</dd>
            <dt className="text-muted-foreground">New goods ({totalUnits} unit{totalUnits === 1 ? "" : "s"}) go on the shelf at</dt>
            <dd className="text-right font-medium tabular-nums">{formatCurrency(plan.billTotal)}</dd>
            <dt className="font-medium">Change to what we owe {suppliers.find((row) => row.id === supplierId)?.name}</dt>
            <dd className="text-right font-semibold tabular-nums">{plan.extraCharge > 0 ? `+${formatCurrency(plan.extraCharge)}` : formatCurrency(0)}</dd>
          </dl>
          <Button type="button" disabled={!ready || busy} onClick={() => setConfirming(true)}>
            Review and receive
          </Button>
        </FormSection>
      ) : null}

      <DecisionModal
        open={confirming}
        onOpenChange={setConfirming}
        tone="info"
        title="Receive this replacement?"
        description="The new goods go on the shelf now, on their own replacement bill."
        impactItems={[
          `${chosen.length} unit${chosen.length === 1 ? "" : "s"} sent back marked as replaced`,
          `${totalUnits} new unit${totalUnits === 1 ? "" : "s"} on the shelf at ${shops.find((shop) => shop.id === branchId)?.name ?? "the shop"}`,
          plan.extraCharge > 0 ? `${formatCurrency(plan.extraCharge)} extra owed to the supplier` : "No extra money owed to the supplier",
        ]}
        confirmLabel="Yes, receive it"
        busy={busy}
        onConfirm={submit}
        onCancel={() => setConfirming(false)}
      />
    </div>
  )
}
