"use client"

import { useState } from "react"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { formatCurrency } from "@/lib/utils"

export type ShopBankOption = {
  id: string
  bankName: string
  accountNumber: string
  accountName?: string | null
}

/**
 * Money collected on a credit balance. Staff can take cash only, bank only,
 * or cash and bank together in one save.
 */
export function CollectMoneyFields({
  banks,
  defaultAmount,
  amountName = "amount",
  allowSplit = false,
  allowDiscount = false,
  downPayment,
}: {
  banks: ShopBankOption[]
  defaultAmount?: number
  amountName?: string
  /** When true, show Cash and Bank boxes so one collection can use both. */
  allowSplit?: boolean
  /**
   * Show a discount box: money taken off what is still owed, agreed after the
   * sale (the customer met the CEO and settled for less). Needs defaultAmount,
   * the amount still owed.
   */
  allowDiscount?: boolean
  /**
   * On a customer's account: money past what they owe (or any money, when they
   * owe nothing) can stay on the account as a down payment to spend at the
   * till, instead of change. `owing` is what they owe now.
   */
  downPayment?: { owing: number }
}) {
  const [method, setMethod] = useState<"CASH" | "TRANSFER">(banks.length ? "TRANSFER" : "CASH")
  const [bankAccountId, setBankAccountId] = useState(banks[0]?.id ?? "")
  const [cashAmount, setCashAmount] = useState("")
  const [bankAmount, setBankAmount] = useState(
    allowSplit && defaultAmount != null && banks.length ? String(defaultAmount) : ""
  )
  const [paymentRef, setPaymentRef] = useState("")
  const [discount, setDiscount] = useState("")
  const [keepExtra, setKeepExtra] = useState(false)

  // Whole naira only. A box that took kobo let ₦100,000.03 through on a
  // ₦100,000 payment, and the stray kobo then showed on the till and the books.
  if (allowSplit) {
    const bankTyped = Math.max(0, Number(bankAmount) || 0)
    const cashTyped = Math.max(0, Number(cashAmount) || 0)
    const typedTotal = cashTyped + bankTyped
    const owingNow = Math.max(0, downPayment?.owing ?? 0)
    // Owing nothing, all of it is a down payment: there is no other way to take it.
    const advanceOnly = downPayment != null && owingNow <= 0
    const extra = Math.max(0, typedTotal - owingNow)
    const owed = defaultAmount ?? 0
    const discountTyped = Math.max(0, Number(discount) || 0)
    const afterDiscount = Math.max(0, owed - discountTyped)
    const changeDiscount = (next: string) => {
      // The bank box started at what was owed. While it still shows that
      // figure (or the last one worked out here), it follows the discount, so
      // the amount to take is right without retyping it.
      const before = Math.max(0, owed - (Math.max(0, Number(discount) || 0)))
      if (banks.length && (bankAmount === String(before) || bankAmount === String(owed))) {
        setBankAmount(String(Math.max(0, owed - (Math.max(0, Number(next) || 0)))))
      }
      setDiscount(next)
    }
    return (
      <>
        {allowDiscount ? (
          <div className="grid gap-3 rounded-lg border border-border bg-muted/40 p-3 md:col-span-full md:grid-cols-2">
            <label className="block text-sm">
              <span className="mb-1 block text-muted-foreground">Discount agreed (₦)</span>
              <Input
                name="discountAmount"
                type="number"
                min={0}
                max={owed || undefined}
                step="1"
                placeholder="0"
                value={discount}
                onChange={(event) => changeDiscount(event.target.value)}
              />
            </label>
            <label className="block text-sm">
              <span className="mb-1 block text-muted-foreground">
                Who agreed it, and why
                {discountTyped > 0 ? (
                  <span className="ml-1.5 rounded-full bg-danger-soft px-1.5 py-0.5 text-[10px] font-semibold text-danger">Required</span>
                ) : null}
              </span>
              <Input
                name="discountReason"
                placeholder="Example: Abu agreed by phone, customer paying the rest today"
                required={discountTyped > 0}
                minLength={discountTyped > 0 ? 4 : undefined}
              />
            </label>
            <p className="text-xs text-muted-foreground md:col-span-2">
              Only when the customer was allowed to pay less than the invoice. It comes off the invoice and the
              customer&apos;s balance, not off the money. The CEO, the main admin and the books are told of every discount.
              {discountTyped > 0 ? (
                <>
                  {" "}
                  Still owed after the discount:{" "}
                  <span className="font-semibold text-foreground">{formatCurrency(afterDiscount)}</span>
                  {discountTyped > owed ? " (more than is owed: make it smaller)" : ""}.
                </>
              ) : null}
            </p>
          </div>
        ) : null}
        <label className="block text-sm md:col-span-full">
          <span className="mb-1 block text-muted-foreground">Cash received now</span>
          <Input
            name="cashAmount"
            type="number"
            min={0}
            step="1"
            placeholder="0"
            value={cashAmount}
            onChange={(event) => setCashAmount(event.target.value)}
          />
        </label>
        <label className="block text-sm md:col-span-full">
          <span className="mb-1 block text-muted-foreground">Bank received now</span>
          <Input
            name="bankAmount"
            type="number"
            min={0}
            step="1"
            placeholder="0"
            value={bankAmount}
            onChange={(event) => setBankAmount(event.target.value)}
          />
        </label>
        {bankTyped > 0 ? (
          banks.length ? (
            <>
              <label className="block text-sm md:col-span-full">
                <span className="mb-1 block text-muted-foreground">Bank account that received it</span>
                <Select
                  name="bankAccountId"
                  value={bankAccountId}
                  onChange={(event) => setBankAccountId(event.target.value)}
                  required
                >
                  {banks.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.bankName} · {row.accountNumber}
                      {row.accountName ? ` · ${row.accountName}` : ""}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="block text-sm md:col-span-full">
                <span className="mb-1 block text-muted-foreground">
                  Payment reference
                  <span className="ml-1.5 rounded-full bg-danger-soft px-1.5 py-0.5 text-[10px] font-semibold text-danger">Required</span>
                </span>
                <Input
                  name="paymentReference"
                  value={paymentRef}
                  onChange={(event) => setPaymentRef(event.target.value)}
                  placeholder="Transfer description, POS approval code, or last 4 digits"
                  autoComplete="off"
                  className="font-mono"
                  required
                />
                <p className="mt-1 text-xs text-muted-foreground">
                  This is how the admin checks this collection against the bank or POS terminal.
                </p>
              </label>
            </>
          ) : (
            <p className="text-xs text-muted-foreground md:col-span-full">
              No bank account is on the books for this shop. Add one under Money in and out before recording a bank payment.
            </p>
          )
        ) : (
          <input type="hidden" name="bankAccountId" value="" />
        )}
        {downPayment ? (
          advanceOnly ? (
            <div className="rounded-lg border border-info/30 bg-info/5 p-3 text-sm md:col-span-full">
              <input type="hidden" name="keepExtra" value="1" />
              <p className="font-medium">Down payment</p>
              <p className="text-xs text-muted-foreground">
                They owe nothing, so what you record here stays on their account as a down payment. It goes into the till or
                the bank now, and they spend it at the till later (pay with their credit).
              </p>
            </div>
          ) : extra > 0.005 ? (
            <label className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm md:col-span-full">
              <input
                type="checkbox"
                name="keepExtra"
                value="1"
                checked={keepExtra}
                onChange={(event) => setKeepExtra(event.target.checked)}
                className="mt-0.5 size-4"
              />
              <span>
                <span className="font-medium">
                  Keep the extra {formatCurrency(extra)} as a down payment
                </span>
                <span className="block text-xs text-muted-foreground">
                  {formatCurrency(owingNow)} clears what they owe.{" "}
                  {keepExtra
                    ? `${formatCurrency(extra)} stays on their account to spend at the till.`
                    : bankTyped > owingNow
                      ? "Bank money cannot be handed back as change: tick this, or type less by bank."
                      : `Not ticked: hand back ${formatCurrency(extra)} cash as change.`}
                </span>
              </span>
            </label>
          ) : null
        ) : null}
        <p className="text-xs text-muted-foreground md:col-span-full">
          Type cash, bank, or both. The sale stays Credit sales until the full bill is paid. Check the books counts each channel.
        </p>
      </>
    )
  }

  const wantsBank = method === "TRANSFER"
  return (
    <>
      <Input
        name={amountName}
        type="number"
        min={0}
        step="1"
        placeholder="Amount"
        defaultValue={defaultAmount != null ? defaultAmount : undefined}
        required
      />
      <Select
        name="method"
        value={method}
        onChange={(event) => { setMethod(event.target.value as "CASH" | "TRANSFER"); setPaymentRef("") }}
      >
        <option value="CASH">Cash</option>
        <option value="TRANSFER">Bank</option>
      </Select>
      {wantsBank ? (
        banks.length ? (
          <>
            <Select
              name="bankAccountId"
              value={bankAccountId}
              onChange={(event) => setBankAccountId(event.target.value)}
              required
            >
              {banks.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.bankName} · {row.accountNumber}
                  {row.accountName ? ` · ${row.accountName}` : ""}
                </option>
              ))}
            </Select>
            <label className="block text-sm">
              <span className="mb-1 block text-muted-foreground">
                Payment reference
                <span className="ml-1.5 rounded-full bg-danger-soft px-1.5 py-0.5 text-[10px] font-semibold text-danger">Required</span>
              </span>
              <Input
                name="paymentReference"
                value={paymentRef}
                onChange={(event) => setPaymentRef(event.target.value)}
                placeholder="Transfer description, POS approval code, or last 4 digits"
                autoComplete="off"
                className="font-mono"
                required
              />
            </label>
          </>
        ) : (
          <p className="text-xs text-muted-foreground md:col-span-full">
            No bank account is on the books for this shop. Add one under Money in and out before recording a bank payment.
          </p>
        )
      ) : (
        <input type="hidden" name="bankAccountId" value="" />
      )}
    </>
  )
}
