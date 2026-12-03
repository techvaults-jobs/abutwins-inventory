import type { ReactNode } from "react"
import type { BalanceSheet } from "@/app/actions/accounts"
import { cn } from "@/lib/utils"
import { naira } from "../statement"

type Analysis = NonNullable<BalanceSheet["analysis"]>

/**
 * What a lender, an investor or the owners look at first, and the notes an
 * auditor expects behind the lines: how fast stock turns into money, how long
 * customers take to pay, how long phones sit on the shelf, who owes the most.
 * Today's sheet only: a past date has no ages to give.
 */
export function SheetAnalysis({ sheet, analysis: a }: { sheet: BalanceSheet; analysis: Analysis }) {
  const line = (key: string) => [...sheet.assets, ...sheet.liabilities].find((row) => row.key === key)
  const cash = line("cash")
  const bank = line("bank")
  const stock = line("stock")
  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3 xl:grid-cols-6 print:hidden">
        <Ratio label="Working capital" value={naira(a.workingCapital)} hint="Current assets less current liabilities" tone={a.workingCapital >= 0 ? "good" : "bad"} />
        <Ratio
          label="Current ratio"
          value={times(a.currentRatio)}
          hint="Healthy at 1.5× or more"
          tone={a.currentRatio == null ? undefined : a.currentRatio >= 1.5 ? "good" : a.currentRatio >= 1 ? "warn" : "bad"}
        />
        <Ratio
          label="Quick ratio"
          value={times(a.quickRatio)}
          hint="Without stock: can bills be paid from cash and debts due?"
          tone={a.quickRatio == null ? undefined : a.quickRatio >= 1 ? "good" : a.quickRatio >= 0.5 ? "warn" : "bad"}
        />
        <Ratio
          label="Stock days"
          value={daysText(a.stockDays)}
          hint="How long the shelf would last at the last 90 days' sales"
          tone={a.stockDays == null ? undefined : a.stockDays <= 60 ? "good" : a.stockDays <= 120 ? "warn" : "bad"}
        />
        <Ratio
          label="Debtor days"
          value={daysText(a.debtorDays)}
          hint="Days of sales customers still owe"
          tone={a.debtorDays == null ? undefined : a.debtorDays <= 15 ? "good" : a.debtorDays <= 30 ? "warn" : "bad"}
        />
        <Ratio label="Supplier days" value={daysText(a.creditorDays)} hint="Days of buying still owed to suppliers" />
      </div>

      <section className="space-y-3">
        <h2 className="text-base font-semibold tracking-tight">
          Notes to the statement
          <span className="ml-2 text-xs font-normal uppercase tracking-wide text-muted-foreground">Figures behind the lines</span>
        </h2>
        <div className="grid gap-4 xl:grid-cols-2">
          <Note id="1" title="Inventories" total={stock?.amount ?? 0} subtitle="At cost, by kind of stock">
            <NoteTable rows={(stock?.children ?? [{ label: "All stock", amount: stock?.amount ?? 0 }]).map((row) => [row.label, naira(row.amount)])} />
            <p className="mt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Phones and laptops on the shelf, by how long they have waited · {a.phoneUnits.toLocaleString("en-NG")} units
            </p>
            <AgeBars rows={a.stockAge.map((row) => ({ band: row.band, amount: row.amount, count: `${row.units} unit${row.units === 1 ? "" : "s"}` }))} warnFrom={2} />
            {a.oldestUnits.length ? (
              <>
                <p className="mt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Longest on the shelf</p>
                <NoteTable rows={a.oldestUnits.map((unit) => [`${unit.label} · ${unit.imei}`, `${unit.days} days`, unit.shop, naira(unit.cost)])} />
              </>
            ) : null}
          </Note>

          <Note id="2" title="Trade receivables" total={line("receivable")?.amount ?? 0} subtitle="What customers owe, by how long it has been owed">
            <AgeBars rows={a.receivableAge.map((row) => ({ band: row.band, amount: row.amount, count: `${row.customers} customer${row.customers === 1 ? "" : "s"}` }))} warnFrom={2} />
            {a.receivableOffInvoice > 0.5 ? (
              <p className="mt-2 text-xs text-muted-foreground">
                Plus {naira(a.receivableOffInvoice)} on no invoice: opening balances carried in, and exchange differences left on account.
              </p>
            ) : null}
            {a.topDebtors.length ? (
              <>
                <p className="mt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Largest balances</p>
                <NoteTable
                  rows={a.topDebtors.map((row) => [
                    <a key={row.id} href={`/customers/${row.id}`} className="text-primary hover:underline">
                      {row.name}
                    </a>,
                    row.shop,
                    naira(row.amount),
                  ])}
                />
              </>
            ) : null}
          </Note>

          <Note id="3" title="Cash and cash equivalents" total={(cash?.amount ?? 0) + (bank?.amount ?? 0)} subtitle="Cash in the tills and each bank account">
            <NoteTable
              rows={[
                ["Cash in the tills", naira(cash?.amount ?? 0)],
                ...(bank?.children?.length ? bank.children.map((row) => [row.label, naira(row.amount)]) : [["Money in the bank", naira(bank?.amount ?? 0)]]),
              ]}
            />
          </Note>

          <Note id="4" title="Trade payables" total={line("payable")?.amount ?? 0} subtitle="Supplier bills not yet paid in full">
            {a.topCreditors.length ? (
              <NoteTable
                rows={a.topCreditors.map((row) => [
                  <a key={row.id} href={`/suppliers/${row.id}`} className="text-primary hover:underline">
                    {row.name}
                  </a>,
                  naira(row.amount),
                ])}
              />
            ) : (
              <p className="text-sm text-muted-foreground">Nothing is owed to suppliers.</p>
            )}
          </Note>

          <Note id="5" title="Owner's equity" total={sheet.totalEquity} subtitle="What the owner's share is made of">
            <div className="space-y-3">
              {sheet.equity.map((row) => (
                <div key={row.key}>
                  <div className="flex items-baseline justify-between gap-3 text-sm font-medium">
                    <span>{row.label}</span>
                    <span className={cn("whitespace-nowrap tabular-nums", row.amount < -0.5 && "text-danger")}>{naira(row.amount)}</span>
                  </div>
                  {row.children?.length ? (
                    <NoteTable rows={row.children.map((child) => [<span key="l" className="pl-3 text-muted-foreground">{child.label}</span>, naira(child.amount)])} />
                  ) : null}
                </div>
              ))}
            </div>
          </Note>
        </div>
      </section>
    </>
  )
}

