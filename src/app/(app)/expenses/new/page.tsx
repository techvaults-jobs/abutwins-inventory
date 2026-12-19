import { redirect } from "next/navigation"
import { createExpense, getFinance } from "@/app/actions/finance"
import { getBranches } from "@/app/actions/parties"
import { ActionForm } from "@/components/action-form"
import { FormScreen } from "@/components/shared"
import { activeViewShop } from "@/lib/branch-scope"
import { canManageFinance } from "@/lib/rbac"
import { requireUser } from "@/lib/session"
import { cashHeldForBills, shopCashOnHand } from "@/lib/shop-cash"
import { formatCurrency } from "@/lib/utils"
import { ShopBillFields, type ShopTill } from "./shop-bill-fields"

const CATEGORIES = [
  ["TRANSPORT", "Transport"],
  ["FUEL", "Fuel"],
  ["RENT", "Rent"],
  ["UTILITIES", "Light bill"],
  ["REPAIRS", "Repairs"],
  ["SALARY", "Salary"],
  ["MARKETING", "Marketing"],
  ["MISCELLANEOUS", "Other shop bill"],
] as const

export default async function AskForShopBillPage() {
  const me = await requireUser()
  if (!(await canManageFinance(me.role))) redirect("/expenses")
  const branches = await getBranches()
  // Start on the shop picked in the header (head office), else the person's own shop.
  const viewed = await activeViewShop(me)
  const defaultShopId =
    branches.find((branch) => branch.id === viewed)?.id ?? me.branchId ?? branches[0]?.id ?? ""
  // Every shop's till, with the same figures the till check uses when the bill
  // is saved, so the amount offered for the shop picked is the amount let through.
  const shops: ShopTill[] = await Promise.all(
    branches.map(async (branch) => {
      const [till, held] = await Promise.all([shopCashOnHand(branch.id), cashHeldForBills(branch.id)])
      return { id: branch.id, name: branch.name, cash: till.available, held }
    })
  )
  // Only with no shop at all does it fall back to the all-shops cash balance.
  const finance = shops.length ? null : await getFinance()

  return (
    <FormScreen
      title="Ask for a shop bill"
      description="A manager must say yes before money leaves."
      backHref="/expenses"
    >
      {finance ? (
        <div className="mb-5 rounded-lg bg-muted/60 px-4 py-3 text-sm text-muted-foreground">
          Cash on the books, all shops:{" "}
          <span className="font-semibold tabular-nums text-foreground">
            {formatCurrency(finance.cashAccount.balance)}
          </span>
          . Add a shop before writing a shop bill.
        </div>
      ) : null}
      <ActionForm action={createExpense} submit="Save this shop bill" successMessage="Shop bill saved. Waiting for a manager." successHref="/expenses" className="space-y-4">
        <ShopBillFields shops={shops} defaultShopId={defaultShopId} categories={CATEGORIES} />
      </ActionForm>
    </FormScreen>
  )
}
