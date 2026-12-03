"use client"

import Link from "next/link"
import { useSyncExternalStore, type ReactNode } from "react"
import { ArrowUpRight, Info } from "lucide-react"
import { cn, formatCurrency } from "@/lib/utils"

/**
 * A statement laid out the way an accountant writes one on paper.
 *
 * The client: "let all sub total be a tab further far to the list so we can
 * get to see the value wholistically." Each figure column is split in two:
 * the lines that make up a group sit in the inner column, and the group's
 * subtotal sits one column further out, under a rule. The eye runs down the
 * outer column to read the whole statement, and into the inner one only for
 * detail. Grand totals carry a double rule, as on paper.
 *
 * Plain-language explanations of each line are kept behind a toggle, so the
 * statement reads cleanly at a glance and the meaning is one tap away.
 *
 * On a phone the two halves of each figure column fold into one, so the
 * statement still fits; subtotals then stand out by weight and rule.
 */

export type LedgerValue = number | string | null

/** Change against a comparison figure, drawn as "+12%" coloured by whether the move is good. */
export type LedgerChange = { now: number; before: number; goodWhenUp?: boolean } | null

export type LedgerLine =
  | { kind: "section"; label: string; note?: string }
  | {
      kind: "item"
      label: string
      /** A smaller line under the label: the accounting term or a short detail. Always shown. */
      sub?: string
      /** What the line means, in plain words. Shown when "Explain each line" is on. */
      hint?: string
      href?: string
      values: LedgerValue[]
      /** 2 sits one step further in, under an item: a breakdown of it. */
      level?: 1 | 2
      /** Drawn in the outer column, like a subtotal but without the rule: "Less: cost of sales". */
      outer?: boolean
      tone?: "good" | "bad"
      change?: LedgerChange
    }
  | {
      kind: "subtotal"
      label: string
      sub?: string
      hint?: string
      href?: string
      values: LedgerValue[]
      tone?: "good" | "bad"
      change?: LedgerChange
    }
  | {
      kind: "total"
      label: string
      sub?: string
      hint?: string
      values: LedgerValue[]
      tone?: "good" | "bad"
      change?: LedgerChange
    }
  | { kind: "note"; text: string; tone?: "info" | "good" | "bad" }

export type LedgerColumn = {
  label: string
  /** Inner column for lines, outer for subtotals. Comparison columns usually leave this off. */
  split?: boolean
}

const HINTS_KEY = "ledger-statement-hints"
const HINTS_EVENT = "ledger-statement-hints"

// The choice lives in localStorage, so it holds across statements, pages and
// visits; every statement on the page follows a change at once.
function subscribeHints(onChange: () => void) {
  window.addEventListener("storage", onChange)
  window.addEventListener(HINTS_EVENT, onChange)
  return () => {
    window.removeEventListener("storage", onChange)
    window.removeEventListener(HINTS_EVENT, onChange)
  }
}
const readHints = () => window.localStorage.getItem(HINTS_KEY)
const noHintsOnServer = () => null

export function formatLedgerAmount(value: number) {
  const rounded = Math.round(value) || 0
  if (rounded < 0) return `(${formatCurrency(-rounded)})`
  return formatCurrency(rounded)
}

function Amount({ value }: { value: LedgerValue }) {
  if (value === null) return <span className="text-muted-foreground">—</span>
  if (typeof value === "string") return <>{value}</>
  return <>{formatLedgerAmount(value)}</>
}

function Change({ change }: { change: LedgerChange | undefined }) {
  if (!change) return null
  const { now, before, goodWhenUp = true } = change
  if (Math.abs(before) < 1) return <span className="text-xs text-muted-foreground">—</span>
  const pct = ((now - before) / Math.abs(before)) * 100
  if (Math.abs(pct) < 0.5) return <span className="text-xs text-muted-foreground">same</span>
  const good = pct > 0 === goodWhenUp
  return (
    <span className={cn("text-xs font-semibold", good ? "text-success" : "text-danger")}>
      {pct > 0 ? "+" : "−"}
      {Math.abs(Math.round(pct))}%
    </span>
  )
}

