import Link from "next/link"
import { redirect } from "next/navigation"
import { ArrowUpRight, SearchCheck, ShieldCheck } from "lucide-react"
import { getAdjustments, getBookErrors, getCountLines } from "@/app/actions/books"
import { PageHeader, SectionCard, TonePill } from "@/components/shared"
import { ADJUST_LABELS, equityEffect } from "@/lib/books-adjust"
import { formatShopWhen, watDayKey } from "@/lib/lagos-day"
import { ROLE_LABELS } from "@/lib/roles"
import { cn } from "@/lib/utils"
import type { UserRole } from "@prisma/client"
import { naira, periodLabel } from "../statement"
import { AdjustmentForm, CorrectCountButton, ReverseAdjustmentButton } from "./correction-forms"

export const dynamic = "force-dynamic"

/**
 * Where to correct each kind of record at its source. Most tools sit on the
 * record itself; this list is the map, so nobody has to remember where.
 */
const TOOLS: Array<{ record: string; fix: string; where: string; href: string; who: string }> = [
  { record: "A supplier bill line typed with the wrong unit cost", fix: "Correct cost (moves the bill, the price list, and the cost kept on sales)", where: "Goods from supplier → open the bill", href: "/purchases", who: "CEO, System Administrator, Branch Manager" },
  { record: "A supplier payment recorded wrongly", fix: "Undo payment, then pay the right figure from the right bank", where: "Goods from supplier → open the bill", href: "/purchases", who: "CEO, System Administrator" },
  { record: "A whole supplier bill entered by mistake", fix: "Cancel bill", where: "Goods from supplier → open the bill", href: "/purchases", who: "CEO, System Administrator" },
  { record: "A shipping fee typed wrong on a bill", fix: "Shipping fee", where: "Goods from supplier → open the bill", href: "/purchases", who: "Money staff and Upload staff" },
  { record: "A sale entered by mistake", fix: "Cancel sale (goods back on the shelf, money taken off)", where: "Sales → open the invoice", href: "/sales", who: "CEO, System Administrator" },
  { record: "A sale paid one way but recorded another (cash for transfer)", fix: "Fix payment method", where: "Sales → open the invoice", href: "/sales", who: "CEO, System Administrator" },
  { record: "A return saved as the wrong outcome or value", fix: "Edit return", where: "Returns → open the return", href: "/returns", who: "CEO, System Administrator" },
  { record: "A shop bill (expense) typed wrong", fix: "Fix bill", where: "Shop expenses", href: "/expenses", who: "CEO, System Administrator" },
  { record: "Cash moved to the bank by mistake", fix: "Undo deposit", where: "Money in & out → Move cash to bank", href: "/finance/deposit", who: "CEO, System Administrator" },
  { record: "Opening cash or a bank's opening balance or details", fix: "Opening money", where: "Money in & out", href: "/finance", who: "CEO, System Administrator" },
  { record: "Opening stock counts or costs", fix: "Correct and close opening stock", where: "Opening stock", href: "/opening-stock", who: "CEO, System Administrator, Upload staff" },
  { record: "A transfer between shops sent by mistake", fix: "Cancel transfer", where: "Transfers", href: "/transfers", who: "CEO, System Administrator" },
  { record: "A Swap Deal entered by mistake", fix: "Cancel swap", where: "Swap Deal", href: "/swaps", who: "CEO, System Administrator" },
  { record: "A repair job entered by mistake", fix: "Cancel repair", where: "Repairs", href: "/repairs", who: "CEO, System Administrator" },
  { record: "An item's name, prices or details", fix: "Edit item", where: "Price list → open the item", href: "/products", who: "Catalog staff" },
  { record: "Duplicate categories (LAPTOP and LAPTOPS)", fix: "Merge duplicate categories", where: "Price list → Categories", href: "/products/categories", who: "System Administrator" },
  { record: "An approved stock count with a wrong figure", fix: "Correct (below)", where: "This page", href: "#counts", who: "System Administrator" },
  { record: "Money the owner put in or took out, or an error that cannot be fixed at its source", fix: "Adjusting entry (below)", where: "This page", href: "#adjust", who: "System Administrator" },
]

