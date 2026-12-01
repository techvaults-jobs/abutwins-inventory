"use client"

import { useRouter } from "next/navigation"
import { addProductPack, removeProductPack } from "@/app/actions/catalog"
import { ActionForm } from "@/components/action-form"
import { Input } from "@/components/ui/input"
import { edition } from "@/lib/edition"

type Pack = { id: string; name: string; units: number }

/**
 * Packs on one item: "Carton of 12", "Bag of 50". StockVaults only, and only for
 * items counted by pieces. A pack is a shortcut for counting; stock and prices
 * stay in pieces.
 */
export function ProductPacks({ productId, tracking, packs }: { productId: string; tracking: string; packs: Pack[] }) {
  const router = useRouter()
  if (edition.id !== "stockvaults" || tracking !== "NONE") return null
  const refreshAfter = (run: (formData: FormData) => Promise<{ error?: string; success?: boolean } | void>) => async (formData: FormData) => {
    const result = await run(formData)
    if (result && "success" in result && result.success) router.refresh()
    return result
  }

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div>
        <p className="text-sm font-semibold">Packs</p>
        <p className="text-xs text-muted-foreground">
          How this item comes in bigger units, such as a carton of 12. Deliveries can be counted in packs and the till can add a
          whole pack at once. Stock and prices stay in pieces.
        </p>
      </div>
      {packs.length ? (
        <ul className="divide-y divide-border rounded-lg border border-border text-sm">
          {packs.map((pack) => (
            <li key={pack.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <span>
                {pack.name} <span className="text-muted-foreground">· {pack.units} pieces</span>
              </span>
              <ActionForm action={refreshAfter(removeProductPack)} submit="Remove" variant="ghost" size="sm" successMessage="Pack removed">
                <input type="hidden" name="packId" value={pack.id} />
              </ActionForm>
            </li>
          ))}
        </ul>
      ) : null}
      <ActionForm
        action={refreshAfter(addProductPack)}
        submit="Add pack"
        variant="outline"
        size="sm"
        resetOnSuccess
        successMessage="Pack added"
        className="grid grid-cols-[1fr_6rem] items-end gap-2"
      >
        <input type="hidden" name="productId" value={productId} />
        <label className="block text-xs text-muted-foreground">
          Pack name
          <Input name="name" placeholder="Carton of 12" maxLength={40} required className="mt-1 h-9" />
        </label>
        <label className="block text-xs text-muted-foreground">
          Pieces in it
          <Input name="units" type="number" min={2} step={1} required className="mt-1 h-9 num" />
        </label>
      </ActionForm>
    </section>
  )
}
