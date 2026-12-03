"use client"

import { useState } from "react"
import Link from "next/link"
import { Banknote, CheckCircle2, Landmark, Wallet } from "lucide-react"
import { paySupplierAccount } from "@/app/actions/ops"
import { ActionForm } from "@/components/action-form"
import { FormField } from "@/components/form-field"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { cn, formatCurrency } from "@/lib/utils"

export type PayShop = {
  id: string
  name: string
  owed: number
  bills: Array<{ id: string; invoiceNumber: string; owed: number; date: string }>
}

export type PayBank = { id: string; label: string; branchId: string }

/**
 * Pay a supplier from their own page, as money is collected from a customer
 * on theirs: cash, bank, or both in one save. What is typed is spread over
 * the shop's unpaid bills, oldest first, and the screen shows which bills it
 * clears before anything is saved.
 */
export function SupplierPayPanel({
  supplierId,
  supplierName,
  shops,
  banks,
  canPay,
}: {
  supplierId: string
  supplierName: string
  shops: PayShop[]
  banks: PayBank[]
  canPay: boolean
}) {
  const owingShops = shops.filter((shop) => shop.owed > 0.005)
  const [shopId, setShopId] = useState(owingShops[0]?.id ?? "")
  const shop = owingShops.find((row) => row.id === shopId) ?? owingShops[0]
  const shopBanks = banks.filter((bank) => bank.branchId === shop?.id)
  const [cash, setCash] = useState("")
  const [bank, setBank] = useState("")
  const [bankAccountId, setBankAccountId] = useState("")
  const [reference, setReference] = useState("")

  const cashTyped = Math.max(0, Math.round(Number(cash) || 0))
  const bankTyped = Math.max(0, Math.round(Number(bank) || 0))
  const paying = cashTyped + bankTyped
  const owed = shop?.owed ?? 0
  const over = paying > owed + 0.5
  const pickedBank = shopBanks.some((row) => row.id === bankAccountId) ? bankAccountId : (shopBanks[0]?.id ?? "")

  // The same spread the server makes: oldest bill first, each filled before the next.
  const bills = shop?.bills ?? []
  const spread = bills.map((bill, index) => {
    const before = bills.slice(0, index).reduce((sum, row) => sum + row.owed, 0)
    const take = Math.max(0, Math.min(bill.owed, Math.min(paying, owed) - before))
    return { ...bill, take, after: bill.owed - take }
  })

  const reset = () => {
    setCash("")
    setBank("")
    setReference("")
  }

  if (!owingShops.length) {
    return (
      <div className="surface-card flex h-full flex-col items-start justify-center gap-2 p-5">
        <CheckCircle2 className="h-6 w-6 text-success" aria-hidden />
        <h3 className="font-semibold">Nothing to pay</h3>
        <p className="text-sm text-muted-foreground">
          Every bill from {supplierName} is paid{shops.length > 1 ? " at every shop you can see" : ""}. A new bill shows here to pay as soon
          as it is loaded.
        </p>
      </div>
    )
  }

  if (!canPay) {
    return (
      <div className="surface-card p-5">
        <h3 className="font-semibold">Pay supplier</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          We owe {supplierName} {formatCurrency(owingShops.reduce((sum, row) => sum + row.owed, 0))}. Payments to suppliers are recorded by
          accounts, the CEO or the main admin.
        </p>
      </div>
    )
  }

  return (
    <div className="surface-card p-5">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold">Pay supplier</h3>
        <p className="text-xs text-muted-foreground">
          We owe <span className="font-semibold text-foreground tabular-nums">{formatCurrency(owed)}</span>
          {owingShops.length > 1 ? ` at ${shop?.name}` : ""} on {shop?.bills.length} bill{shop?.bills.length === 1 ? "" : "s"}
        </p>
      </div>
      <ActionForm
        action={paySupplierAccount}
        submit={paying > 0 ? `Record payment of ${formatCurrency(Math.min(paying, owed))}` : "Record payment"}
        pendingLabel="Recording the payment"
        successMessage="Payment recorded. It shows on Money in and out."
        onSuccess={reset}
        buttonClassName="mt-1 w-full"
        className="grid gap-3"
      >
        <input type="hidden" name="supplierId" value={supplierId} />
        <input type="hidden" name="branchId" value={shop?.id ?? ""} />
        {owingShops.length > 1 ? (
          <FormField label="Bills at which shop">
            <Select value={shop?.id} onChange={(event) => setShopId(event.target.value)}>
              {owingShops.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name} · we owe {formatCurrency(row.owed)}
                </option>
              ))}
            </Select>
          </FormField>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <QuickFill
            label={`Pay all ${formatCurrency(owed)}`}
            onClick={() =>
              shopBanks.length ? (setBank(String(Math.round(owed))), setCash("")) : (setCash(String(Math.round(owed))), setBank(""))
            }
          />
          {shop && shop.bills.length > 1 ? (
            <QuickFill
              label={`Oldest bill ${formatCurrency(shop.bills[0].owed)}`}
              onClick={() =>
                shopBanks.length
                  ? (setBank(String(Math.round(shop.bills[0].owed))), setCash(""))
                  : (setCash(String(Math.round(shop.bills[0].owed))), setBank(""))
              }
            />
          ) : null}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <FormField label="Cash paid now (₦)" hint="Leaves this shop's till.">
            <div className="relative">
              <Wallet className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                name="cashAmount"
                type="number"
                inputMode="numeric"
                min={0}
                step="1"
                placeholder="0"
                value={cash}
                onChange={(event) => setCash(event.target.value)}
                className="pl-9"
              />
            </div>
          </FormField>
          <FormField label="Bank transfer now (₦)" hint="Leaves the bank picked below.">
            <div className="relative">
              <Landmark
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                name="bankAmount"
                type="number"
                inputMode="numeric"
                min={0}
                step="1"
                placeholder="0"
                value={bank}
                onChange={(event) => setBank(event.target.value)}
                className="pl-9"
              />
            </div>
          </FormField>
        </div>

        {bankTyped > 0 ? (
          shopBanks.length ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <FormField label="From which bank account">
                <Select name="bankAccountId" value={pickedBank} onChange={(event) => setBankAccountId(event.target.value)} required>
                  {shopBanks.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.label}
                    </option>
                  ))}
                </Select>
              </FormField>
              <FormField label="Transfer reference" hint="Optional. Helps match it to the bank statement.">
                <Input
                  name="paymentReference"
                  value={reference}
                  onChange={(event) => setReference(event.target.value)}
                  placeholder="Narration or session ID"
                  autoComplete="off"
                  className="font-mono"
                />
              </FormField>
            </div>
          ) : (
            <p className="rounded-md bg-warning-soft px-3 py-2 text-xs text-warning">
              No bank account is on the books for {shop?.name}. Add one under Money in and out before paying by bank.
            </p>
          )
        ) : (
          <input type="hidden" name="bankAccountId" value="" />
        )}

        {paying > 0 ? (
          <div className="rounded-lg border border-border bg-muted/30 p-3">
            <p className="eyebrow mb-2">How this payment is spread · oldest bill first</p>
            <ul className="space-y-1.5 text-sm">
              {spread
                .filter((row) => row.take > 0)
                .map((row) => (
                  <li key={row.id} className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <Link href={`/purchases/${row.id}`} className="font-medium text-primary hover:underline">
                      {row.invoiceNumber}
                      <span className="ml-1.5 text-xs font-normal text-muted-foreground">{row.date}</span>
                    </Link>
                    <span className="tabular-nums">
                      {formatCurrency(row.take)}
                      <span className={cn("ml-2 text-xs", row.after < 0.5 ? "text-success" : "text-muted-foreground")}>
                        {row.after < 0.5 ? "clears it" : `leaves ${formatCurrency(row.after)}`}
                      </span>
                    </span>
                  </li>
                ))}
            </ul>
            <div className="mt-2 flex flex-wrap justify-between gap-2 border-t border-border pt-2 text-xs">
              <span className="text-muted-foreground">
                {cashTyped > 0 ? (
                  <>
                    <Banknote className="mr-1 inline h-3.5 w-3.5" aria-hidden />
                    {formatCurrency(cashTyped)} cash
                  </>
                ) : null}
                {cashTyped > 0 && bankTyped > 0 ? " + " : null}
                {bankTyped > 0 ? (
                  <>
                    <Landmark className="mr-1 inline h-3.5 w-3.5" aria-hidden />
                    {formatCurrency(bankTyped)} bank
                  </>
                ) : null}
              </span>
              <span className={cn("font-semibold tabular-nums", over ? "text-danger" : "")}>
                {over
                  ? `More than we owe: at most ${formatCurrency(owed)}`
                  : `Still owed after: ${formatCurrency(Math.max(0, owed - paying))}`}
              </span>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Type cash, bank, or both. The money is put on this shop&apos;s unpaid bills, oldest first, and shows on Money in and out like a
            payment on a bill.
          </p>
        )}
      </ActionForm>
    </div>
  )
}

function QuickFill({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-8 items-center rounded-full border border-border px-3 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary"
    >
      {label}
    </button>
  )
}
