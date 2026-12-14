"use client"

import { useState } from "react"
import { numberShelfUnits } from "@/app/actions/catalog"
import { ActionForm } from "@/components/action-form"

/**
 * On Home's IMEI vs shop count: the shelf holds units the IMEI list has no
 * number for (a stock count found them). Type each unit's IMEI so the till
 * can sell it. The shelf count does not change.
 */
export function RecordShelfImeis({
  productId,
  branchId,
  product,
  missing,
}: {
  productId: string
  branchId: string
  product: string
  missing: number
}) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <button type="button" className="text-xs font-medium text-primary hover:underline" onClick={() => setOpen(true)}>
        Record {missing === 1 ? "its IMEI" : "their IMEIs"}
      </button>
    )
  }
  return (
    <ActionForm
      action={numberShelfUnits}
      submit={missing === 1 ? "Save the IMEI" : "Save the IMEIs"}
      size="sm"
      pendingLabel="Saving"
      className="mt-2 grid w-full gap-2"
      onCancel={() => setOpen(false)}
      onSuccess={() => setOpen(false)}
    >
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="branchId" value={branchId} />
      <textarea
        name="codes"
        required
        rows={Math.min(4, Math.max(1, missing))}
        placeholder={`Scan or type the IMEI of each ${product} on the shelf, one per line (up to ${missing})`}
        className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-sm"
      />
      <p className="text-xs text-muted-foreground">
        The shelf already counts {missing === 1 ? "this unit" : "these units"}, so it stays at the same number. Once saved, the till can
        sell {missing === 1 ? "it" : "them"} by IMEI.
      </p>
    </ActionForm>
  )
}
