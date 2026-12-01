import Link from "next/link"
import { redirect } from "next/navigation"
import { AlertOctagon, AlertTriangle, ArrowUpRight, Info, ShieldCheck } from "lucide-react"
import { getRedFlagReport } from "@/app/actions/audit-centre"
import { RULES, type FlagRule, type FlagSeverity } from "@/lib/red-flags"
import { ExportCsv } from "@/components/export-csv"
import { PrintButton } from "@/components/print-button"
import { PageHeader, SectionCard } from "@/components/shared"
import { formatShopWhen } from "@/lib/lagos-day"
import { cn, formatCurrency } from "@/lib/utils"
import { periodLabel } from "@/app/(app)/accounts/statement"

export const dynamic = "force-dynamic"

const WINDOWS = [
  { key: "7", label: "Last 7 days" },
  { key: "30", label: "Last 30 days" },
  { key: "90", label: "Last 90 days" },
  { key: "month", label: "This month" },
] as const

const SEVERITY: Record<FlagSeverity, { label: string; chip: string; dot: string; icon: typeof AlertOctagon }> = {
  high: { label: "High", chip: "bg-danger-soft text-danger", dot: "bg-danger", icon: AlertOctagon },
  medium: { label: "Medium", chip: "bg-warning-soft text-warning", dot: "bg-warning", icon: AlertTriangle },
  low: { label: "Low", chip: "bg-muted text-muted-foreground", dot: "bg-muted-foreground/50", icon: Info },
}