export default async function CorrectionsPage() {
  const [adjust, errors, counts] = await Promise.all([getAdjustments(), getBookErrors(), getCountLines()])
  if (!adjust || !errors || !counts) redirect("/dashboard")
  const today = watDayKey()
  const live = adjust.rows.filter((row) => !row.reversed)
  const net = live.reduce((sum, row) => sum + equityEffect(row), 0)

  return (
    <div className="space-y-6">
      <PageHeader
        title="Corrections"
        backHref="/accounts"
        description="Put a wrong record right where it was made, so every screen and the accounts move together. Nothing is deleted: the old figures and the reason go to Who did what."
      />

      <div className="flex gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm">
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
        <p className="text-muted-foreground">
          <span className="font-medium text-foreground">The rule an auditor expects: </span>
          fix the record at its source first (the wrong bill, sale or count). Post an adjusting entry only for what has no record to fix, such as the
          owner&apos;s own money, and always with the proof in the reason.
          {adjust.canPost ? "" : " Adjusting entries and count corrections are posted by the System Administrator."}
        </p>
      </div>

      {/* 1. What the system found */}
      <SectionCard
        title="Records that look typed wrong"
        description="Compared with the rest of the books: a bill line far from what the item costs, a bill paid past its value, a sale costing several times its price, the biggest count differences."
      >
        {errors.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing stands out. Every bill, sale and count looks in line with the rest.</p>
        ) : (
          <ul className="divide-y divide-border/60">
            {errors.map((row) => (
              <li key={row.key} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <SearchCheck className="h-4 w-4 shrink-0 text-warning" aria-hidden />
                    {row.title}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">{row.detail}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">How to fix: </span>
                    {row.fix}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-3 sm:flex-col sm:items-end">
                  <span className="text-sm font-semibold tabular-nums">{naira(Math.abs(row.amount))}</span>
                  <Link href={row.href} className="text-sm font-medium text-primary hover:underline">
                    Open
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      {/* 2. Where each correction lives */}
      <SectionCard title="Where to correct each record" description="Every correction the system has, and who can make it.">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">When this is wrong</th>
                <th className="py-2 pr-3 font-medium">Use</th>
                <th className="py-2 pr-3 font-medium">Where</th>
                <th className="py-2 font-medium">Who</th>
              </tr>
            </thead>
            <tbody>
              {TOOLS.map((tool) => (
                <tr key={tool.record} className="border-b border-border/50 align-top">
                  <td className="py-2 pr-3">{tool.record}</td>
                  <td className="py-2 pr-3 font-medium">{tool.fix}</td>
                  <td className="py-2 pr-3">
                    <Link href={tool.href} className="inline-flex items-center gap-1 text-primary hover:underline">
                      {tool.where}
                      <ArrowUpRight className="h-3 w-3" aria-hidden />
                    </Link>
                  </td>
                  <td className="py-2 text-xs text-muted-foreground">{tool.who}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>

      {/* 3. Adjusting entries */}
      <div id="adjust" className="scroll-mt-20">
        <SectionCard
          title="Adjusting entries"
          description={`The owner's own money in and out, and prior-period corrections. ${live.length} on the books, ${naira(net)} on owner's equity in all.`}
        >
          {adjust.canPost ? (
            <div className="mb-5 rounded-lg border border-border bg-muted/20 p-4">
              <AdjustmentForm today={today} shops={adjust.shops} banks={adjust.banks} />
            </div>
          ) : null}
          {adjust.rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No adjusting entries yet.</p>
          ) : (
            <ul className="divide-y divide-border/60">
              {adjust.rows.map((row) => (
                <li key={row.key} className={cn("flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between", row.reversed && "opacity-60")}>
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                      <span className={cn(row.reversed && "line-through")}>{ADJUST_LABELS[row.kind]}</span>
                      {row.reversed ? <TonePill tone="neutral">Reversed</TonePill> : null}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {periodLabel(row.businessDate, row.businessDate)}
                      {row.account ? ` · ${row.account === "BANK" ? "bank" : "till"}` : ""} · posted by {row.postedBy.name} (
                      {ROLE_LABELS[row.postedBy.role as UserRole] ?? row.postedBy.role}), {formatShopWhen(row.postedAt)}
                    </p>
                    <p className="mt-0.5 text-xs">“{row.reason}”</p>
                    {row.reversed ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Reversed by {row.reversed.name}, {formatShopWhen(row.reversed.at)}: “{row.reversed.reason}”
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
                    <span className="text-sm font-semibold tabular-nums">{naira(row.kind === "OWNER_OUT" ? -row.amount : row.amount)}</span>
                    {adjust.canPost && !row.reversed ? <ReverseAdjustmentButton entryKey={row.key} /> : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>

      {/* 4. Stock counts */}
      <div id="counts" className="scroll-mt-20">
        <SectionCard
          title="Approved stock counts with a difference"
          description="Each line moved the shelf, and the books, by what was found or missing. If a figure was counted wrong, correct it: the shelf moves by the difference only, so sales since the count stay."
        >
          {counts.rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No approved count has found a difference yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Count</th>
                    <th className="py-2 pr-3 font-medium">Item</th>
                    <th className="py-2 pr-3 text-right font-medium">System said</th>
                    <th className="py-2 pr-3 text-right font-medium">Counted</th>
                    <th className="py-2 pr-3 text-right font-medium">Difference</th>
                    <th className="py-2 pr-3 text-right font-medium">At cost</th>
                    <th className="py-2" />
                  </tr>
                </thead>
                <tbody>
                  {counts.rows.map((row) => (
                    <tr key={row.id} className="border-b border-border/50 align-top">
                      <td className="py-2 pr-3 text-xs">
                        <p className="font-medium">{row.shop}</p>
                        <p className="text-muted-foreground">
                          #{row.countRef} · {row.when ? formatShopWhen(row.when) : "—"}
                        </p>
                      </td>
                      <td className="py-2 pr-3">
                        {row.item}
                        {row.reason ? <p className="text-xs text-muted-foreground">{row.reason}</p> : null}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">{row.expected}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{row.counted}</td>
                      <td className={cn("py-2 pr-3 text-right font-medium tabular-nums", row.variance < 0 ? "text-danger" : "text-success")}>
                        {row.variance > 0 ? "+" : ""}
                        {row.variance}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">{naira(row.value)}</td>
                      <td className="py-2 text-right">{counts.canCorrect ? <CorrectCountButton id={row.id} counted={row.counted} item={row.item} /> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>
      </div>
    </div>
  )
}
