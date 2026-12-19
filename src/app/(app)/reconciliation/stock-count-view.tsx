"use client"

import { useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { CheckCircle2, FileSpreadsheet, Loader2, Printer, Scale, Send, TrendingDown, TrendingUp } from "lucide-react"
import { toast } from "sonner"
import { startReconciliation } from "@/app/actions/finance"
import { DocumentLetterhead } from "@/components/document-letterhead"
import { FilterChips } from "@/components/filter-chips"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { StatCard, StatGrid, TableEmpty, TableShell, TonePill, Toolbar } from "@/components/shared"
import { LedgerStatement, type LedgerLine } from "@/components/ledger-statement"
import { TablePager, usePagedRows } from "@/components/table-pager"
import { downloadTable } from "@/lib/download-table"
import type { LetterheadBrand } from "@/lib/letterhead"
import { countByStockCategory, matchesStockCategory, STOCK_CATEGORY_FILTERS } from "@/lib/stock-categories"
import { formatCurrency, money } from "@/lib/utils"
import { useShopPick } from "@/hooks/use-shop-pick"

type Branch = { id: string; name: string; code?: string }
type StockItem = {
  id: string
  productId: string
  branchId: string
  quantity: number
  product: {
    id: string
    name: string
    sku: string
    /** Counted by IMEI or serial: each unit needs its number to be sold. */
    numbered?: boolean
    costPrice: number
    brand?: { name: string }
    category?: { name: string } | null
  }
  branch: { id: string; name: string; code: string }
}

export function StockCountView({
  branches,
  inventory,
  defaultBranchId,
  viewShop = null,
  brand,
  atCost = false,
}: {
  branches: Branch[]
  inventory: StockItem[]
  defaultBranchId?: string | null
  /** The shop the header narrowed the stock to, or null for every shop. */
  viewShop?: string | null
  /**
   * The CEO values the count at cost. Everyone else values it at sell price:
   * their "costPrice" fields already hold the selling price from the server.
   */
  atCost?: boolean
  brand: LetterheadBrand
}) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [notes, setNotes] = useState("")
  const [counts, setCounts] = useState<Record<string, number>>({})
  // The stock is loaded for the header's shop: picking another loads that shop's.
  const { shopId: branchId, pick: pickBranch, moving: movingShop } = useShopPick(
    defaultBranchId || branches[0]?.id || "",
    viewShop,
    () => setCounts({})
  )
  const [query, setQuery] = useState("")
  const [categoryFilter, setCategoryFilter] = useState("ALL")

  const shopRows = useMemo(() => inventory.filter((row) => row.branchId === branchId), [inventory, branchId])

  const categoryCounts = useMemo(
    () => countByStockCategory(shopRows.map((row) => ({ category: row.product.category?.name }))),
    [shopRows]
  )

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return shopRows.filter((row) => {
      if (!matchesStockCategory(row.product.category?.name, categoryFilter)) return false
      if (!needle) return true
      return [row.product.name, row.product.sku, row.product.brand?.name, row.product.category?.name]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle)
    })
  }, [shopRows, categoryFilter, query])

  const pager = usePagedRows(rows, `${branchId}|${categoryFilter}|${query}`)
  const selectedBranch = useMemo(() => branches.find((branch) => branch.id === branchId), [branches, branchId])

  /** What the system believes, until someone types over it. */
  function countFor(productId: string, systemQty: number) {
    return counts[productId] ?? systemQty
  }

  function setCount(productId: string, value: number) {
    setCounts((prev) => ({ ...prev, [productId]: Math.max(0, Math.floor(value) || 0) }))
  }

  /*
    The client's framing: "where the system says we have 10 products and we are
    seeing 11, that should be a gaining margin ... where the system says we are
    having 9 and we are counting 8, that is a losing margin."
  */
  const summarize = (list: StockItem[]) => {
    let systemQty = 0
    let countedQty = 0
    let systemValue = 0
    let countedValue = 0
    let gainedUnits = 0
    let lostUnits = 0
    let gainedValue = 0
    let lostValue = 0
    let gainedItems = 0
    let lostItems = 0

    for (const row of list) {
      const expected = row.quantity
      const counted = countFor(row.productId, expected)
      const cost = money(row.product.costPrice)
      const diff = counted - expected

      systemQty += expected
      countedQty += counted
      systemValue += expected * cost
      countedValue += counted * cost

      if (diff > 0) {
        gainedUnits += diff
        gainedValue += diff * cost
        gainedItems += 1
      } else if (diff < 0) {
        lostUnits += -diff
        lostValue += -diff * cost
        lostItems += 1
      }
    }

    return {
      systemQty,
      countedQty,
      systemValue,
      countedValue,
      gainedUnits,
      lostUnits,
      gainedValue,
      lostValue,
      gainedItems,
      lostItems,
      netValue: countedValue - systemValue,
      netUnits: countedQty - systemQty,
    }
  }
  // What is on screen (a category or a search), for the cards while counting.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const summary = useMemo(() => summarize(rows), [rows, counts])
  // The whole shop, which is what is sent: for the report preview.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shopSummary = useMemo(() => summarize(shopRows), [shopRows, counts])
  const filtered = rows.length !== shopRows.length
  const priceWord = atCost ? "cost" : "selling price"
  const signed = (value: number) => (value > 0.5 ? `+${formatCurrency(value)}` : value < -0.5 ? `−${formatCurrency(-value)}` : formatCurrency(0))
  const netWord = (value: number) => (value < -0.5 ? "Net stock shortage (−)" : value > 0.5 ? "Net stock excess (+)" : "Net stock shortage (−) or excess (+)")
  const previewLines: LedgerLine[] = [
    { kind: "subtotal", label: "System stock value", sub: `${shopRows.length} items on the system`, values: [shopSummary.systemQty.toLocaleString("en-NG"), shopSummary.systemValue] },
    {
      kind: "item",
      label: "Add: stock excess on count",
      sub: `${shopSummary.gainedItems} item${shopSummary.gainedItems === 1 ? "" : "s"}`,
      values: [`+${shopSummary.gainedUnits.toLocaleString("en-NG")}`, shopSummary.gainedValue],
      tone: shopSummary.gainedValue > 0.5 ? "good" : undefined,
    },
    {
      kind: "item",
      label: "Less: stock shortage on count",
      sub: `${shopSummary.lostItems} item${shopSummary.lostItems === 1 ? "" : "s"}`,
      values: [`−${shopSummary.lostUnits.toLocaleString("en-NG")}`, -shopSummary.lostValue],
      tone: shopSummary.lostValue > 0.5 ? "bad" : undefined,
    },
    {
      kind: "subtotal",
      label: netWord(shopSummary.netValue),
      values: [`${shopSummary.netUnits > 0 ? "+" : shopSummary.netUnits < 0 ? "−" : ""}${Math.abs(shopSummary.netUnits).toLocaleString("en-NG")}`, shopSummary.netValue],
      tone: shopSummary.netValue < -0.5 ? "bad" : shopSummary.netValue > 0.5 ? "good" : undefined,
    },
    { kind: "total", label: "Net stock value", sub: "Counted on the shelf", values: [shopSummary.countedQty.toLocaleString("en-NG"), shopSummary.countedValue] },
  ]

  function sheetRows() {
    return [
      [
        "Item name",
        "Item code",
        "Category",
        "Shop",
        atCost ? "Cost" : "Price",
        "System count",
        "Hand count",
        "Difference",
        "Difference value",
        "Match",
      ],
      ...rows.map((row) => {
        const expected = row.quantity
        const counted = countFor(row.productId, expected)
        const cost = money(row.product.costPrice)
        const diff = counted - expected
        return [
          row.product.name,
          row.product.sku,
          row.product.category?.name ?? "",
          row.branch.name,
          cost.toFixed(2),
          String(expected),
          String(counted),
          diff > 0 ? `+${diff}` : String(diff),
          (diff * cost).toFixed(2),
          diff > 0 ? "Extra" : diff < 0 ? "Short" : "Match",
        ]
      }),
      [],
      ["On the system", summary.systemValue.toFixed(2)],
      ["Counted on the shelf", summary.countedValue.toFixed(2)],
      ["Difference", summary.netValue.toFixed(2)],
    ]
  }

  const fileBase = `stock-count-${selectedBranch?.name?.replace(/\s+/g, "-").toLowerCase() ?? branchId}-${new Date()
    .toISOString()
    .slice(0, 10)}`

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)

    // Always send every item for this shop so a category filter cannot drop uncounted lines.
    const formData = new FormData()
    formData.set("branchId", branchId)
    formData.set("notes", notes.trim())
    for (const row of shopRows) formData.set(`count_${row.productId}`, String(countFor(row.productId, row.quantity)))

    try {
      const result = await startReconciliation(formData)
      setBusy(false)
      if (result && "error" in result && result.error) {
        toast.error(result.error)
        return
      }
      toast.success("This count is waiting for a manager to say yes.")
      router.refresh()
    } catch {
      setBusy(false)
      toast.error("Could not save this count. Try again.")
    }
  }

  return (
    <div className="space-y-5">
      <StatGrid className="print:hidden">
        <StatCard
          label="System stock value"
          value={formatCurrency(summary.systemValue)}
          hint={`${summary.systemQty.toLocaleString("en-NG")} units on the system${filtered ? " · on screen" : ""}`}
          icon={<Scale className="h-4 w-4" />}
          exact
        />
        <StatCard
          label="Excess counted value"
          value={signed(summary.gainedValue)}
          hint={`+${summary.gainedUnits.toLocaleString("en-NG")} units extra on the shelf`}
          icon={<TrendingUp className="h-4 w-4" />}
          tone={summary.gainedUnits > 0 ? "success" : "neutral"}
          exact
        />
        <StatCard
          label="Stock shortage value"
          value={signed(-summary.lostValue)}
          hint={`−${summary.lostUnits.toLocaleString("en-NG")} units short on the shelf`}
          icon={<TrendingDown className="h-4 w-4" />}
          tone={summary.lostUnits > 0 ? "danger" : "neutral"}
          exact
        />
        <StatCard
          label="Net stock value"
          value={formatCurrency(summary.countedValue)}
          hint={`${netWord(summary.netValue).replace(/ \(.*\)$/, "")}: ${signed(summary.netValue)}`}
          icon={<CheckCircle2 className="h-4 w-4" />}
          tone="primary"
          exact
        />
      </StatGrid>

      {/* Only on paper: the approver reads this instead of the screen. */}
      <div className="mb-6 hidden overflow-hidden border border-slate-200 print:block">
        <DocumentLetterhead
          brand={brand}
          documentKind="Stock count"
          documentTitle="Stock count"
          meta={[selectedBranch?.name || "", new Date().toLocaleDateString("en-NG", { timeZone: "Africa/Lagos" })]}
        />
        <div className="border-b px-6 py-3 text-sm">
          <p>
            Shop: <strong>{selectedBranch?.name}</strong> · Date:{" "}
            <strong>{new Date().toLocaleDateString("en-NG", { timeZone: "Africa/Lagos" })}</strong>
          </p>
          <p className="mt-1 text-xs">
            On the system: {formatCurrency(summary.systemValue)} · Counted: {formatCurrency(summary.countedValue)} ·
            Difference: {formatCurrency(summary.netValue)}
          </p>
          {notes.trim() ? <p className="mt-1 text-xs">Note: {notes.trim()}</p> : null}
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-5">
        <Toolbar className="justify-between print:hidden">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-sm">
              <span className="eyebrow shrink-0">Shop</span>
              <Select value={branchId} onChange={(event) => pickBranch(event.target.value)} disabled={busy || movingShop} className="h-9 w-52">
                {branches.map((branch) => (
                  <option key={branch.id} value={branch.id}>
                    {branch.name}
                  </option>
                ))}
              </Select>
            </label>
            <Input
              placeholder="Note for this count, or why a number is different"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              disabled={busy}
              className="h-9 min-w-[220px] flex-1"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => downloadTable(sheetRows(), `${fileBase}.csv`, "csv")}>
              <FileSpreadsheet className="mr-1.5 h-4 w-4" /> CSV
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => downloadTable(sheetRows(), `${fileBase}.xlsx`, "xlsx")}>
              <FileSpreadsheet className="mr-1.5 h-4 w-4" /> Excel
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => window.print()}>
              <Printer className="mr-1.5 h-4 w-4" /> Print / PDF
            </Button>
          </div>
        </Toolbar>

        <div className="print:hidden">
          <FilterChips
            label="Count by category"
            activeKey={categoryFilter}
            onSelect={setCategoryFilter}
            chips={STOCK_CATEGORY_FILTERS.filter((row) => row.key === "ALL" || (categoryCounts[row.key] ?? 0) > 0).map(
              (row) => ({
                key: row.key,
                label: row.label,
                count: categoryCounts[row.key] ?? 0,
              })
            )}
          />
        </div>

        <TableShell
          columns={[
            { label: "Item" },
            { label: "Category" },
            { label: atCost ? "Cost" : "Price", align: "right" },
            { label: "System count", align: "center" },
            { label: "Hand count", align: "center" },
            { label: "Difference", align: "center" },
            { label: "Difference value", align: "right" },
          ]}
          caption={
            <Input
              placeholder="Find an item, item code, category, or brand"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="h-9 max-w-xs"
              disabled={busy}
            />
          }
          footer={
            <TablePager
              page={pager.page}
              pageCount={pager.pageCount}
              pageSize={pager.pageSize}
              total={pager.total}
              start={pager.start}
              end={pager.end}
              onPageChange={pager.setPage}
              onPageSizeChange={pager.setPageSize}
              noun="inventory items"
            />
          }
        >
          {pager.pageRows.map((row) => {
            const expected = row.quantity
            const counted = countFor(row.productId, expected)
            const cost = money(row.product.costPrice)
            const diff = counted - expected
            const diffValue = diff * cost
            const categoryName = row.product.category?.name ?? "Not set"

            return (
              <tr key={row.id}>
                <td>
                  <p className="font-medium">{row.product.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {row.product.brand?.name ?? "Item"} · <span className="font-mono">{row.product.sku}</span>
                  </p>
                </td>
                <td className="text-sm text-muted-foreground">{categoryName}</td>
                <td className="text-right num">{formatCurrency(cost)}</td>
                <td className="text-center num font-semibold">{expected}</td>
                <td className="text-center">
                  <Input
                    type="number"
                    min={0}
                    value={counted}
                    onChange={(event) => setCount(row.productId, Number(event.target.value))}
                    disabled={busy}
                    aria-label={`Counted quantity for ${row.product.name}`}
                    className="mx-auto h-9 w-24 text-center font-semibold num"
                  />
                </td>
                <td className="text-center num font-semibold">
                  {diff > 0 ? (
                    <span className="text-success">+{diff}</span>
                  ) : diff < 0 ? (
                    <span className="text-danger">{diff}</span>
                  ) : (
                    <span className="text-muted-foreground">0</span>
                  )}
                  {diff > 0 && row.product.numbered ? (
                    <p className="mx-auto mt-1 max-w-40 text-[11px] font-normal leading-snug text-warning">
                      Sold by IMEI: after approval, record {diff === 1 ? "its IMEI" : "their IMEIs"} on Home, IMEI vs shop count, or the till cannot sell {diff === 1 ? "it" : "them"}.
                    </p>
                  ) : null}
                </td>
                <td className="text-right">
                  {diff > 0 ? (
                    <TonePill tone="success">Surplus +{formatCurrency(diffValue)}</TonePill>
                  ) : diff < 0 ? (
                    <TonePill tone="danger">Shrinkage -{formatCurrency(Math.abs(diffValue))}</TonePill>
                  ) : (
                    <span className="text-xs text-muted-foreground">Reconciled</span>
                  )}
                </td>
              </tr>
            )
          })}
          {rows.length === 0 ? <TableEmpty colSpan={7}>No inventory records recorded for this location.</TableEmpty> : null}
        </TableShell>

        {/* Only on paper: somewhere to sign. */}
        <div className="mt-12 hidden grid-cols-3 gap-8 border-t pt-8 print:grid">
          {["Audited by (Inventory Auditor)", "Reviewed by (Internal Controller)", "Authorized by (Branch / Managing Director)"].map((title) => (
            <div key={title} className="space-y-6">
              <p className="text-xs font-semibold uppercase">{title}</p>
              <div className="h-8 w-48 border-b border-black" />
              <p className="text-xs">Signature and date</p>
            </div>
          ))}
        </div>

        <LedgerStatement
          className="print:hidden"
          title="Count report"
          term="Preview before sending"
          description={`The whole of ${selectedBranch?.name ?? "this shop"}, every category, at ${priceWord}. This is the report the manager approves; once approved it can be printed and downloaded from Past stock counts.`}
          columns={[{ label: "Units" }, { label: "Value", split: true }]}
          lines={previewLines}
        />

        <div className="flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between print:hidden">
          <p className="text-sm">
            <span className="text-muted-foreground">{netWord(shopSummary.netValue)}: </span>
            <strong className={shopSummary.netValue > 0.5 ? "text-success" : shopSummary.netValue < -0.5 ? "text-danger" : ""}>{signed(shopSummary.netValue)}</strong>
          </p>

          <Button type="submit" size="lg" className="w-full sm:w-auto" disabled={busy || shopRows.length === 0}>
            {busy ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Sending this stock count
              </>
            ) : (
              <>
                <Send className="mr-2 h-4 w-4" /> Send stock count for approval
              </>
            )}
          </Button>
        </div>
      </form>
    </div>
  )
}