export default async function RedFlagsPage({
  searchParams,
}: {
  searchParams: Promise<{ window?: string; from?: string; to?: string; rule?: string; severity?: string; who?: string }>
}) {
  const params = await searchParams
  const data = await getRedFlagReport(params)
  if (!data) redirect("/dashboard")
  const { report, range } = data

  const rule = params.rule && params.rule in RULES ? (params.rule as FlagRule) : null
  const severity = params.severity && params.severity in SEVERITY ? (params.severity as FlagSeverity) : null
  const shown = report.flags.filter(
    (flag) => (!rule || flag.rule === rule) && (!severity || flag.severity === severity) && (!params.who || flag.whoId === params.who)
  )
  const link = (next: Record<string, string | null>) => {
    const qs = new URLSearchParams()
    const merged = { window: data.window, from: params.from ?? null, to: params.to ?? null, rule, severity, who: params.who ?? null, ...next }
    for (const [key, value] of Object.entries(merged)) if (value) qs.set(key, value)
    return `/audit/red-flags?${qs.toString()}`
  }
  const areas = ["Sales", "Money", "Stock", "Returns", "Access"] as const
  const csv = [
    ["Severity", "Check", "What happened", "Detail", "Amount", "Who", "Shop", "When", "Reference"],
    ...shown.map((flag) => [
      flag.severity,
      RULES[flag.rule].label,
      flag.title,
      flag.detail,
      flag.amount == null ? "" : String(Math.round(flag.amount)),
      flag.who ?? "",
      flag.shop ?? "",
      flag.when,
      flag.reference ?? "",
    ]),
  ]
  const personName = params.who ? report.people.find((row) => row.id === params.who)?.name : null

  return (
    <div className="space-y-6">
      <PageHeader
        title="Red flags"
        description={`Exceptions found in the records for ${data.scope.toLowerCase()}, ${periodLabel(range.from, range.to)}. Each is a question to ask, not a verdict; most have a good answer.`}
        actions={
          <>
            <ExportCsv filename={`red-flags-${range.from}-${range.to}.csv`} label="Extract" rows={csv} />
            <PrintButton label="Print / Save PDF" />
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-2 print:hidden">
        {WINDOWS.map((option) => (
          <Link
            key={option.key}
            href={link({ window: option.key, from: null, to: null })}
            className={cn(
              "inline-flex h-9 items-center rounded-full border px-3.5 text-sm transition-colors",
              data.window === option.key ? "border-primary bg-primary-soft font-medium text-primary" : "border-border hover:border-primary/40"
            )}
          >
            {option.label}
          </Link>
        ))}
        <form action="/audit/red-flags" className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="window" value="custom" />
          <input type="date" name="from" defaultValue={data.window === "custom" ? range.from : ""} aria-label="First day" className="h-9 rounded-lg border border-input bg-background px-2 text-sm" />
          <span className="text-sm text-muted-foreground">to</span>
          <input type="date" name="to" defaultValue={data.window === "custom" ? range.to : ""} aria-label="Last day" className="h-9 rounded-lg border border-input bg-background px-2 text-sm" />
          <button type="submit" className="h-9 rounded-lg border border-border px-3 text-sm hover:border-primary/40">
            Show
          </button>
        </form>
      </div>

      {/* Headline */}
      <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
        <Tile label="Flags to review" value={report.totals.count.toLocaleString("en-NG")} hint={`${report.byRule.length} kinds of check raised something`} />
        <Tile label="High" value={report.totals.high.toLocaleString("en-NG")} hint="Look at these first" tone={report.totals.high ? "bad" : "good"} href={link({ severity: severity === "high" ? null : "high" })} active={severity === "high"} />
        <Tile label="Medium" value={report.totals.medium.toLocaleString("en-NG")} hint="Worth a question" tone={report.totals.medium ? "warn" : undefined} href={link({ severity: severity === "medium" ? null : "medium" })} active={severity === "medium"} />
        <Tile label="Money involved" value={formatCurrency(report.totals.amount)} hint="Sum of the amounts on the flags" />
      </div>

      {report.totals.count === 0 ? (
        <div className="flex items-center gap-3 rounded-xl border border-success/30 bg-success-soft px-4 py-4 text-success">
          <ShieldCheck className="h-5 w-5" aria-hidden />
          <p className="text-sm font-medium">Nothing raised a flag in this period.</p>
        </div>
      ) : null}

      {/* Checks by area */}
      {report.byRule.length ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {areas.map((area) => {
            const rows = report.byRule.filter((row) => row.area === area)
            if (!rows.length) return null
            return (
              <div key={area} className="surface-card p-4">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{area}</p>
                <ul className="space-y-1.5">
                  {rows.map((row) => (
                    <li key={row.rule}>
                      <Link
                        href={link({ rule: rule === row.rule ? null : row.rule })}
                        title={row.why}
                        className={cn(
                          "flex items-start justify-between gap-2 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-muted",
                          rule === row.rule && "bg-primary-soft text-primary"
                        )}
                      >
                        <span className="min-w-0">
                          {row.label}
                          {row.amount > 0.5 ? <span className="block text-xs text-muted-foreground">{formatCurrency(row.amount)}</span> : null}
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          {row.high ? <span className="rounded-full bg-danger-soft px-1.5 text-[11px] font-semibold text-danger">{row.high}</span> : null}
                          <span className="rounded-full bg-muted px-1.5 text-[11px] font-semibold text-muted-foreground">{row.count}</span>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            )
          })}
        </div>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-[1fr_20rem]">
        <SectionCard
          title={
            <span className="flex flex-wrap items-center gap-2">
              {rule ? RULES[rule].label : "Every flag"}
              {severity ? <span className={cn("rounded-full px-2 py-0.5 text-xs", SEVERITY[severity].chip)}>{SEVERITY[severity].label}</span> : null}
              {personName ? <span className="rounded-full bg-muted px-2 py-0.5 text-xs">{personName}</span> : null}
            </span>
          }
          description={rule ? RULES[rule].why : "Highest risk first, then the largest amounts."}
          actions={
            rule || severity || params.who ? (
              <Link href={link({ rule: null, severity: null, who: null })} className="text-sm font-medium text-primary hover:underline">
                Show all
              </Link>
            ) : null
          }
          bodyClassName="p-0"
        >
          {shown.length === 0 ? (
            <p className="px-5 py-6 text-sm text-muted-foreground">No flag matches.</p>
          ) : (
            <ul className="divide-y divide-border">
              {shown.slice(0, 300).map((flag) => {
                const tone = SEVERITY[flag.severity]
                const Icon = tone.icon
                return (
                  <li key={flag.id} className="flex gap-3 px-5 py-3.5 print:break-inside-avoid">
                    <span className={cn("mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full", tone.chip)}>
                      <Icon className="h-3.5 w-3.5" aria-hidden />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                        <p className="font-medium">
                          {flag.href ? (
                            <Link href={flag.href} className="group inline-flex items-center gap-1 hover:underline">
                              {flag.title}
                              <ArrowUpRight className="h-3 w-3 opacity-0 transition group-hover:opacity-60" aria-hidden />
                            </Link>
                          ) : (
                            flag.title
                          )}
                        </p>
                        {flag.amount != null && flag.amount > 0.5 ? <p className="shrink-0 font-semibold tabular-nums">{formatCurrency(flag.amount)}</p> : null}
                      </div>
                      <p className="mt-0.5 text-sm text-muted-foreground">{flag.detail}</p>
                      <p className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                        <span className={cn("font-medium", flag.severity === "high" ? "text-danger" : flag.severity === "medium" ? "text-warning" : "")}>{RULES[flag.rule].label}</span>
                        <span>· {formatShopWhen(flag.when)}</span>
                        {flag.who ? <span>· {flag.who}</span> : null}
                        {flag.shop ? <span>· {flag.shop}</span> : null}
                        {flag.reference ? (
                          <Link href={`/audit/trace?q=${encodeURIComponent(flag.reference)}`} className="text-primary hover:underline">
                            · Full trail of {flag.reference}
                          </Link>
                        ) : null}
                      </p>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
          {shown.length > 300 ? <p className="border-t border-border px-5 py-3 text-xs text-muted-foreground">Showing the first 300 of {shown.length}. The extract has them all.</p> : null}
        </SectionCard>

        <SectionCard title="Whose work to look at" description="Flags weighted by risk (high 5, medium 2, low 1).">
          {report.people.length === 0 ? (
            <p className="text-sm text-muted-foreground">No flag is tied to a person.</p>
          ) : (
            <ul className="space-y-1">
              {report.people.slice(0, 12).map((person) => {
                const top = report.people[0].score || 1
                return (
                  <li key={person.id}>
                    <Link
                      href={link({ who: params.who === person.id ? null : person.id })}
                      className={cn("block rounded-lg px-2 py-2 transition-colors hover:bg-muted", params.who === person.id && "bg-primary-soft")}
                    >
                      <div className="flex items-center justify-between gap-2 text-sm">
                        <span className="truncate font-medium">{person.name}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {person.count} flag{person.count === 1 ? "" : "s"}
                          {person.high ? <span className="text-danger"> · {person.high} high</span> : null}
                        </span>
                      </div>
                      <span className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
                        <span className="block h-full rounded-full bg-danger/70" style={{ width: `${Math.max(4, (person.score / top) * 100)}%` }} />
                      </span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
        </SectionCard>
      </div>
    </div>
  )
}

function Tile({
  label,
  value,
  hint,
  tone,
  href,
  active,
}: {
  label: string
  value: string
  hint: string
  tone?: "good" | "warn" | "bad"
  href?: string
  active?: boolean
}) {
  const body = (
    <>
      <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground sm:text-xs">{label}</p>
      <p className={cn("mt-1 truncate text-xl font-semibold tabular-nums sm:text-2xl", tone === "bad" && "text-danger", tone === "warn" && "text-warning", tone === "good" && "text-success")}>
        {value}
      </p>
      <p className="mt-0.5 truncate text-xs text-muted-foreground">{hint}</p>
    </>
  )
  const className = cn("surface-card min-w-0 p-3 sm:p-4", href && "transition-colors hover:border-primary/40", active && "ring-2 ring-primary ring-offset-1")
  return href ? (
    <Link href={href} className={className}>
      {body}
    </Link>
  ) : (
    <div className={className}>{body}</div>
  )
}
