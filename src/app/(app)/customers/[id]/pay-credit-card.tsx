"use client"

import { useState } from "react"
import { Banknote, Landmark } from "lucide-react"
import { payCustomerCredit } from "@/app/actions/credit-payout"
import { ActionForm } from "@/components/action-form"
import type { ShopBankOption } from "@/components/collect-money-fields"
import { FormField } from "@/components/form-field"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { cn, formatCurrency } from "@/lib/utils"

/**
 * Pay a customer the credit we hold for them, in money. Shown only while we
 * owe them, and only to the people who may move money out of the shop.
 */
export function PayCreditCard({
  customerId,
  customerName,
  credit,
  banks,
}: {
  customerId: string
  customerName: string
  /** What we owe them, above nought. */
  credit: number
  banks: ShopBankOption[]
}) {
  const [from, setFrom] = useState<"CASH" | "BANK">("CASH")
  const [amount, setAmount] = useState(String(credit))
  const typed = Number(amount) || 0

  return (
    <div className="surface-card p-5">
      <h3 className="font-semibold">Pay the customer their credit</h3>
      <p className="mb-4 text-sm text-muted-foreground">
        We owe {customerName} {formatCurrency(credit)}. Paying it out takes the money from the till or a bank and brings their balance back
        to nought by the same amount, so the account and the money stay in step.
      </p>
      <ActionForm
        action={payCustomerCredit}
        submit="Pay the customer"
        pendingLabel="Paying the customer"
        className="grid gap-3 sm:grid-cols-2"
        buttonClassName="mt-1 sm:col-span-2 sm:justify-self-start"
        confirmModal={{
          title: `Pay ${customerName} ${formatCurrency(typed)}?`,
          description: "This records money leaving the shop. Make sure it has been handed over or sent.",
          tone: "warning",
          impactItems: [
            from === "CASH" ? "The till goes down by this amount" : "The bank account picked goes down by this amount",
            typed >= credit - 0.005
              ? `${customerName}'s account will read nothing owed either way`
              : `We will still owe ${customerName} ${formatCurrency(credit - typed)}`,
          ],
          confirmLabel: "Yes, record the payment",
        }}
      >
        <input type="hidden" name="customerId" value={customerId} />
        <input type="hidden" name="from" value={from} />
        <FormField label="Amount" hint={`Up to ${formatCurrency(credit)}`} required>
          <Input
            name="amount"
            type="number"
            min={1}
            max={credit}
            step="0.01"
            inputMode="decimal"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            required
          />
        </FormField>
        <FormField label="Paid from" required>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1" role="radiogroup" aria-label="Paid from">
            {(
              [
                { key: "CASH", label: "Till (cash)", icon: Banknote },
                { key: "BANK", label: "Bank", icon: Landmark },
              ] as const
            ).map((option) => (
              <button
                key={option.key}
                type="button"
                role="radio"
                aria-checked={from === option.key}
                disabled={option.key === "BANK" && banks.length === 0}
                onClick={() => setFrom(option.key)}
                className={cn(
                  "flex h-9 items-center justify-center gap-2 rounded-lg text-sm font-medium transition-[background-color,color,box-shadow] duration-small disabled:cursor-not-allowed disabled:opacity-50",
                  from === option.key
                    ? "bg-card text-foreground shadow-[0_1px_2px_rgb(15_23_42_/_0.08),0_1px_3px_rgb(15_23_42_/_0.06)] dark:bg-secondary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <option.icon className="h-4 w-4" aria-hidden />
                {option.label}
              </button>
            ))}
          </div>
        </FormField>
        {from === "BANK" ? (
          <>
            <FormField label="Bank account" required>
              <Select name="bankAccountId" required defaultValue="" emptyLabel="This shop has no bank account on the books">
                {banks.length ? (
                  <>
                    <option value="" disabled>
                      Pick the account the money left from
                    </option>
                    {banks.map((bank) => (
                      <option key={bank.id} value={bank.id}>
                        {bank.bankName} {bank.accountNumber}
                      </option>
                    ))}
                  </>
                ) : null}
              </Select>
            </FormField>
            <FormField label="Transfer reference" required>
              <Input name="paymentReference" placeholder="As it shows on the bank statement" required />
            </FormField>
          </>
        ) : null}
        <FormField label="Why" className="sm:col-span-2" required>
          <Input name="reason" placeholder="e.g. Credit note from a return, no purchase coming" required minLength={3} />
        </FormField>
      </ActionForm>
    </div>
  )
}
