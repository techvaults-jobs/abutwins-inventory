"use client"

import { FormField } from "@/components/form-field"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { formatCurrency } from "@/lib/utils"
import { useShopPick } from "@/hooks/use-shop-pick"

export type ShopTill = {
  id: string
  name: string
  /** Cash on the books in this shop's till. */
  cash: number
  /** Cash bills at this shop still waiting for a yes. */
  held: number
}

/**
 * The shop, kind, amount and note of a shop bill. The till line and the most a
 * cash bill may be follow the shop picked here: they used to stay on the first
 * shop whichever shop was chosen (client, 18 Dec 2026).
 */
export function ShopBillFields({
  shops,
  defaultShopId,
  categories,
}: {
  shops: ShopTill[]
  defaultShopId: string
  categories: ReadonlyArray<readonly [string, string]>
}) {
  // Follows the shop picked in the header.
  const { shopId, setShopId } = useShopPick(defaultShopId, null)
  const shop = shops.find((row) => row.id === shopId) ?? shops[0]
  const cash = shop?.cash ?? 0
  const held = shop?.held ?? 0
  const ready = Math.max(0, cash - held)

  return (
    <>
      <div
        aria-live="polite"
        className={`rounded-lg px-4 py-3 text-sm ${ready > 0 ? "bg-muted/60 text-muted-foreground" : "bg-warning-soft text-warning"}`}
      >
        Cash in the till{shop ? ` at ${shop.name}` : ""} now:{" "}
        <span className="font-semibold tabular-nums text-foreground">{formatCurrency(cash)}</span>
        {held > 0 ? (
          <>
            {" "}· {formatCurrency(held)} held for bills waiting for yes · Free for this bill:{" "}
            <span className="font-semibold tabular-nums text-foreground">{formatCurrency(ready)}</span>
          </>
        ) : null}
        .
        {ready <= 0
          ? " There is no cash to take out. Collect a cash sale first, or pay from the bank."
          : " A cash bill cannot be more than this."}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField label="Shop">
          <Select name="branchId" required value={shopId} onChange={(event) => setShopId(event.target.value)}>
            {shops.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </Select>
        </FormField>
        <FormField label="What kind of bill">
          <Select name="category" defaultValue="MISCELLANEOUS">
            {categories.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </FormField>
        <FormField label="Amount (₦)">
          <Input name="amount" type="number" inputMode="decimal" min={0} required max={ready > 0 ? ready : undefined} autoFocus />
        </FormField>
        <FormField label="What this bill is for">
          <Input name="description" placeholder="Generator fuel for Saturday" required />
        </FormField>
      </div>
    </>
  )
}
