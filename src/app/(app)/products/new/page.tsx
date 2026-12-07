import Link from "next/link"
import { createProduct, getProductLookups, getProducts } from "@/app/actions/catalog"
import { ActionForm } from "@/components/action-form"
import { ExpiryToggle } from "@/components/expiry-toggle"
import { FormField, FormSection } from "@/components/form-field"
import { FormScreen, SectionCard } from "@/components/shared"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { SHOP_CONDITION_OPTIONS } from "@/lib/conditions"
import { TRACKING_OPTIONS } from "@/lib/unit-identity"
import { canAddItemName, canSeeAllBranches, setsStartingPrices } from "@/lib/rbac"
import { can } from "@/lib/permissions"
import { requireUser } from "@/lib/session"
import { CatalogLocked } from "../catalog-locked"
import { ShopScopeFields } from "../shop-scope-fields"
import { AddStockQuantity } from "../add-stock-quantity"

const SUGGESTED_CATEGORIES = ["Phones", "Laptops", "Accessories", "Screen"]

/** Register one product name, with a brand, onto the list. */
export default async function NewProductPage() {
  const me = await requireUser()
  const [canAdd, canPrice, allBranches, canReceive] = await Promise.all([
    canAddItemName(me.role),
    setsStartingPrices(me.role),
    canSeeAllBranches(me.role),
    can(me.role, "action.intake").then(async (allowed) => allowed || can(me.role, "action.upload")),
  ])
  if (!canAdd) return <CatalogLocked title="Add one item" />

  const [lookups, products] = await Promise.all([getProductLookups(), getProducts()])
  const stockShops = lookups.branches
    .filter((branch) => allBranches || branch.id === me.branchId)
    .map(({ id, name, code }) => ({ id, name, code }))
  const categoryChoices = [
    ...SUGGESTED_CATEGORIES,
    ...lookups.categories.map((row) => row.name).filter((name) => !SUGGESTED_CATEGORIES.includes(name)),
  ]

  return (
    <FormScreen
      backHref="/products"
      title="Add one item"
      description="Add a new product name or put more countable pieces of an existing item straight onto a shop shelf. No supplier bill or payment is recorded here."
      aside={
        <SectionCard title="What this does">
          <ul className="space-y-3 text-sm text-muted-foreground">
            <li>
              <span className="font-medium text-foreground">Product name</span> is the name staff pick later. Use the
              real model: iPhone 13, MacBook Pro M3, Galaxy S24, Type-C charger cord. Do not glue brand, storage, or
              How it looks into that name unless that is how the shop already says it.
            </li>
            <li>
              <span className="font-medium text-foreground">Category</span> groups those names: Phones, Laptops,
              Accessories, Screen. Type a new one if you need it. Brand is Apple, Tecno, and the rest.
            </li>
            <li>
              <span className="font-medium text-foreground">All shops or one shop</span> decides where the name first
              appears. All shops is the usual choice so every branch can pick it.
            </li>
            <li>
              <span className="font-medium text-foreground">More stock</span> for an item already on the system goes on
              without a supplier bill or payment: a quantity for countable items, or one IMEI or serial number per unit
              for phones and laptops (scan them one after the other, or paste a list).
            </li>
            <li>
              <span className="font-medium text-foreground">A replacement from a supplier</span> for goods we sent back
              goes on{" "}
              <Link href="/purchases/replacement" className="font-medium text-primary hover:underline">
                Receive a replacement
              </Link>
              , so any extra the supplier charges lands on their account.
            </li>
          </ul>
        </SectionCard>
      }
    >
      {canReceive ? (
        <SectionCard title="Add stock for an item already on the system">
          <AddStockQuantity
            products={products.map(({ id, name, storage, color, condition, tracking, tracksExpiry }) => ({ id, name, storage, color, condition, tracking, tracksExpiry }))}
            shops={stockShops}
          />
        </SectionCard>
      ) : null}
      <ActionForm action={createProduct} submit="Save this product name" className="space-y-6">
        <FormSection title="The item">
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="Product name" className="sm:col-span-2">
              <Input name="name" placeholder="iPhone 13, MacBook Pro M3, or Type-C charger cord" required />
            </FormField>
            <FormField label="Brand name">
              <Input name="brandName" list="brand-names" placeholder="Apple, Tecno, or Generic" required />
              <datalist id="brand-names">
                {lookups.brands.map((brand) => (
                  <option key={brand.id} value={brand.name} />
                ))}
              </datalist>
            </FormField>
            <FormField label="Category">
              <Input name="categoryName" list="category-names" placeholder="Phones, Laptops, Accessories, or Screen" required />
              <datalist id="category-names">
                {categoryChoices.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </FormField>
            <FormField
              label="How we count it"
              hint="Tablets often have a serial number and no IMEI. You can still pick IMEI or serial on each unit when it is received."
            >
              <Select name="tracking" defaultValue="IMEI">
                {TRACKING_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </Select>
              <div className="mt-2">
                <ExpiryToggle />
              </div>
            </FormField>
            {canReceive ? (
              <>
                <FormField label="Quantity to put on the shelf now" hint="For items counted by pieces. Leave 0 if you are only adding the name. For phones and laptops, save the name first, then add each IMEI or serial above.">
                  <Input name="initialQuantity" type="number" inputMode="numeric" min={0} step={1} defaultValue={0} />
                </FormField>
                <FormField label="Shop receiving this quantity">
                  <Select name="initialStockBranchId" defaultValue={me.branchId || ""} emptyLabel="Pick a shop">
                    {stockShops.map((shop) => (
                      <option key={shop.id} value={shop.id}>{shop.name} ({shop.code})</option>
                    ))}
                  </Select>
                </FormField>
              </>
            ) : null}
            <FormField label="How it looks">
              <Select name="condition" defaultValue="BRAND_NEW">
                {SHOP_CONDITION_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </Select>
            </FormField>
          </div>
          <ShopScopeFields shops={lookups.branches.map(({ id, name, code }) => ({ id, name, code }))} />
        </FormSection>

        <FormSection title="Details (optional)">
          <div className="grid gap-4 sm:grid-cols-3">
            <FormField label="Colour">
              <Input name="color" placeholder="Blue" />
            </FormField>
            <FormField label="Storage size">
              <Input name="storage" placeholder="128GB" />
            </FormField>
            <FormField label="Memory (RAM)">
              <Input name="ram" placeholder="8GB" />
            </FormField>
            <FormField label="Item code" hint="Leave empty and the system will make one." className="sm:col-span-3">
              <Input name="sku" />
            </FormField>
          </div>
        </FormSection>

        <FormSection title={canPrice ? "Prices (₦)" : "Warranty and note"}>
          {canPrice ? null : (
            <p className="mb-4 rounded-lg bg-muted/60 px-4 py-3 text-sm text-muted-foreground">
              You add the name. The CEO, the main admin or your branch manager sets its cost, lowest and selling
              price, and they are told the moment you save. Until then the item cannot be sold at the till.
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-3">
            {canPrice ? (
              <>
                <FormField label="Cost price" hint="What one unit cost us.">
                  <Input name="costPrice" type="number" inputMode="decimal" min={0} step="0.01" />
                </FormField>
                <FormField label="Lowest price" hint="Staff cannot sell below it. Empty means the selling price.">
                  <Input name="minimumPrice" type="number" inputMode="decimal" min={0} step="0.01" />
                </FormField>
                <FormField label="Selling price" hint="With a selling price the item sells at once.">
                  <Input name="sellingPrice" type="number" inputMode="decimal" min={0} step="0.01" />
                </FormField>
              </>
            ) : null}
            <FormField label="Warranty days" hint="0 means no warranty. Cashiers can add days on Sell now.">
              <Input name="warrantyDays" type="number" min={0} defaultValue={0} />
            </FormField>
            <FormField label="Short note (optional)" className="sm:col-span-2">
              <Textarea name="description" rows={2} placeholder="Anything staff should know about this item" />
            </FormField>
          </div>
        </FormSection>
      </ActionForm>
    </FormScreen>
  )
}
