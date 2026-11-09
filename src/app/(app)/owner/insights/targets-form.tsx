"use client"

import { useState } from "react"
import { Target } from "lucide-react"
import { ActionForm } from "@/components/action-form"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { saveShopTargets } from "@/app/actions/insights"

/** The CEO's monthly targets per shop. Blank means no target. */
export function TargetsForm({
  shops,
}: {
  shops: Array<{ branchId: string; shop: string; targetSales: number; targetProfit: number }>
}) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Target className="h-4 w-4" aria-hidden />
        Set monthly targets
      </Button>
    )
  }
  return (
    <div className="w-full rounded-lg border border-border bg-muted/30 p-4">
      <ActionForm
        action={saveShopTargets}
        submit="Save targets"
        pendingLabel="Saving the targets"
        successMessage="Targets saved. Every month is measured against them until you change them."
        resetOnSuccess={false}
        onSuccess={() => setOpen(false)}
        onCancel={() => setOpen(false)}
      >
        <p className="mb-3 text-sm text-muted-foreground">
          What each shop should sell in a month, and what it should keep after cost. Leave a box empty for no target.
        </p>
        <div className="space-y-3">
          {shops.map((shop) => (
            <div key={shop.branchId} className="grid gap-2 sm:grid-cols-[10rem_1fr_1fr] sm:items-center">
              <p className="text-sm font-medium">{shop.shop}</p>
              <label className="text-xs text-muted-foreground">
                Sales a month (₦)
                <Input
                  name={`sales:${shop.branchId}`}
                  inputMode="numeric"
                  defaultValue={shop.targetSales ? String(shop.targetSales) : ""}
                  placeholder="e.g. 25000000"
                  className="mt-1"
                />
              </label>
              <label className="text-xs text-muted-foreground">
                Kept after cost (₦)
                <Input
                  name={`profit:${shop.branchId}`}
                  inputMode="numeric"
                  defaultValue={shop.targetProfit ? String(shop.targetProfit) : ""}
                  placeholder="optional"
                  className="mt-1"
                />
              </label>
            </div>
          ))}
        </div>
      </ActionForm>
    </div>
  )
}
