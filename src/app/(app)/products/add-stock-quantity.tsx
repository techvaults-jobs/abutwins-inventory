"use client"

import { useState } from "react"
import { addProductQuantity } from "@/app/actions/catalog"
import { ActionForm } from "@/components/action-form"
import { FormField } from "@/components/form-field"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { SearchSelect } from "@/components/search-select"
import { formatCondition } from "@/lib/status"
import { readUnitCodes } from "@/lib/supplier-replacement"

type ProductChoice = { id: string; name: string; storage: string | null; color: string | null; condition: string; tracking: string; tracksExpiry: boolean }
type ShopChoice = { id: string; name: string; code: string }

/**
 * Add one item → more stock for an item already on the system. Countable
 * pieces take a quantity; phones and laptops take one IMEI or serial per unit,
 * typed, pasted or scanned. No supplier bill either way.
 */
export function AddStockQuantity({ products, shops }: { products: ProductChoice[]; shops: ShopChoice[] }) {
  const choices = products.filter((product) => !product.tracksExpiry)
  const [productId, setProductId] = useState("")
  const [codes, setCodes] = useState("")
  if (!choices.length) {
    return <p className="text-sm text-muted-foreground">No items are on the list yet. Add a product name below first.</p>
  }
  const options = choices.map((product) => ({
    value: product.id,
    label:
      [product.name, product.storage, product.color, formatCondition(product.condition)].filter(Boolean).join(" · ") +
      (product.tracking === "IMEI" ? " · by IMEI" : product.tracking === "SERIAL" ? " · by serial" : ""),
  }))
  const picked = choices.find((product) => product.id === productId)
  const numbered = picked ? picked.tracking !== "NONE" : false
  const what = picked?.tracking === "SERIAL" ? "serial number" : "IMEI"
  const counted = readUnitCodes(codes).length

  return (
    <ActionForm
      action={addProductQuantity}
      submit={numbered ? (counted ? `Add ${counted} ${counted === 1 ? "unit" : "units"} to stock` : "Add these units to stock") : "Add this quantity to stock"}
      pendingLabel="Adding to stock"
      successMessage="Added to the shop stock"
      enterDoesNotSubmit
      onSuccess={() => {
        setProductId("")
        setCodes("")
      }}
      className="grid gap-4 sm:grid-cols-2"
    >
      <FormField label="Choose an item already on the system" className="sm:col-span-2">
        <SearchSelect
          name="productId"
          required
          ariaLabel="Choose an item already on the system"
          placeholder="Type the item name, storage or colour, then pick"
          options={options}
          value={productId}
          onChange={setProductId}
        />
      </FormField>
      {numbered ? (
        <FormField
          label={`${what === "IMEI" ? "IMEI" : "Serial number"} of each unit`}
          hint={`One per line. Scan each box, or paste a list. ${counted ? `${counted} ${counted === 1 ? "number" : "numbers"} so far.` : ""}`}
          className="sm:col-span-2"
        >
          <Textarea
            name="codes"
            rows={5}
            required
            value={codes}
            onChange={(event) => setCodes(event.target.value)}
            placeholder={what === "IMEI" ? "356789012345678\n356789012345679" : "C02XK1ABJG5J\nC02XK1ABJG5K"}
            className="font-mono"
          />
        </FormField>
      ) : (
        <FormField label="Quantity to add">
          <Input name="quantity" type="number" inputMode="numeric" min={1} step={1} required placeholder="e.g. 12" />
        </FormField>
      )}
      <FormField label="Add stock to which shop">
        <Select name="branchId" required emptyLabel="Pick a shop">
          {shops.map((shop) => (
            <option key={shop.id} value={shop.id}>
              {shop.name} ({shop.code})
            </option>
          ))}
        </Select>
      </FormField>
      <p className="text-xs text-muted-foreground sm:col-span-2">
        This puts the {numbered ? "units" : "pieces"} on the shelf and records the stock movement. It does not create a supplier bill
        or record a payment. A replacement from a supplier for goods we sent back goes on Receive a replacement, so the
        supplier&apos;s account stays right.
      </p>
    </ActionForm>
  )
}
