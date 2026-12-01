"use client"

import { useState } from "react"
import { PencilLine, Undo2 } from "lucide-react"
import { correctCountLine, postAdjustment, reverseAdjustment } from "@/app/actions/books"
import { ActionForm } from "@/components/action-form"
import { FormField } from "@/components/form-field"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"

type Kind = "OWNER_IN" | "OWNER_OUT" | "CORRECTION"

/** Post an adjusting entry. The System Administrator only. */
export function AdjustmentForm({
  today,
  shops,
  banks,
}: {
  today: string
  shops: Array<{ id: string; name: string }>
  banks: Array<{ id: string; label: string }>
}) {
  const [kind, setKind] = useState<Kind>("OWNER_IN")
  return (
    <ActionForm
      action={postAdjustment}
      submit="Post the entry"
      pendingLabel="Posting"
      successMessage="Entry posted. The balance sheet, tills and banks have moved with it."
      confirmModal={{
        title: "Post this adjusting entry?",
        description:
          "It goes on the books under your name with the reason you gave, and into Who did what. A posted entry is never edited; if it is wrong, reverse it and post the right one.",
        tone: "warning",
        confirmLabel: "Post it",
      }}
      className="space-y-4"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField label="What happened">
          <Select name="kind" value={kind} onChange={(event) => setKind(event.target.value as Kind)} required>
            <option value="OWNER_IN">The owner put their own money in (capital introduced)</option>
            <option value="OWNER_OUT">The owner took money out (drawings)</option>
            <option value="CORRECTION">Correction to the books, no money moved (prior-period adjustment)</option>
          </Select>
        </FormField>
        <FormField label="Day it happened">
          <Input name="businessDate" type="date" max={today} defaultValue={today} required />
        </FormField>
        <FormField label="Amount (₦)">
          <Input name="amount" type="number" inputMode="decimal" min={1} step="0.01" placeholder="e.g. 5000000" required />
        </FormField>
        {kind === "CORRECTION" ? (
          <FormField label="Direction" hint="Add when the business holds more than its records explain; take away when it holds less.">
            <Select name="direction" defaultValue="take" required>
              <option value="take">Take from owner&apos;s equity (holds less than recorded)</option>
              <option value="add">Add to owner&apos;s equity (holds more than recorded)</option>
            </Select>
          </FormField>
        ) : (
          <FormField label={kind === "OWNER_IN" ? "Went into" : "Came out of"}>
            <Select name="where" required defaultValue="">
              <option value="" disabled>
                Pick the till or the bank
              </option>
              <optgroup label="Banks">
                {banks.map((bank) => (
                  <option key={bank.id} value={`bank:${bank.id}`}>
                    {bank.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Tills (cash)">
                {shops.map((shop) => (
                  <option key={shop.id} value={`cash:${shop.id}`}>
                    {shop.name} till
                  </option>
                ))}
              </optgroup>
            </Select>
          </FormField>
        )}
        {kind === "CORRECTION" ? (
          <FormField label="Shop (optional)" hint="Leave empty for the whole business.">
            <Select name="branchId" defaultValue="">
              <option value="">The whole business</option>
              {shops.map((shop) => (
                <option key={shop.id} value={shop.id}>
                  {shop.name}
                </option>
              ))}
            </Select>
          </FormField>
        ) : null}
        <FormField
          label="Reason and proof"
          className="sm:col-span-2"
          hint="What happened and how it was checked: the bank statement line, the receipt, the count. The auditor reads this."
        >
          <Textarea name="reason" rows={3} minLength={10} maxLength={500} required placeholder="e.g. MD paid IRIS ₦5,000,000 from his personal account on 12 Oct (statement attached to the October file)." />
        </FormField>
      </div>
    </ActionForm>
  )
}

export function ReverseAdjustmentButton({ entryKey }: { entryKey: string }) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Undo2 className="h-3.5 w-3.5" aria-hidden /> Reverse
      </Button>
    )
  }
  return (
    <div className="mt-2 w-full rounded-md border border-border bg-muted/30 p-3">
      <ActionForm
        action={reverseAdjustment}
        submit="Reverse this entry"
        variant="destructive"
        size="sm"
        successMessage="Entry reversed"
        onSuccess={() => setOpen(false)}
        onCancel={() => setOpen(false)}
      >
        <input type="hidden" name="key" value={entryKey} />
        <Input name="reason" required minLength={4} placeholder="Why it is being reversed" />
      </ActionForm>
    </div>
  )
}

export function CorrectCountButton({ id, counted, item }: { id: string; counted: number; item: string }) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)} aria-label={`Correct the count of ${item}`}>
        <PencilLine className="h-3.5 w-3.5" aria-hidden /> Correct
      </Button>
    )
  }
  return (
    <div className="mt-2 w-full min-w-[16rem] rounded-md border border-border bg-muted/30 p-3 text-left">
      <ActionForm
        action={correctCountLine}
        submit="Save the right count"
        size="sm"
        successMessage="Count corrected. The shelf and the books moved with it."
        onSuccess={() => setOpen(false)}
        onCancel={() => setOpen(false)}
        className="space-y-2"
      >
        <input type="hidden" name="id" value={id} />
        <label className="block text-xs text-muted-foreground">
          Right counted figure (was {counted})
          <Input name="counted" type="number" min={0} step={1} defaultValue={counted} required className="mt-1" />
        </label>
        <Input name="reason" required minLength={4} placeholder="Why: e.g. 8 watches were in the back store" />
      </ActionForm>
    </div>
  )
}
