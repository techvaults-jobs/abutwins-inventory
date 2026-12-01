import Link from "next/link"
import { redirect } from "next/navigation"
import { Plus } from "lucide-react"
import { getConsignments } from "@/app/actions/dealers"
import { PageHeader, StatCard, StatGrid } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { formatCurrency } from "@/lib/utils"
import { DealersList } from "./dealers-list"

export default async function DealersPage() {
  const data = await getConsignments()
  if (!data) redirect("/dashboard")
  const { summary } = data

  return (
    <div className="space-y-5">
      <PageHeader
        title="Given to dealers"
        description="Our goods another dealer is holding. They are still ours until billed, so where they are and what is owed are shown apart."
        actions={
          data.canAct ? (
            <Button asChild>
              <Link href="/dealers/new">
                <Plus className="mr-1.5 h-4 w-4" /> Give to a dealer
              </Link>
            </Button>
          ) : null
        }
      />
      <StatGrid>
        <StatCard
          lead
          label="With dealers now"
          value={formatCurrency(summary.atAgreed)}
          hint={`${summary.units} ${summary.units === 1 ? "unit" : "units"} with ${summary.dealers} ${summary.dealers === 1 ? "dealer" : "dealers"}, not billed yet`}
        />
        {summary.atCost !== null ? (
          <StatCard label="Our cost of those goods" value={formatCurrency(summary.atCost)} hint="Still our stock, off our shelf" />
        ) : null}
        <StatCard
          label="Past the promised day"
          value={String(summary.overdue)}
          tone={summary.overdue ? "danger" : "neutral"}
          hint="Hand-overs not settled by their date"
        />
        <StatCard
          label="Billed, not yet paid"
          value={formatCurrency(summary.billedUnpaid)}
          tone={summary.billedUnpaid > 0 ? "warning" : "neutral"}
          hint="Goods dealers kept, still owed on their invoices"
        />
      </StatGrid>
      <DealersList rows={data.list} canAct={data.canAct} />
    </div>
  )
}
