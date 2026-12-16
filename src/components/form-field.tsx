import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

/**
 * One labelled field. Every form screen lays its fields out with these in a
 * grid, so labels sit above boxes in the same size and spacing everywhere
 * instead of each form choosing its own.
 */
export function FormField({
  label,
  hint,
  error,
  required,
  children,
  className,
}: {
  label: ReactNode
  hint?: ReactNode
  /** What is wrong with what was typed. Shown in red in place of the hint. */
  error?: ReactNode
  /** Marks the label so staff see at a glance which boxes they must fill. */
  required?: boolean
  children: ReactNode
  /** Grid placement, e.g. "sm:col-span-2" for a field that needs the full row. */
  className?: string
}) {
  return (
    <label className={cn("group block min-w-0 text-sm", className)}>
      <span className="mb-1.5 flex items-center gap-1 text-[13px] font-semibold text-foreground/90">
        {label}
        {required ? (
          <span aria-hidden className="text-danger">
            *
          </span>
        ) : null}
      </span>
      {children}
      {error ? (
        <span role="alert" className="mt-1.5 block text-xs font-medium leading-snug text-danger">
          {error}
        </span>
      ) : hint ? (
        <span className="mt-1.5 block text-xs leading-snug text-muted-foreground">{hint}</span>
      ) : null}
    </label>
  )
}

/** A titled group of fields inside a form screen. */
export function FormSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="space-y-4">
      <legend className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{title}</legend>
      {children}
    </fieldset>
  )
}
