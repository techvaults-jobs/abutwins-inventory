import { redirect } from "next/navigation"
import { getDealerLookups } from "@/app/actions/dealers"
import { FormScreen } from "@/components/shared"
import { GiveForm } from "../give-form"

export default async function GiveToDealerPage() {
  const lookups = await getDealerLookups()
  if (!lookups) redirect("/dealers")
  return (
    <FormScreen
      title="Give to a dealer"
      description="A neighbour or another dealer collects goods to sell on. They pay for what they keep and bring back the rest."
      backHref="/dealers"
      wide
      aside={
        <div className="surface-card space-y-2 p-4 text-sm">
          <p className="font-semibold">Stock and money are kept apart</p>
          <p className="text-muted-foreground">
            Handing over moves the goods off your shelf. It is not a sale and nobody owes anything yet: the goods are still yours.
          </p>
          <p className="text-muted-foreground">
            When the dealer reports back, press <span className="font-medium text-foreground">Came back</span> for what they return, and{" "}
            <span className="font-medium text-foreground">Bill</span> for what they kept. Billing writes a normal invoice to the dealer, and you collect on it like any other.
          </p>
        </div>
      }
    >
      <GiveForm branches={lookups.branches} defaultBranchId={lookups.defaultBranchId} dealers={lookups.customers} />
    </FormScreen>
  )
}
