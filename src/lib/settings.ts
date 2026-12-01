import { prisma } from "@/lib/prisma"
import { edition } from "@/lib/edition"

export { lowStockLimit } from "@/lib/stock-limits"

export async function getAppSettings() {
  const rows = await prisma.setting.findMany()
  const map = Object.fromEntries(rows.map((row) => [row.key, row.value]))
  return {
    companyName: map["company.name"] || edition.company.name,
    productName: map["company.product"] || edition.company.tagline,
    companyPhone: map["company.phone"] || edition.company.phone,
    companyAddress: map["company.address"] || (edition.id === "abutwins" ? "Iwo Road, Ibadan" : edition.company.address),
    companyEmail: map["company.email"] || edition.company.email,
    companyLogo: map["company.logo"] || "",
    companyFooter: map["company.footer"] || edition.company.footer,
    currency: map["company.currency"] || "NGN",
    allowBelowMinimum: map["sales.allow_below_minimum"] === "true",
    /** Second person must say yes before received goods become sellable. */
    dualControlIncoming: map["incoming.dual_control"] !== "false",
    lowStockThreshold: Number(map["inventory.low_stock_threshold"] || 3) || 3,
    warrantyDays: Number(map["sales.warranty_days"] || 0) || 0,
  }
}
