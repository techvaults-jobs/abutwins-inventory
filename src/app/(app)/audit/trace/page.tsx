import Link from "next/link"
import { redirect } from "next/navigation"
import { ArrowLeftRight, Banknote, Fingerprint, Package, Receipt, ScrollText, Search } from "lucide-react"
import { getRecordTrail, type TrailEvent } from "@/app/actions/audit-centre"
import { ExportCsv } from "@/components/export-csv"
import { PrintButton } from "@/components/print-button"
import { PageHeader } from "@/components/shared"
import { formatShopWhen } from "@/lib/lagos-day"
import { cn, formatCurrency } from "@/lib/utils"

export const dynamic = "force-dynamic"

const KIND: Record<TrailEvent["kind"], { label: string; icon: typeof Receipt; dot: string }> = {
  record: { label: "Sale", icon: Receipt, dot: "bg-primary" },
  money: { label: "Money", icon: Banknote, dot: "bg-success" },
  stock: { label: "Stock", icon: Package, dot: "bg-info" },
  return: { label: "Return", icon: ArrowLeftRight, dot: "bg-warning" },
  trail: { label: "Trail", icon: ScrollText, dot: "bg-muted-foreground/60" },
}

export default async function RecordTrailPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { q = "" } = await searchParams
  const data = await getRecordTrail(q)
  if (!data) redirect("/dashboard")

  const csv = [
    ["When", "Kind", "What happened", "Detail", "Who", "Amount", "Risk"],
    ...data.events.map((event) => [event.at, KIND[event.kind].label, event.title, event.detail ?? "", event.who ?? "", event.amount == null ? "" : String(event.amount), event.risk ?? ""]),
  ]

  return (
    <div className="space-y-6">
      <PageHeader
        title="Record trail"
        description="Everything that ever happened to one record, in order: the sale, every payment, returns and exchanges, the customer's account, the money lines and the sealed trail of who did what."
        actions={
          data.events.length ? (
            <>
              <ExportCsv filename={`trail-${data.q}.csv`} label="Extract" rows={csv} />
              <PrintButton label="Print / Save PDF" />
            </>
          ) : null
        }
      />

      <form action="/audit/trace" className="surface-card flex flex-col gap-2 p-4 sm:flex-row sm:items-center print:hidden">
        <label className="relative flex-1">
          <span className="sr-only">Invoice, IMEI, return, bill or reference</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            type="search"
            name="q"
            defaultValue={data.q}
            placeholder="Invoice (INV-…), IMEI, return (RTN-…), supplier bill (PO-…) or bank reference"
            className="h-11 w-full rounded-xl border border-input bg-background pl-9 pr-3 text-sm"
            autoFocus={!data.q}
          />
        </label>
        <button type="submit" className="h-11 rounded-xl bg-primary px-5 text-sm font-medium text-primary-foreground">
          Show the trail
        </button>
      </form>

      {!data.q ? (
        <div className="surface-card flex flex-col items-center gap-2 px-6 py-12 text-center">
          <Fingerprint className="h-8 w-8 text-muted-foreground" aria-hidden />
          <p className="font-medium">Type any number from the shop&apos;s papers</p>
          <p className="max-w-md text-sm text-muted-foreground">
            For a dispute (&ldquo;I paid&rdquo;, &ldquo;that phone was never sold&rdquo;, &ldquo;who changed this price&rdquo;) the whole story is here, from
            the records and the sealed trail.
          </p>
        </div>
      ) : data.events.length === 0 ? (
        <p className="surface-card px-5 py-6 text-sm text-muted-foreground">Nothing on record matches &ldquo;{data.q}&rdquo;. Check the number and try again.</p>
      ) : (
        <section className="surface-card p-5">
          <div className="mb-5 flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="font-semibold">{data.found}</h2>
              {data.status ? (
                <p className={cn("mt-0.5 text-sm font-medium", data.status.startsWith("Still owed") ? "text-warning" : data.status.startsWith("Cancelled") ? "text-danger" : "text-success")}>
                  {data.status}
                </p>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              {data.events.length} event{data.events.length === 1 ? "" : "s"} · {formatShopWhen(data.events[0].at)} to {formatShopWhen(data.events[data.events.length - 1].at)}
            </p>
          </div>
          <ol className="relative space-y-5 border-l border-border pl-6">
            {data.events.map((event, index) => {
              const kind = KIND[event.kind]
              const Icon = kind.icon
              return (
                <li key={index} className="relative print:break-inside-avoid">
                  <span className={cn("absolute -left-[33px] top-0.5 flex h-5 w-5 items-center justify-center rounded-full text-white ring-4 ring-card", kind.dot)} aria-hidden>
                    <Icon className="h-3 w-3" />
                  </span>
                  <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                    <p className="font-medium">
                      {event.href ? (
                        <Link href={event.href} className="hover:underline">
                          {event.title}
                        </Link>
                      ) : (
                        event.title
                      )}
                      {event.risk === "HIGH" ? <span className="ml-2 rounded-full bg-danger-soft px-1.5 py-0.5 text-[10px] font-semibold text-danger">High risk</span> : null}
                    </p>
                    {event.amount != null && Math.abs(event.amount) > 0.005 ? (
                      <p className={cn("shrink-0 font-semibold tabular-nums", event.amount < 0 && "text-danger")}>
                        {event.amount < 0 ? `−${formatCurrency(-event.amount)}` : formatCurrency(event.amount)}
                      </p>
                    ) : null}
                  </div>
                  {event.detail ? <p className="mt-0.5 text-sm text-muted-foreground">{event.detail}</p> : null}
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {formatShopWhen(event.at)}
                    {event.who ? ` · ${event.who}` : ""} · {kind.label}
                  </p>
                </li>
              )
            })}
          </ol>
        </section>
      )}
    </div>
  )
}
