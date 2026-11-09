"use client"

import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"
import { formatCurrency } from "@/lib/utils"

/**
 * Charts for Business insights. They use the owner board's validated colours
 * (--board-*), each with its own day and night step, so a series keeps the
 * same colour on both screens. The period before is drawn in muted ink and
 * dashed, so "now" and "before" never rest on colour alone.
 */
const MONEY = "var(--board-money)"
const UNITS = "var(--board-units)"
const PROFIT = "var(--board-profit)"
const SPARE = "var(--board-spare)"
const BEFORE = "hsl(var(--muted-foreground))"

const axisTick = { fill: "hsl(var(--muted-foreground))", fontSize: 12 }

function shortDay(dayKey: string) {
  const [, month, day] = dayKey.split("-").map(Number)
  return `${day}/${month}`
}

function shortNaira(value: number) {
  const n = Number(value) || 0
  if (Math.abs(n) >= 1_000_000) return `${Math.round(n / 100_000) / 10}m`
  if (Math.abs(n) >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(Math.round(n))
}

function TooltipCard({ title, rows }: { title: string; rows: Array<{ label: string; value: string; color?: string; dashed?: boolean }> }) {
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2 shadow-lg">
      <p className="mb-1 text-xs font-medium text-foreground">{title}</p>
      {rows.map((row) => (
        <p key={row.label} className="flex items-center gap-2 text-xs text-muted-foreground">
          {row.color ? (
            <span
              className="h-0.5 w-3 shrink-0"
              style={row.dashed ? { borderTop: `2px dashed ${row.color}` } : { background: row.color, height: 2 }}
            />
          ) : null}
          <span>{row.label}</span>
          <span className="ml-auto pl-3 font-medium tabular-nums text-foreground">{row.value}</span>
        </p>
      ))}
    </div>
  )
}

function Legend({ items }: { items: Array<{ label: string; color: string; dashed?: boolean; square?: boolean }> }) {
  return (
    <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {items.map((item) => (
        <span key={item.label} className="inline-flex items-center gap-1.5">
          {item.square ? (
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: item.color }} />
          ) : (
            <span
              className="w-4"
              style={item.dashed ? { borderTop: `2px dashed ${item.color}` } : { borderTop: `2px solid ${item.color}` }}
            />
          )}
          {item.label}
        </span>
      ))}
    </div>
  )
}

