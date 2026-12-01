import { isOpeningStockPurchase, purchaseBalance, type BillMoney } from "@/lib/purchase-money"
import { formatCurrency, money } from "@/lib/utils"

/**
 * Where one numbered unit is, and where its money stands, as two separate
 * answers. A phone can be with a dealer and not paid for, or sold and still
 * owed on, or in our shop while we still owe its supplier: the place and the
 * money are different questions, so they never share one status word.
 */

export type StandingTone = "success" | "warning" | "danger" | "info" | "neutral"
export type Standing = { label: string; detail?: string; tone: StandingTone }

export type UnitFacts = {
  status: string
  shop: string
  customer?: string | null
  supplier?: string | null
  /** The dealer holding it, when it is with one. */
  dealer?: { name: string; number: string } | null
  sale?: {
    invoiceNumber: string
    status: string
    totalAmount: unknown
    paidAmount: unknown
    collectLater?: boolean
    handedOverAt?: Date | null
  } | null
  purchase?: (BillMoney & { invoiceNumber: string; notes?: string | null; supplier?: { name: string } | null }) | null
}

export function whereItIs(unit: UnitFacts): Standing {
  switch (unit.status) {
    case "IN_STOCK":
      return { label: `In shop at ${unit.shop}`, detail: "On the shelf and sellable", tone: "success" }
    case "FAULTY":
      return { label: `In shop at ${unit.shop}, damaged`, detail: "Not for sale until set Good", tone: "danger" }
    case "WITH_DEALER":
      return {
        label: unit.dealer ? `With ${unit.dealer.name}` : "With a dealer",
        detail: unit.dealer ? `Given on ${unit.dealer.number}. Still ours, off our shelf` : "Still ours, off our shelf",
        tone: "warning",
      }
    case "SOLD":
      if (unit.sale?.collectLater && !unit.sale.handedOverAt) {
        return {
          label: `In our shop at ${unit.shop}, waiting for ${unit.customer ?? "the buyer"}`,
          detail: `Sold on ${unit.sale.invoiceNumber}, not handed over yet`,
          tone: "info",
        }
      }
      return { label: unit.customer ? `With the buyer, ${unit.customer}` : "With the buyer", detail: "Sold", tone: "neutral" }
    case "TRANSFERRED":
      return { label: "On the way to another of our shops", detail: `Left ${unit.shop}`, tone: "info" }
    case "INCOMING":
    case "RECEIVED":
      return { label: `On the way to ${unit.shop}`, detail: "Not on the shelf yet", tone: "info" }
    case "RETURNED":
      return { label: `Back from a buyer, at ${unit.shop}`, detail: "Waiting for what happens next", tone: "warning" }
    case "REPAIRED":
      return { label: `Repaired, at ${unit.shop}`, tone: "info" }
    case "RETURNED_TO_SUPPLIER":
      return { label: unit.supplier ? `Sent back to ${unit.supplier}` : "Sent back to the supplier", tone: "neutral" }
    case "SWAPPED":
      return { label: "Given out on a Swap Deal", detail: unit.customer ?? undefined, tone: "neutral" }
    case "DISPOSED":
      return { label: "Written off", tone: "danger" }
    default:
      return { label: unit.status, tone: "neutral" }
  }
}

/** What the buyer side owes on this unit. */
export function moneyIn(unit: UnitFacts): Standing {
  if (unit.status === "WITH_DEALER") {
    return { label: "Not billed yet", detail: "The dealer owes nothing until they are billed for it", tone: "warning" }
  }
  const sale = unit.sale
  if (!sale) return { label: "Not sold", tone: "neutral" }
  if (sale.status === "REFUNDED") return { label: `Refunded on ${sale.invoiceNumber}`, tone: "neutral" }
  const owed = Math.max(0, money(sale.totalAmount) - money(sale.paidAmount))
  if (owed > 0.005) {
    return {
      label: `${formatCurrency(owed)} still owed`,
      detail: `On ${sale.invoiceNumber}, which may hold other items too`,
      tone: "warning",
    }
  }
  return { label: "Paid in full", detail: sale.invoiceNumber, tone: "success" }
}

/** What we owe the supplier on the bill this unit came in on. */
export function moneyOut(unit: UnitFacts, showAmounts: boolean): Standing | null {
  const bill = unit.purchase
  if (!bill) return null
  if (isOpeningStockPurchase(bill)) return { label: "Opening stock", detail: "No supplier is owed for it", tone: "neutral" }
  const balance = purchaseBalance(bill)
  if (balance.owed > 0.005) {
    return {
      label: showAmounts ? `${formatCurrency(balance.owed)} still owed to the supplier` : "Supplier not fully paid yet",
      detail: `On ${bill.invoiceNumber}, the whole bill`,
      tone: "warning",
    }
  }
  return { label: "Supplier paid", detail: bill.invoiceNumber, tone: "success" }
}
