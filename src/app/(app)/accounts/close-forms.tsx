"use client"

import { useState } from "react"
import { BadgeCheck, Lock } from "lucide-react"
import { ActionForm } from "@/components/action-form"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { closeTheBooks, signOffClose } from "@/app/actions/accounts"

/** Freeze today's figures. Done once a month, usually on the last day. */
export function CloseBooksForm({ scope }: { scope: string }) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <Button type="button" size="sm" onClick={() => setOpen(true)}>
        <Lock className="h-4 w-4" aria-hidden />
        Close the books today
      </Button>
    )
  }
  return (
    <div className="w-full rounded-lg border border-border bg-muted/30 p-4">
      <ActionForm
        action={closeTheBooks}
        submit="Close the books"
        pendingLabel="Saving the figures"
        successMessage="Books closed. The auditor can now check and sign them off."
        onSuccess={() => setOpen(false)}
        onCancel={() => setOpen(false)}
        confirmModal={{
          title: `Close the books for ${scope}?`,
          description:
            "Today's balance sheet and this month's profit are saved exactly as they stand, under your name. Later months are compared with them. You can close again today until the auditor signs off.",
        }}
      >
        <label className="block text-sm">
          <span className="font-medium">Note for the auditor (optional)</span>
          <Textarea name="note" rows={2} maxLength={500} placeholder="e.g. November close. Bodija's bank statement not yet in." className="mt-1" />
        </label>
      </ActionForm>
    </div>
  )
}

/** The auditor's sign-off on one close. */
export function SignOffForm({ closeKey }: { closeKey: string }) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        <BadgeCheck className="h-4 w-4" aria-hidden />
        Sign off
      </Button>
    )
  }
  return (
    <div className="mt-2 w-full rounded-lg border border-border bg-muted/30 p-3">
      <ActionForm
        action={signOffClose}
        submit="Sign off these books"
        pendingLabel="Signing off"
        successMessage="Signed off. The close is now final."
        onSuccess={() => setOpen(false)}
        onCancel={() => setOpen(false)}
        size="sm"
        confirmModal={{
          title: "Sign off these books?",
          description: "You confirm the figures were checked against the bank statements, the till counts and the stock count. A signed-off close cannot be changed.",
        }}
      >
        <input type="hidden" name="key" value={closeKey} />
        <label className="block text-sm">
          <span className="font-medium">What you checked (optional)</span>
          <Textarea name="note" rows={2} maxLength={500} placeholder="e.g. Matched GTBank and Moniepoint statements; till counts agree." className="mt-1" />
        </label>
      </ActionForm>
    </div>
  )
}