/** Money taken each day of this period, with the same day of the period before behind it. */
export function PeriodCompare({
  data,
}: {
  data: Array<{ day: string; sales: number; profit: number; before: number; beforeDay: string }>
}) {
  return (
    <div>
      <Legend
        items={[
          { label: "This period", color: MONEY },
          { label: "Period before", color: BEFORE, dashed: true },
        ]}
      />
      <div className="h-[260px]">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 8, right: 12, bottom: 4, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
            <XAxis dataKey="day" tickFormatter={shortDay} tickLine={false} axisLine={false} tick={axisTick} minTickGap={24} />
            <YAxis tickFormatter={shortNaira} tickLine={false} axisLine={false} tick={axisTick} width={44} />
            <Tooltip
              cursor={{ stroke: "hsl(var(--muted-foreground))", strokeWidth: 1, strokeDasharray: "3 3" }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null
                const row = payload[0].payload as (typeof data)[number]
                return (
                  <TooltipCard
                    title={row.day}
                    rows={[
                      { label: "Sold", value: formatCurrency(row.sales), color: MONEY },
                      { label: "We kept", value: formatCurrency(row.profit) },
                      { label: `Before (${row.beforeDay})`, value: formatCurrency(row.before), color: BEFORE, dashed: true },
                    ]}
                  />
                )
              }}
            />
            <Line type="monotone" dataKey="before" stroke={BEFORE} strokeWidth={2} strokeDasharray="5 4" dot={false} activeDot={{ r: 4 }} animationDuration={400} />
            <Line type="monotone" dataKey="sales" stroke={MONEY} strokeWidth={2} dot={false} activeDot={{ r: 4, strokeWidth: 2, stroke: "hsl(var(--card))" }} animationDuration={500} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

/** Money sitting on the shelf, by how long it has waited. Phones and other goods stacked. */
export function AgeingBars({
  data,
}: {
  data: Array<{ band: string; phones: number; phoneValue: number; other: number; otherValue: number }>
}) {
  return (
    <div>
      <Legend
        items={[
          { label: "Phones (time in shop)", color: MONEY, square: true },
          { label: "Other goods (time since last sale)", color: UNITS, square: true },
        ]}
      />
      <div className="h-[200px]">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} layout="vertical" margin={{ top: 4, right: 16, bottom: 4, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="hsl(var(--border))" />
            <XAxis type="number" tickFormatter={shortNaira} tickLine={false} axisLine={false} tick={axisTick} />
            <YAxis type="category" dataKey="band" width={104} tickLine={false} axisLine={false} tick={axisTick} />
            <Tooltip
              cursor={{ fill: "hsl(var(--muted))" }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null
                const row = payload[0].payload as (typeof data)[number]
                return (
                  <TooltipCard
                    title={row.band}
                    rows={[
                      { label: `${row.phones} phone${row.phones === 1 ? "" : "s"}`, value: formatCurrency(row.phoneValue), color: MONEY },
                      { label: `${row.other} other piece${row.other === 1 ? "" : "s"}`, value: formatCurrency(row.otherValue), color: UNITS },
                    ]}
                  />
                )
              }}
            />
            {/* A 2px card-coloured stroke keeps a gap between the two segments. */}
            <Bar dataKey="phoneValue" stackId="age" fill={MONEY} stroke="hsl(var(--card))" strokeWidth={2} barSize={20} />
            <Bar dataKey="otherValue" stackId="age" fill={UNITS} stroke="hsl(var(--card))" strokeWidth={2} radius={[0, 4, 4, 0]} barSize={20} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

/** Profit by brand or by kind of goods. One measure, one colour. */
export function ProfitBars({ data }: { data: Array<{ name: string; profit: number; sales: number; margin: number; share: number }> }) {
  const rows = data.slice(0, 8).map((row) => ({ ...row, label: row.name.length > 20 ? `${row.name.slice(0, 19)}…` : row.name }))
  return (
    <div style={{ height: Math.max(160, rows.length * 34 + 24) }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} layout="vertical" margin={{ top: 4, right: 16, bottom: 4, left: 4 }}>
          <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="hsl(var(--border))" />
          <XAxis type="number" tickFormatter={shortNaira} tickLine={false} axisLine={false} tick={axisTick} />
          <YAxis type="category" dataKey="label" width={120} tickLine={false} axisLine={false} tick={axisTick} />
          <Tooltip
            cursor={{ fill: "hsl(var(--muted))" }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null
              const row = payload[0].payload as (typeof rows)[number]
              return (
                <TooltipCard
                  title={row.name}
                  rows={[
                    { label: "We kept", value: formatCurrency(row.profit), color: PROFIT },
                    { label: "Sold", value: formatCurrency(row.sales) },
                    { label: "Margin", value: `${row.margin}%` },
                    { label: "Share of profit", value: `${row.share}%` },
                  ]}
                />
              )
            }}
          />
          <Bar dataKey="profit" fill={PROFIT} radius={[0, 4, 4, 0]} barSize={16} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

/** How the money came in: one bar split four ways, each part named beside it. */
export function TenderSplit({ cash, bank, credit, creditNote }: { cash: number; bank: number; credit: number; creditNote: number }) {
  const parts = [
    { label: "Cash", value: cash, color: MONEY },
    { label: "Bank (transfer & POS)", value: bank, color: PROFIT },
    { label: "On credit (still owed)", value: credit, color: UNITS },
    { label: "Credit note", value: creditNote, color: SPARE },
  ]
  const total = parts.reduce((sum, part) => sum + part.value, 0)
  if (total <= 0) return <p className="text-sm text-muted-foreground">No sales in this period.</p>
  return (
    <div>
      <div className="flex h-4 w-full gap-[2px] overflow-hidden rounded" role="img" aria-label="How customers paid">
        {parts
          .filter((part) => part.value > 0)
          .map((part) => (
            <div
              key={part.label}
              title={`${part.label}: ${formatCurrency(part.value)}`}
              style={{ width: `${(part.value / total) * 100}%`, background: part.color }}
            />
          ))}
      </div>
      <ul className="mt-3 space-y-1.5 text-sm">
        {parts.map((part) => (
          <li key={part.label} className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: part.color }} />
            <span className="text-muted-foreground">{part.label}</span>
            <span className="ml-auto tabular-nums">{formatCurrency(part.value)}</span>
            <span className="w-12 text-right tabular-nums text-muted-foreground">{Math.round((part.value / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]

/**
 * Invoices by day of the week and hour (West Africa Time). One hue, light to
 * dark: darker is busier. Hours nobody ever sells in are left off.
 */
export function BusyHours({ heat }: { heat: Array<Array<{ invoices: number; value: number }>> }) {
  const hours = Array.from({ length: 24 }, (_, hour) => hour).filter((hour) => heat.some((row) => row[hour].invoices > 0))
  if (hours.length === 0) return <p className="text-sm text-muted-foreground">No sales in this period.</p>
  const from = Math.min(...hours)
  const to = Math.max(...hours)
  const span = Array.from({ length: to - from + 1 }, (_, i) => from + i)
  const max = Math.max(1, ...heat.flat().map((cell) => cell.invoices))
  const steps = [0.12, 0.3, 0.5, 0.72, 1]
  const shade = (n: number) => (n === 0 ? 0 : steps[Math.min(steps.length - 1, Math.floor((n / max) * steps.length - 1e-9))])
  const label = (hour: number) => `${hour % 12 === 0 ? 12 : hour % 12}${hour < 12 ? "am" : "pm"}`
  return (
    <div className="overflow-x-auto">
      <table className="border-separate" style={{ borderSpacing: 2 }}>
        <thead>
          <tr>
            <th />
            {span.map((hour) => (
              <th key={hour} className="px-0.5 text-[10px] font-normal text-muted-foreground">
                {hour % 2 === from % 2 ? label(hour) : ""}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {heat.map((row, weekday) => (
            <tr key={WEEKDAYS[weekday]}>
              <th className="pr-2 text-left text-xs font-normal text-muted-foreground">{WEEKDAYS[weekday]}</th>
              {span.map((hour) => {
                const cell = row[hour]
                const level = shade(cell.invoices)
                return (
                  <td key={hour} className="p-0">
                    <div
                      className="h-6 w-7 rounded-[3px] border border-border/40"
                      style={{ background: level ? `color-mix(in srgb, ${MONEY} ${Math.round(level * 100)}%, transparent)` : "hsl(var(--muted) / 0.4)" }}
                      title={`${WEEKDAYS[weekday]} ${label(hour)}: ${cell.invoices} invoice${cell.invoices === 1 ? "" : "s"}, ${formatCurrency(cell.value)}`}
                    />
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
        <span>Quiet</span>
        {steps.map((step) => (
          <span key={step} className="h-3 w-5 rounded-[3px]" style={{ background: `color-mix(in srgb, ${MONEY} ${Math.round(step * 100)}%, transparent)` }} />
        ))}
        <span>Busy (most: {max} invoice{max === 1 ? "" : "s"} in an hour)</span>
      </div>
    </div>
  )
}

/**
 * Money in and money out each day: two bars side by side, one per direction.
 * Money in wears the profit colour and money out the units colour, with a
 * legend, so the pair never rests on colour alone.
 */
export function MoneyInOut({ data }: { data: Array<{ day: string; in: number; out: number }> }) {
  if (data.length === 0) return <p className="text-sm text-muted-foreground">No money moved in this period.</p>
  return (
    <div>
      <Legend
        items={[
          { label: "Money in", color: PROFIT, square: true },
          { label: "Money out", color: UNITS, square: true },
        ]}
      />
      <div className="h-[240px]">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 8, right: 12, bottom: 4, left: 4 }} barGap={2}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
            <XAxis dataKey="day" tickFormatter={shortDay} tickLine={false} axisLine={false} tick={axisTick} minTickGap={16} />
            <YAxis tickFormatter={shortNaira} tickLine={false} axisLine={false} tick={axisTick} width={44} />
            <Tooltip
              cursor={{ fill: "hsl(var(--muted))" }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null
                const row = payload[0].payload as (typeof data)[number]
                return (
                  <TooltipCard
                    title={row.day}
                    rows={[
                      { label: "Money in", value: formatCurrency(row.in), color: PROFIT },
                      { label: "Money out", value: formatCurrency(row.out), color: UNITS },
                      { label: "Net", value: formatCurrency(row.in - row.out) },
                    ]}
                  />
                )
              }}
            />
            <Bar dataKey="in" fill={PROFIT} radius={[4, 4, 0, 0]} maxBarSize={18} />
            <Bar dataKey="out" fill={UNITS} radius={[4, 4, 0, 0]} maxBarSize={18} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}
