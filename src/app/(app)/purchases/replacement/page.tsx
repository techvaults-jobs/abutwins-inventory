import Link from "next/link"
import { getProductLookups, getProducts } from "@/app/actions/catalog"
import { getWaitingReplacements } from "@/app/actions/replacements"
import { FormScreen, SectionCard } from "@/components/shared"
import { formatCondition } from "@/lib/status"
import { canSeeAllBranches } from "@/lib/rbac"
import { requireUser } from "@/lib/session"
import { money } from "@/lib/utils"
import { ReplacementForm } from "./replacement-form"

/**
 * Receive a replacement: the supplier's new goods for units we sent back to
 * them, free or with an extra charge, the same model or another one.
 */
export default async function ReceiveReplacementPage() {
  const me = await requireUser()
  const [waiting, allShops] = await Promise.all([getWaitingReplacements(), canSeeAllBranches(me.role)])

  if (!waiting.allowed) {
    return (
      <FormScreen title="Receive a replacement" backHref="/purchases">
        <p className="text-sm text-muted-foreground">
          Receiving a replacement from a supplier is for the Vault Manager, the shop Manager, the CEO or the main admin.
        </p>
      </FormScreen>
    )
  }

  const [lookups, products] = await Promise.all([getProductLookups(), getProducts()])
  const shops = lookups.branches
    .filter((branch) => allShops || branch.id === me.branchId)
    .map(({ id, name, code }) => ({ id, name, code }))

  return (
    <FormScreen
      title="Receive a replacement"
      description="The supplier sent new goods for units we sent back. Tick what went back, scan what came, and say if they charged extra."
      backHref="/purchases"
      aside={
        <SectionCard title="How it works">
          <ol className="list-decimal space-y-2 pl-4 text-sm text-muted-foreground">
            <li>Pick the supplier, then tick the units sent back that this replacement is for.</li>
            <li>Add what came: the same model or a different one. Scan each IMEI or serial; count pieces.</li>
            <li>Type the extra charge, or leave 0 when the replacement is free.</li>
          </ol>
          <p className="mt-3 text-sm text-muted-foreground">
            The new goods come in on their own bill (RPL-…). What came off the supplier&apos;s account when the units went
            back is owed again for the new goods, so their account changes only by the extra charge.
          </p>
          <div className="mt-4 border-t border-border pt-3">
            <Link href="/purchases/returns-history" className="text-sm font-medium text-primary hover:underline">
              Returns history →
            </Link>
          </div>
        </SectionCard>
      }
    >
      <ReplacementForm
        waiting={waiting.rows}
        products={products
          .filter((product) => !product.tracksExpiry)
          .map((product) => ({
            id: product.id,
            label:
              [product.name, product.storage, formatCondition(product.condition), product.color].filter(Boolean).join(" · ") +
              (product.tracking === "IMEI" ? " · by IMEI" : product.tracking === "SERIAL" ? " · by serial" : ""),
            tracking: product.tracking,
            costPrice: money(product.costPrice),
          }))}
        shops={shops}
        defaultShopId={me.branchId && shops.some((shop) => shop.id === me.branchId) ? me.branchId : ""}
      />
    </FormScreen>
  )
}
