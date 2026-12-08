"use client"

import { useState } from "react"
import Link from "next/link"
import { offsetCustomerWithSupplier, undoAccountOffset, type ContraRow, type ContraSupplier } from "@/app/actions/contra"
import { ActionForm } from "@/components/action-form"
import { FormField } from "@/components/form-field"
import { SearchSelect } from "@/components/search-select"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { contraOutcome } from "@/lib/contra"
import { formatCurrency, formatDate } from "@/lib/utils"

/**
 * Contra on the customer's page: when this customer also sells to us, what we
 * owe them as a supplier pays what they owe us as a customer.
 */
export function ContraPanel({
  customer,
  allowed,
  suppliers,
  history,
  canUndo,
}: {
  customer: { id: string; name: string; owing: number }
  allowed: boolean
  suppliers: ContraSupplier[]
  history: ContraRow[]
  canUndo: boolean
}) {
  const [supplierId, setSupplierId] = useState(suppliers.find((row) => row.match)?.id ?? "")
  const supplier = suppliers.find((row) => row.id === supplierId)
  const [branchId, setBranchId] = useState(supplier?.shops[0]?.branchId ?? "")
  const shop = supplier?.shops.find((row) => row.branchId === branchId)
  const suggested = shop ? Math.min(shop.owed, customer.owing > 0 ? customer.owing : shop.owed) : 0
  const [amount, setAmount] = useState(suggested ? String(suggested) : "")
  const typed = Number(amount) || 0
  const outcome = contraOutcome(customer.owing, typed)

  function pickSupplier(id: string) {
    setSupplierId(id)
    const next = suppliers.find((row) => row.id === id)
    const firstShop = next?.shops[0]
    setBranchId(firstShop?.branchId ?? "")
    setAmount(firstShop ? String(Math.min(firstShop.owed, customer.owing > 0 ? customer.owing : firstShop.owed)) : "")
  }

  function pickShop(id: string) {
    setBranchId(id)
    const next = supplier?.shops.find((row) => row.branchId === id)
    if (next) setAmount(String(Math.min(next.owed, customer.owing > 0 ? customer.owing : next.owed)))
  }

  if (!allowed && !history.length) return null

  return (
    <div className="surface-card p-5">
      <h3 className="font-semibold">Contra: pay with what we owe them</h3>
      <p className="mb-4 text-sm text-muted-foreground">
        When {customer.name} also supplies us, what we owe them on their supplier bills can pay what they owe here. No money
        changes hands: their supplier bills are marked paid and their balance here comes down by the same amount.
      </p>

      {allowed ? (
        suppliers.length ? (
          <ActionForm
            action={offsetCustomerWithSupplier}
            submit="Record the contra"
            pendingLabel="Recording the contra"
            successMessage="Contra recorded"
            className="grid gap-4 sm:grid-cols-2"
            onSuccess={() => setAmount("")}
            confirmModal={{
              title: "Record this contra?",
              tone: "warning",
              description: "No money moves. Both accounts change by the same amount.",
              impactItems: [
                `${formatCurrency(typed)} off what we owe ${supplier?.name ?? "the supplier"}${shop ? ` at ${shop.name}` : ""}, oldest bill first`,
                outcome.clears > 0 ? `${formatCurrency(outcome.clears)} off what ${customer.name} owes us` : `${customer.name} owes us nothing now`,
                ...(outcome.credit > 0 ? [`${formatCurrency(outcome.credit)} kept as credit for ${customer.name} to spend at the till`] : []),
              ],
              confirmLabel: "Yes, record it",
            }}
          >
            <input type="hidden" name="customerId" value={customer.id} />
            <input type="hidden" name="branchId" value={branchId} />
            <FormField label="Supplier account we owe them on" className="sm:col-span-2" hint="The supplier with the same phone or name is listed first.">
              <SearchSelect
                name="supplierId"
                required
                ariaLabel="Supplier account we owe them on"
                placeholder="Type the supplier's name, then pick"
                value={supplierId}
                onChange={pickSupplier}
                options={suppliers.map((row) => ({
                  value: row.id,
                  label: `${row.name} · we owe ${formatCurrency(row.owed)}${row.match === "phone" ? " · same phone" : row.match === "name" ? " · same name" : ""}`,
                }))}
              />
            </FormField>
            {supplier ? (
              <>
                <FormField label="Shop whose bills it pays">
                  <Select value={branchId} onChange={(event) => pickShop(event.target.value)} required>
                    {supplier.shops.map((row) => (
                      <option key={row.branchId} value={row.branchId}>
                        {row.name} · we owe {formatCurrency(row.owed)}
                      </option>
                    ))}
                  </Select>
                </FormField>
                <FormField label="Amount to offset (₦)" hint={shop ? `Up to ${formatCurrency(shop.owed)}.` : undefined}>
                  <Input
                    name="amount"
                    type="number"
                    inputMode="decimal"
                    min={0.01}
                    step="0.01"
                    max={shop?.owed}
                    required
                    value={amount}
                    onChange={(event) => setAmount(event.target.value)}
                  />
                </FormField>
                <FormField label="Note (optional)" className="sm:col-span-2">
                  <Input name="note" placeholder="What was agreed with them" />
                </FormField>
                {typed > 0 ? (
                  <p className="rounded-lg bg-muted/60 p-3 text-sm sm:col-span-2">
                    {outcome.clears > 0
                      ? `Clears ${formatCurrency(outcome.clears)} of the ${formatCurrency(customer.owing)} ${customer.name} owes us.`
                      : `${customer.name} owes us nothing now.`}
                    {outcome.credit > 0 ? ` ${formatCurrency(outcome.credit)} stays on their account as credit to spend at the till.` : ""}
                  </p>
                ) : null}
              </>
            ) : null}
          </ActionForm>
        ) : (
          <p className="text-sm text-muted-foreground">We owe no supplier anything at the moment, so there is nothing to offset.</p>
        )
      ) : null}

      {history.length ? (
        <div className="mt-5 border-t border-border pt-4">
          <h4 className="mb-2 text-sm font-semibold">Contras with {customer.name}</h4>
          <ul className="space-y-3 text-sm">
            {history.map((row) => (
              <li key={row.id} className={row.undoneAt ? "text-muted-foreground line-through decoration-1" : undefined}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span>
                    <span className="font-mono text-xs">{row.reference}</span> · {formatDate(row.at)} ·{" "}
                    <Link href={`/suppliers/${row.supplierId}`} className="text-primary hover:underline">
                      {row.supplierName}
                    </Link>{" "}
                    · {row.bills.join(", ")}
                  </span>
                  <span className="font-semibold tabular-nums">{formatCurrency(row.amount)}</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {row.shop} · by {row.by}
                  {row.note ? ` · ${row.note}` : ""}
                  {row.undoneAt ? ` · undone ${formatDate(row.undoneAt)}: ${row.undoReason}` : ""}
                </p>
                {canUndo && !row.undoneAt ? <UndoContra row={row} /> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

function UndoContra({ row }: { row: ContraRow }) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <button type="button" className="mt-1 text-xs font-medium text-destructive hover:underline" onClick={() => setOpen(true)}>
        Undo this contra
      </button>
    )
  }
  return (
    <ActionForm
      action={undoAccountOffset}
      submit="Undo it"
      variant="destructive"
      size="sm"
      pendingLabel="Undoing"
      successMessage="Contra undone"
      className="mt-2 flex flex-wrap items-end gap-2"
      buttonClassName=""
      onCancel={() => setOpen(false)}
    >
      <input type="hidden" name="id" value={row.id} />
      <Input name="reason" required minLength={4} placeholder="Why it is being undone" className="h-9 max-w-xs" />
    </ActionForm>
  )
}
