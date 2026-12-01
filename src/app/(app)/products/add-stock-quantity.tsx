"use client"

import { addProductQuantity } from "@/app/actions/catalog"
import { ActionForm } from "@/components/action-form"
import { FormField } from "@/components/form-field"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"

type ProductChoice = { id: string; name: string; storage: string | null; color: string | null; condition: string; tracking: string; tracksExpiry: boolean }
type ShopChoice = { id: string; name: string; code: string }

export function AddStockQuantity({ products, shops }: { products: ProductChoice[]; shops: ShopChoice[] }) {
  const countable = products.filter((product) => product.tracking === "NONE" && !product.tracksExpiry)
  if (!countable.length) {
    return <p className="text-sm text-muted-foreground">No countable items are on the list yet. Add a product name below first.</p>
  }
  return (
    <ActionForm
      action={addProductQuantity}
      submit="Add this quantity to stock"
      pendingLabel="Adding pieces to stock"
      successMessage="Quantity added to the shop stock"
      className="grid gap-4 sm:grid-cols-2"
    >
      <FormField label="Choose an item already on the system" className="sm:col-span-2">
        <Select name="productId" required emptyLabel="Pick an item">
          {countable.map((product) => (
            <option key={product.id} value={product.id}>
              {[product.name, product.storage, product.color, product.condition].filter(Boolean).join(" · ")}
            </option>
          ))}
        </Select>
      </FormField>
      <FormField label="Quantity to add">
        <Input name="quantity" type="number" inputMode="numeric" min={1} step={1} required placeholder="e.g. 12" />
      </FormField>
      <FormField label="Add stock to which shop">
        <Select name="branchId" required emptyLabel="Pick a shop">
          {shops.map((shop) => (
            <option key={shop.id} value={shop.id}>
              {shop.name} ({shop.code})
            </option>
          ))}
        </Select>
      </FormField>
      <p className="text-xs text-muted-foreground sm:col-span-2">This puts the pieces on the shelf and records the stock movement. It does not create a supplier bill or record a payment.</p>
    </ActionForm>
  )
}
