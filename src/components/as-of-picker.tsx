"use client"

import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { Button } from "@/components/ui/button"

/**
 * "As at" a day, for statements that are a picture of one moment (the
 * balance sheet). Kept in the link as ?asOf=YYYY-MM-DD so a refresh, a print
 * or a shared link shows the same day. Empty means right now.
 */
export function AsOfPicker({ value, today, label = "As at" }: { value: string; today: string; label?: string }) {
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()

  function go(next: string) {
    const query = new URLSearchParams(params.toString())
    if (!next || next >= today) query.delete("asOf")
    else query.set("asOf", next)
    const text = query.toString()
    router.push(text ? `${pathname}?${text}` : pathname)
  }

  // The last day of each recent month, the days an accountant usually asks for.
  const monthEnds: Array<{ day: string; label: string }> = []
  const [year, month] = today.split("-").map(Number)
  for (let back = 1; back <= 3; back += 1) {
    const end = new Date(Date.UTC(year, month - back, 0))
    const day = end.toISOString().slice(0, 10)
    monthEnds.push({
      day,
      label: new Intl.DateTimeFormat("en-NG", { month: "short", year: "numeric", timeZone: "UTC" }).format(end),
    })
  }

  return (
    <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
      <label className="flex items-center gap-2 text-sm">
        <span className="eyebrow">{label}</span>
        <input
          type="date"
          max={today}
          value={value}
          onChange={(event) => go(event.target.value)}
          className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          aria-label="Pick the day the statement is as at"
        />
      </label>
      <div className="flex flex-wrap gap-1">
        <Button type="button" size="sm" variant={value === today ? "default" : "outline"} className="h-9" onClick={() => go(today)}>
          Today
        </Button>
        {monthEnds.map((row) => (
          <Button
            key={row.day}
            type="button"
            size="sm"
            variant={value === row.day ? "default" : "outline"}
            className="h-9"
            onClick={() => go(row.day)}
            title={`End of ${row.label}`}
          >
            End {row.label}
          </Button>
        ))}
      </div>
    </div>
  )
}
