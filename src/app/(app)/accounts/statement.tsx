import Link from "next/link"
import type { ReactNode } from "react"
import { ArrowUpRight } from "lucide-react"
import { cn, formatCurrency } from "@/lib/utils"

/**
 * The pieces every statement is built from, so the balance sheet, profit and
 * loss and cash flow read the same way: plain words first, the accounting name
 * small beside them, every naira in full, minus amounts in brackets as
 * accountants write them.
 */

export function naira(amount: number) {
  const rounded = Math.round(amount) || 0
  if (rounded < 0) return `(${formatCurrency(-rounded)})`
  return formatCurrency(rounded)
}

export function Statement({
  title,
  term,
  description,
  actions,
  children,
}: {
  title: string
  /** The accounting name, for the accountant and auditor. */
  term?: string
  description?: ReactNode
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="surface-card overflow-hidden print:border-0 print:shadow-none">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold tracking-tight">
            {title}
            {term ? <span className="ml-2 text-xs font-normal uppercase tracking-wide text-muted-foreground">{term}</span> : null}
          </h2>
          {description ? <p className="mt-0.5 max-w-3xl text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2 print:hidden">{actions}</div> : null}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-sm">{children}</table>
      </div>
    </section>
  )
}

/** Column headings: the label column, then one per figure column. */
export function Columns({ labels }: { labels: string[] }) {
  return (
    <thead>
      <tr className="border-b border-border bg-muted/40 text-muted-foreground">
        <th className="px-5 py-2.5 text-left font-medium" />
        {labels.map((label) => (
          <th key={label} className="whitespace-nowrap px-5 py-2.5 text-right font-medium">
            {label}
          </th>
        ))}
      </tr>
    </thead>
  )
}

export function Heading({ children, span = 2 }: { children: ReactNode; span?: number }) {
  return (
    <tr>
      <td colSpan={span} className="px-5 pb-1 pt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {children}
      </td>
    </tr>
  )
}

export function Row({
  label,
  hint,
  values,
  href,
  indent = false,
  strong = false,
  tone,
}: {
  label: ReactNode
  hint?: string
  values: Array<number | null | ReactNode>
  href?: string
  indent?: boolean
  strong?: boolean
  tone?: "good" | "bad"
}) {
  return (
    <tr className={cn("border-b border-border/50", strong && "bg-muted/30")}>
      <td className={cn("px-5 py-2.5 align-top", indent && "pl-10")}>
        <div className={cn("flex items-center gap-1", strong ? "font-semibold" : indent ? "text-muted-foreground" : "")}>
          {href ? (
            <Link href={href} className="group inline-flex items-center gap-1 hover:underline print:no-underline">
              {label}
              <ArrowUpRight className="h-3 w-3 opacity-0 transition group-hover:opacity-60 print:hidden" aria-hidden />
            </Link>
          ) : (
            label
          )}
        </div>
        {hint ? <p className="mt-0.5 text-xs text-muted-foreground print:hidden">{hint}</p> : null}
      </td>
      {values.map((value, index) => (
        <td
          key={index}
          className={cn(
            "whitespace-nowrap px-5 py-2.5 text-right align-top tabular-nums",
            strong && "font-semibold",
            indent && "text-muted-foreground",
            index === 0 && tone === "good" && "text-success",
            index === 0 && tone === "bad" && "text-danger"
          )}
        >
          {typeof value === "number" ? naira(value) : value === null ? <span className="text-muted-foreground">—</span> : value}
        </td>
      ))}
    </tr>
  )
}

/** The grand line: a rule above, a double rule below, as on paper. */
export function Total({ label, values, tone }: { label: ReactNode; values: Array<number | null>; tone?: "good" | "bad" }) {
  return (
    <tr className="border-t-2 border-foreground/70">
      <td className="px-5 py-3 font-semibold">{label}</td>
      {values.map((value, index) => (
        <td
          key={index}
          className={cn(
            "whitespace-nowrap border-b-4 border-double border-foreground/70 px-5 py-3 text-right font-semibold tabular-nums",
            index === 0 && tone === "good" && "text-success",
            index === 0 && tone === "bad" && "text-danger"
          )}
        >
          {value === null ? "—" : naira(value)}
        </td>
      ))}
    </tr>
  )
}

/** "+12%" against the comparison column, coloured by whether the move is good. */
export function Move({ now, before, goodWhenUp = true }: { now: number; before: number; goodWhenUp?: boolean }) {
  if (Math.abs(before) < 1) return <span className="text-xs text-muted-foreground">—</span>
  const change = ((now - before) / Math.abs(before)) * 100
  if (Math.abs(change) < 0.5) return <span className="text-xs text-muted-foreground">same</span>
  const good = change > 0 === goodWhenUp
  return (
    <span className={cn("text-xs font-semibold", good ? "text-success" : "text-danger")}>
      {change > 0 ? "+" : "−"}
      {Math.abs(Math.round(change))}%
    </span>
  )
}

export function periodLabel(from: string, to: string) {
  const fmt = (day: string) =>
    new Intl.DateTimeFormat("en-NG", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`))
  return from === to ? fmt(from) : `${fmt(from)} – ${fmt(to)}`
}