export function LedgerStatement({
  title,
  term,
  description,
  columns,
  lines,
  changeLabel,
  actions,
  footer,
  hintsDefault = false,
  className,
}: {
  title: string
  /** The accounting name, small beside the title. */
  term?: string
  description?: ReactNode
  columns: LedgerColumn[]
  lines: LedgerLine[]
  /** Adds a last column showing each line's change against the comparison. */
  changeLabel?: string
  actions?: ReactNode
  footer?: ReactNode
  hintsDefault?: boolean
  className?: string
}) {
  const saved = useSyncExternalStore(subscribeHints, readHints, noHintsOnServer)
  const hints = saved === "on" ? true : saved === "off" ? false : hintsDefault
  const anyHints = lines.some((line) => "hint" in line && line.hint)
  const toggleHints = () => {
    window.localStorage.setItem(HINTS_KEY, hints ? "off" : "on")
    window.dispatchEvent(new Event(HINTS_EVENT))
  }

  const figureCells = columns.reduce((sum, col) => sum + (col.split ? 2 : 1), 0)
  const span = 1 + figureCells + (changeLabel ? 1 : 0)
  const spanNarrow = 1 + columns.length + (changeLabel ? 1 : 0)

  return (
    <section className={cn("surface-card overflow-hidden print:border-0 print:shadow-none", className)}>
      <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-start sm:justify-between sm:px-5">
        <div className="min-w-0">
          <h2 className="text-base font-semibold tracking-tight">
            {title}
            {term ? <span className="ml-2 text-xs font-normal uppercase tracking-wide text-muted-foreground">{term}</span> : null}
          </h2>
          {description ? <p className="mt-0.5 max-w-3xl text-xs text-muted-foreground">{description}</p> : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 print:hidden">
          {anyHints ? (
            <button
              type="button"
              onClick={toggleHints}
              aria-pressed={hints}
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors",
                hints ? "border-primary/40 bg-primary/10 text-primary" : "border-border text-muted-foreground hover:text-foreground"
              )}
            >
              <Info className="h-3.5 w-3.5" aria-hidden />
              {hints ? "Hide explanations" : "Explain each line"}
            </button>
          ) : null}
          {actions}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
              <th className="sticky left-0 z-10 bg-card px-4 py-2.5 text-left font-medium sm:px-5" />
              {columns.map((col) =>
                col.split ? (
                  <th
                    key={col.label}
                    colSpan={2}
                    className="hidden whitespace-nowrap px-4 py-2.5 text-right font-medium sm:table-cell sm:px-5"
                  >
                    {col.label}
                  </th>
                ) : (
                  <th key={col.label} className="hidden whitespace-nowrap px-4 py-2.5 text-right font-medium sm:table-cell sm:px-5">
                    {col.label}
                  </th>
                )
              )}
              {columns.map((col) => (
                <th key={`n-${col.label}`} className="whitespace-nowrap px-3 py-2.5 text-right font-medium sm:hidden">
                  {col.label}
                </th>
              ))}
              {changeLabel ? <th className="whitespace-nowrap px-4 py-2.5 text-right font-medium sm:px-5">{changeLabel}</th> : null}
            </tr>
          </thead>
          <tbody>
            {lines.map((line, index) => (
              <LedgerRow
                key={index}
                line={line}
                columns={columns}
                hints={hints}
                span={span}
                spanNarrow={spanNarrow}
                withChange={Boolean(changeLabel)}
              />
            ))}
          </tbody>
        </table>
      </div>
      {footer ? <div className="border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-5">{footer}</div> : null}
    </section>
  )
}