function times(value: number | null) {
  return value == null ? "—" : `${value.toFixed(value >= 10 ? 0 : 2)}×`
}

function daysText(value: number | null) {
  return value == null ? "—" : `${Math.round(value)} days`
}

function Ratio({ label, value, hint, tone }: { label: string; value: string; hint: string; tone?: "good" | "warn" | "bad" }) {
  return (
    <div className="surface-card min-w-0 p-3 sm:p-4">
      <p className="truncate text-[10px] font-semibold uppercase tracking-wider text-muted-foreground sm:text-xs">{label}</p>
      <p
        className={cn(
          "mt-1 truncate text-lg font-semibold tabular-nums sm:text-xl",
          tone === "good" && "text-success",
          tone === "warn" && "text-warning",
          tone === "bad" && "text-danger"
        )}
      >
        {value}
      </p>
      <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-muted-foreground">{hint}</p>
    </div>
  )
}

function Note({ id, title, subtitle, total, children }: { id: string; title: string; subtitle: string; total: number; children: ReactNode }) {
  return (
    <section id={`note-${id}`} className="surface-card scroll-mt-20 p-5 print:break-inside-avoid">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Note {id}</p>
          <h3 className="font-semibold">{title}</h3>
          <p className="text-xs text-muted-foreground">{subtitle}</p>
        </div>
        <p className="text-lg font-semibold tabular-nums">{naira(total)}</p>
      </div>
      {children}
    </section>
  )
}

function NoteTable({ rows }: { rows: Array<Array<ReactNode>> }) {
  return (
    <table className="w-full text-sm">
      <tbody>
        {rows.map((cells, index) => (
          <tr key={index} className="border-b border-border/50 last:border-0">
            {cells.map((cell, cellIndex) => (
              <td
                key={cellIndex}
                className={cn(
                  "py-1.5",
                  cellIndex === 0 ? "pr-3" : "whitespace-nowrap pl-3 text-right tabular-nums",
                  cellIndex > 0 && cellIndex < cells.length - 1 && "text-xs text-muted-foreground"
                )}
              >
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** A band per age, its width the share of the total; older bands turn amber. */
function AgeBars({ rows, warnFrom }: { rows: Array<{ band: string; amount: number; count: string }>; warnFrom: number }) {
  const total = rows.reduce((sum, row) => sum + row.amount, 0)
  return (
    <div className="space-y-2">
      {rows.map((row, index) => {
        const share = total > 0 ? (row.amount / total) * 100 : 0
        const old = index >= warnFrom && row.amount > 0.5
        return (
          <div key={row.band} className="grid grid-cols-[6.5rem_1fr_auto] items-center gap-3 text-sm">
            <span className={cn("text-xs", old ? "font-medium text-warning" : "text-muted-foreground")}>{row.band}</span>
            <span className="h-2 overflow-hidden rounded-full bg-muted" aria-hidden>
              <span className={cn("block h-full rounded-full", old ? "bg-warning" : "bg-primary")} style={{ width: `${Math.max(share, row.amount > 0 ? 2 : 0)}%` }} />
            </span>
            <span className="whitespace-nowrap text-right tabular-nums">
              {naira(row.amount)} <span className="text-xs text-muted-foreground">· {row.count}</span>
            </span>
          </div>
        )
      })}
    </div>
  )
}
