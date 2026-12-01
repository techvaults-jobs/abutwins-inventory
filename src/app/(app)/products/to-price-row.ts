import type { getProducts } from "@/app/actions/catalog"
import type { PriceRow } from "@/app/(app)/products/price-list"
import { money } from "@/lib/utils"

/**
 * Prisma Decimals turned into plain numbers before they cross to the browser.
 * Cost only goes out when `showCost` (the CEO); everyone else gets 0.
 */
export function toPriceRow(product: Awaited<ReturnType<typeof getProducts>>[number], showCost = false): PriceRow {
  return {
    id: product.id,
    sku: product.sku,
    name: product.name,
    brandId: product.brandId,
    brand: product.brand.name,
    categoryId: product.categoryId,
    category: product.category.name,
    color: product.color,
    storage: product.storage,
    ram: product.ram,
    description: product.description,
    tracking: product.tracking,
    tracksExpiry: product.tracksExpiry,
    packs: product.packs,
    condition: product.condition,
    costPrice: showCost ? money(product.costPrice) : 0,
    minimumPrice: money(product.minimumPrice),
    sellingPrice: money(product.sellingPrice),
    warrantyDays: product.warrantyDays,
    units: product.inventory.reduce((sum, row) => sum + row.quantity, 0),
    inventory: product.inventory.map((inv) => ({
      branchId: inv.branchId,
      branchName: inv.branch.name,
      quantity: inv.quantity,
    })),
  }
}