function LedgerRow({
  line,
  columns,
  hints,
  span,
  spanNarrow,
  withChange,
}: {
  line: LedgerLine
  columns: LedgerColumn[]
  hints: boolean
  span: number
  spanNarrow: number
  withChange: boolean
}) {
  if (line.kind === "section") {
    return (
      <>
        <tr className="hidden sm:table-row">
          <td colSpan={span} className="px-4 pb-1.5 pt-5 sm:px-5">
            <SectionLabel label={line.label} note={line.note} />
          </td>
        </tr>
        <tr className="sm:hidden">
          <td colSpan={spanNarrow} className="px-4 pb-1.5 pt-5">
            <SectionLabel label={line.label} note={line.note} />
          </td>
        </tr>
      </>
    )
  }
  if (line.kind === "note") {
    const tone =
      line.tone === "good" ? "bg-success-soft text-success" : line.tone === "bad" ? "bg-danger-soft text-danger" : "bg-info-soft text-info"
    return (
      <>
        <tr className="hidden sm:table-row">
          <td colSpan={span} className="px-4 py-2 sm:px-5">
            <p className={cn("rounded-md px-3 py-2 text-xs", tone)}>{line.text}</p>
          </td>
        </tr>
        <tr className="sm:hidden">
          <td colSpan={spanNarrow} className="px-4 py-2">
            <p className={cn("rounded-md px-3 py-2 text-xs", tone)}>{line.text}</p>
          </td>
        </tr>
      </>
    )
  }

  const isItem = line.kind === "item"
  const level = isItem ? (line.level ?? 1) : 0
  const strong = line.kind !== "item"
  const toneClass = line.tone === "good" ? "text-success" : line.tone === "bad" ? "text-danger" : ""
  const href = line.kind === "total" ? undefined : line.href

  const label = (
    <div className={cn("flex items-center gap-1", strong ? "font-semibold" : level === 2 ? "text-muted-foreground" : "")}>
      {href ? (
        <Link href={href} className="group inline-flex items-center gap-1 hover:underline print:no-underline">
          {line.label}
          <ArrowUpRight className="h-3 w-3 opacity-0 transition group-hover:opacity-60 print:hidden" aria-hidden />
        </Link>
      ) : (
        line.label
      )}
    </div>
  )

  return (
    <tr className={cn("border-b border-border/40", line.kind === "total" && "border-b-0")}>
      <td
        className={cn(
          "sticky left-0 z-10 bg-card px-4 py-2.5 align-top sm:px-5",
          level === 1 && "pl-6 sm:pl-8",
          level === 2 && "pl-9 text-[13px] sm:pl-12"
        )}
      >
        {label}
        {line.sub ? <p className="mt-0.5 text-[11px] uppercase tracking-wide text-muted-foreground">{line.sub}</p> : null}
        {hints && line.hint ? <p className="mt-1 max-w-xl text-xs text-muted-foreground print:hidden">{line.hint}</p> : null}
      </td>

      {/* Wide screens: each split column has an inner (lines) and outer (subtotals) half. */}
      {columns.map((col, index) => {
        const value = line.values[index] ?? null
        const first = index === 0
        const base = cn("hidden whitespace-nowrap px-4 py-2.5 text-right align-top tabular-nums sm:table-cell sm:px-5", first && toneClass)
        if (!col.split) {
          return (
            <td
              key={col.label}
              className={cn(
                base,
                strong && "font-semibold",
                level === 2 && "text-muted-foreground",
                line.kind === "subtotal" && "border-t border-foreground/40",
                line.kind === "total" && "border-t-2 border-foreground/70"
              )}
            >
              {line.kind === "total" ? (
                <span className="border-b-4 border-double border-foreground/70 pb-0.5">{<Amount value={value} />}</span>
              ) : (
                <Amount value={value} />
              )}
            </td>
          )
        }
        if (isItem && line.outer) {
          return [
            <td key={`${col.label}-in`} className="hidden sm:table-cell" />,
            <td key={`${col.label}-out`} className={base}>
              <Amount value={value} />
            </td>,
          ]
        }
        if (isItem) {
          return [
            <td key={`${col.label}-in`} className={cn(base, level === 2 && "text-muted-foreground")}>
              <Amount value={value} />
            </td>,
            <td key={`${col.label}-out`} className="hidden sm:table-cell" />,
          ]
        }
        return [
          <td
            key={`${col.label}-in`}
            className={cn("hidden sm:table-cell", line.kind === "subtotal" && "border-t border-foreground/40")}
          />,
          <td
            key={`${col.label}-out`}
            className={cn(
              base,
              "font-semibold",
              line.kind === "subtotal" && "border-t border-foreground/40",
              line.kind === "total" && "border-t-2 border-foreground/70"
            )}
          >
            {line.kind === "total" ? (
              <span className="border-b-4 border-double border-foreground/70 pb-0.5">
                <Amount value={value} />
              </span>
            ) : (
              <Amount value={value} />
            )}
          </td>,
        ]
      })}

      {/* Phones: one cell per column; subtotals stand out by weight and rule. */}
      {columns.map((col, index) => (
        <td
          key={`n-${col.label}`}
          className={cn(
            "whitespace-nowrap px-3 py-2.5 text-right align-top tabular-nums sm:hidden",
            index === 0 && toneClass,
            strong && "font-semibold",
            level === 2 && "text-muted-foreground",
            line.kind === "subtotal" && "border-t border-foreground/40",
            line.kind === "total" && "border-t-2 border-foreground/70"
          )}
        >
          <Amount value={line.values[index] ?? null} />
        </td>
      ))}

      {withChange ? (
        <td className="whitespace-nowrap px-4 py-2.5 text-right align-top sm:px-5">
          <Change change={line.change} />
        </td>
      ) : null}
    </tr>
  )
}

function SectionLabel({ label, note }: { label: string; note?: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <span className="text-xs font-semibold uppercase tracking-[0.08em] text-foreground">{label}</span>
      {note ? <span className="text-xs text-muted-foreground">{note}</span> : null}
    </div>
  )
}
