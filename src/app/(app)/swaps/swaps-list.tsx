"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { completeSwap } from "@/app/actions/ops"
import { cancelSwap } from "@/app/actions/corrections"
import { CancelRecordCard } from "@/components/cancel-record-card"
import { ActionForm } from "@/components/action-form"
import { DifferenceSettle } from "@/components/difference-settle"
import { StatusBadge } from "@/components/shared"
import { DataTable, type DataColumn } from "@/components/data-table"
import { DayRangeFilter } from "@/components/day-range-filter"
import { Sheet, SheetContent } from "@/components/ui/sheet"
import { WorkflowSteps } from "@/components/workflow-steps"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { formatShopWhen, matchesDayRange } from "@/lib/lagos-day"
import { useUrlFilter } from "@/lib/use-url-filter"
import { formatCurrency } from "@/lib/utils"
import { shopConditionLabel } from "@/lib/conditions"

/** A named bank a Swap Deal's money can go through. */
export type SwapBank = { id: string; label: string; branchId: string }

type SwapRow = {
  id: string
  branchId: string
  swapNumber: string
  status: string
  tradeValue: number
  newProductPrice: number
  balanceAmount: number
  createdAt: Date
  approvedAt: Date | null
  completedAt: Date | null
  customer: { name: string }
  oldDeviceCondition: string
  oldImei: {
    imei1: string
    serialNumber?: string | null
    conditionNotes?: string | null
    product: { name: string; storage?: string | null; brand?: { name: string } | null }
  }
  newProduct: { name: string; storage?: string | null }
  newImei?: { imei1: string; serialNumber?: string | null } | null
  invoice: { id: string; invoiceNumber: string } | null
  startedBy: string | null
  approvedByName: string | null
  settledBy: string | null
  /** Money that moved on the swap's invoice: received from, or paid out to, the customer. */
  money: Array<{ direction: "in" | "out"; amount: number; channel: string; bank: string | null; reference: string | null }>
  /** May this person undo it (CEO, main admin)? */
  canCancel: boolean
}

/** "Received ₦530,000 into FAIRMONEY 2006327917 · ref TRF8812" */
function moneyLine(row: SwapRow["money"][number]) {
  const where = row.bank ? `${row.direction === "in" ? "into" : "out of"} ${row.bank}` : row.channel === "Cash" ? "in cash" : "by bank"
  return `${row.direction === "in" ? "Received" : "Paid out"} ${formatCurrency(row.amount)} ${where}${row.reference ? ` · ref ${row.reference}` : ""}`
}

function deviceLabel(row: { imei1: string; serialNumber?: string | null }) {
  if (row.serialNumber && row.serialNumber !== row.imei1) {
    return `${row.imei1} · serial ${row.serialNumber}`
  }
  return row.imei1
}

const SWAP_FILTERS = ["all", "PENDING", "APPROVED", "COMPLETED"] as const

export function SwapsList({
  swaps,
  banks = [],
  initialStatus,
}: {
  swaps: SwapRow[]
  banks?: SwapBank[]
  /** ?status= from the address bar, e.g. Home's link to approved swaps. */
  initialStatus?: string
}) {
  const [status, setStatus] = useUrlFilter(initialStatus, SWAP_FILTERS)

  const [range, setRange] = useState({ from: "", to: "" })
  // The period picks swaps by when they were finished (or started); the stage
  // counts then count inside it.
  const inRange = useMemo(
    () => swaps.filter((swap) => matchesDayRange(swap.completedAt ?? swap.approvedAt ?? swap.createdAt, range.from, range.to)),
    [swaps, range]
  )
  const filtered = useMemo(
    () => inRange.filter((swap) => (status === "all" ? true : swap.status === status)),
    [inRange, status]
  )

  const counts = useMemo(() => {
    const byStatus: Record<string, number> = { all: inRange.length }
    for (const swap of inRange) {
      byStatus[swap.status] = (byStatus[swap.status] ?? 0) + 1
    }
    return byStatus
  }, [inRange])

  const [open, setOpen] = useState<SwapRow | null>(null)
  const whenOf = (swap: SwapRow) => swap.completedAt ?? swap.approvedAt ?? swap.createdAt
  const oldName = (swap: SwapRow) =>
    [swap.oldImei.product.brand?.name, swap.oldImei.product.name, swap.oldImei.product.storage].filter(Boolean).join(" ")
  const newName = (swap: SwapRow) => [swap.newProduct.name, swap.newProduct.storage].filter(Boolean).join(" ")

  const columns: DataColumn<SwapRow>[] = [
    {
      id: "number",
      header: "Swap",
      sortValue: (swap) => swap.swapNumber,
      cell: (swap) => (
        <div>
          <span className="whitespace-nowrap font-medium text-primary">{swap.swapNumber}</span>
          <p className="text-xs text-muted-foreground">{swap.customer.name}</p>
        </div>
      ),
    },
    {
      id: "in",
      header: "Phone in",
      sortValue: oldName,
      cell: (swap) => (
        <div className="min-w-0">
          <p className="font-medium">{oldName(swap)}</p>
          <p className="text-xs text-muted-foreground">{formatCurrency(swap.tradeValue)}</p>
        </div>
      ),
    },
    {
      id: "out",
      header: "Phone out",
      hideBelow: "lg",
      sortValue: newName,
      cell: (swap) => (
        <div className="min-w-0">
          <p className="font-medium">{newName(swap)}</p>
          <p className="text-xs text-muted-foreground">{formatCurrency(swap.newProductPrice)}</p>
        </div>
      ),
    },
    {
      id: "balance",
      header: "Balance",
      align: "right",
      sortValue: (swap) => swap.balanceAmount,
      cell: (swap) => <SwapBalance balance={swap.balanceAmount} />,
    },
    {
      id: "status",
      header: "Status",
      sortValue: (swap) => swap.status,
      cell: (swap) => (
        <div className="whitespace-nowrap">
          <StatusBadge value={swap.status} />
          {swap.status === "APPROVED" ? <p className="mt-1 text-[11px] font-medium text-warning">Settle and invoice</p> : null}
          {swap.status === "PENDING" ? <p className="mt-1 text-[11px] font-medium text-warning">Put it through</p> : null}
          <p className="mt-1 text-[11px] text-muted-foreground">
            {swap.startedBy ? `by ${swap.startedBy}` : ""}
            {swap.approvedByName ? ` · approved by ${swap.approvedByName}` : ""}
          </p>
          {swap.money.map((row, index) => (
            <p key={index} className="text-[11px] text-muted-foreground">
              {moneyLine(row)}
            </p>
          ))}
        </div>
      ),
    },
    {
      id: "when",
      header: "When",
      hideBelow: "xl",
      sortValue: (swap) => new Date(whenOf(swap)).getTime(),
      cell: (swap) => <span className="whitespace-nowrap tabular-nums">{formatShopWhen(whenOf(swap))}</span>,
    },
  ]

  return (
    <div className="space-y-4">
      <WorkflowSteps
        activeKey={status}
        onSelect={setStatus}
        steps={[
          { key: "all", label: "All swaps", count: counts.all, hint: "Every trade-in" },
          { key: "PENDING", label: "Waiting", count: counts.PENDING ?? 0, hint: "From before, put through" },
          { key: "APPROVED", label: "Approved", count: counts.APPROVED ?? 0, hint: "Settle the balance" },
          { key: "COMPLETED", label: "Done", count: counts.COMPLETED ?? 0, hint: "Invoice closed" },
        ]}
      />

      <DataTable
        rows={filtered}
        columns={columns}
        rowKey={(swap) => swap.id}
        noun="swaps"
        filterKey={`${status}|${range.from}|${range.to}`}
        filters={<DayRangeFilter label="When it was done" from={range.from} to={range.to} onChange={setRange} />}
        onRowClick={setOpen}
        searchText={(swap) =>
          [
            swap.swapNumber,
            swap.customer.name,
            swap.oldImei.imei1,
            swap.oldImei.serialNumber,
            oldName(swap),
            newName(swap),
            swap.newImei?.imei1,
            swap.invoice?.invoiceNumber,
            swap.startedBy,
            swap.approvedByName,
            swap.settledBy,
            ...swap.money.flatMap((row) => [row.bank, row.reference]),
          ]
            .filter(Boolean)
            .join(" ")
        }
        searchPlaceholder="Search swap, invoice, customer, IMEI, bank, reference or staff"
        card={(swap) => ({
          title: swap.customer.name,
          subtitle: `${oldName(swap)} → ${newName(swap)}`,
          value: <SwapBalance balance={swap.balanceAmount} />,
          badge: <StatusBadge value={swap.status} />,
          meta: (
            <>
              <span>{swap.swapNumber}</span>
              <span>· {formatShopWhen(whenOf(swap))}</span>
              {swap.startedBy ? <span>· by {swap.startedBy}</span> : null}
              {swap.approvedByName ? <span>· approved by {swap.approvedByName}</span> : null}
              {swap.money[0]?.bank ? <span>· {swap.money[0].bank}</span> : null}
            </>
          ),
        })}
        empty={swaps.length === 0 ? "No swaps on the books yet." : "No swap matches this stage. Tap another step above."}
      />

      <Sheet open={Boolean(open)} onOpenChange={(value) => !value && setOpen(null)}>
        {open ? (
          <SheetContent title={open.swapNumber} description={`${open.customer.name} · ${formatShopWhen(whenOf(open))}`} className="sm:w-[520px]">
            <SwapDetail swap={open} banks={banks} onDone={() => setOpen(null)} />
          </SheetContent>
        ) : null}
      </Sheet>
    </div>
  )
}

function SwapBalance({ balance }: { balance: number }) {
  if (balance > 0) return <span className="font-semibold text-warning">They pay {formatCurrency(balance)}</span>
  if (balance < 0) return <span className="font-semibold text-info">We pay {formatCurrency(-balance)}</span>
  return <span className="text-muted-foreground">Even</span>
}

/** Cash, or a bank transfer through one of our named accounts (the swap's shop first). */
export function SwapPaymentFields({ banks, branchId, payingOut }: { banks: SwapBank[]; branchId: string; payingOut: boolean }) {
  const [method, setMethod] = useState("TRANSFER")
  const ordered = [...banks].sort((a, b) => Number(b.branchId === branchId) - Number(a.branchId === branchId))
  return (
    <>
      <Select name="method" value={method} onChange={(event) => setMethod(event.target.value)} aria-label="How">
        <option value="CASH">Cash</option>
        <option value="TRANSFER">Bank transfer</option>
      </Select>
      {method === "TRANSFER" ? (
        banks.length ? (
          <>
          <Input
            name="paymentReference"
            required
            autoComplete="off"
            placeholder="Payment reference (transfer description or POS code)"
            aria-label="Payment reference"
            className="font-mono sm:col-span-2"
          />
          <Select name="bankAccountId" required defaultValue="" aria-label="Bank account" className="sm:col-span-2">
            <option value="" disabled>
              {payingOut ? "Paid out of which bank account?" : "Received into which bank account?"}
            </option>
            {ordered.map((bank) => (
              <option key={bank.id} value={bank.id}>
                {bank.label}
              </option>
            ))}
          </Select>
          </>
        ) : (
          <p className="text-sm text-warning sm:col-span-2">
            No bank account is listed yet. Add one under Money in &amp; out, or settle this in cash.
          </p>
        )
      ) : null}
    </>
  )
}

function SwapDetail({ swap, banks, onDone }: { swap: SwapRow; banks: SwapBank[]; onDone: () => void }) {
  const receivable = Math.max(swap.balanceAmount, 0)
  const payable = Math.max(-swap.balanceAmount, 0)
  const givenOut = swap.newImei ? deviceLabel(swap.newImei) : swap.newProduct.name
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-2 rounded-xl bg-muted/60 p-3 text-center">
        <div>
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Phone in</p>
          <p className="font-semibold tabular-nums">{formatCurrency(swap.tradeValue)}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Phone out</p>
          <p className="font-semibold tabular-nums">{formatCurrency(swap.newProductPrice)}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Balance</p>
          <p className="text-sm"><SwapBalance balance={swap.balanceAmount} /></p>
        </div>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted-foreground">Status</dt>
        <dd><StatusBadge value={swap.status} /></dd>
        <dt className="text-muted-foreground">Customer brings</dt>
        <dd>
          <p className="font-medium">
            {[swap.oldImei.product.brand?.name, swap.oldImei.product.name, swap.oldImei.product.storage, shopConditionLabel(swap.oldDeviceCondition)]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <p className="font-mono text-xs text-muted-foreground">{deviceLabel(swap.oldImei)}</p>
          {swap.oldImei.conditionNotes ? <p className="text-xs text-muted-foreground">{swap.oldImei.conditionNotes}</p> : null}
        </dd>
        <dt className="text-muted-foreground">Takes</dt>
        <dd>
          <p className="font-medium">{[swap.newProduct.name, swap.newProduct.storage].filter(Boolean).join(" · ")}</p>
          <p className="font-mono text-xs text-muted-foreground">{givenOut}</p>
        </dd>
        <dt className="text-muted-foreground">Started by</dt>
        <dd>
          {swap.startedBy ?? "-"} <span className="text-xs text-muted-foreground">· {formatShopWhen(swap.createdAt)}</span>
        </dd>
        <dt className="text-muted-foreground">Approved by</dt>
        <dd>
          {swap.approvedByName ?? (swap.status === "PENDING" ? "Not put through yet" : "No approval needed")}
          {swap.approvedAt ? <span className="text-xs text-muted-foreground"> · {formatShopWhen(swap.approvedAt)}</span> : null}
        </dd>
        {swap.settledBy ? (
          <>
            <dt className="text-muted-foreground">Settled by</dt>
            <dd>
              {swap.settledBy}
              {swap.completedAt ? <span className="text-xs text-muted-foreground"> · {formatShopWhen(swap.completedAt)}</span> : null}
            </dd>
          </>
        ) : null}
        {swap.invoice ? (
          <>
            <dt className="text-muted-foreground">Invoice</dt>
            <dd>
              <Link href={`/sales/${swap.invoice.id}`} className="text-primary hover:underline">
                {swap.invoice.invoiceNumber}
              </Link>
            </dd>
            <dt className="text-muted-foreground">Money</dt>
            <dd>
              {swap.money.length ? (
                swap.money.map((row, index) => <p key={index}>{moneyLine(row)}</p>)
              ) : (
                <span className="text-muted-foreground">No money moved (even swap, or still owed by the customer)</span>
              )}
            </dd>
          </>
        ) : null}
      </dl>
      {swap.status === "PENDING" || swap.status === "APPROVED" ? (
        <div className="space-y-2 rounded-xl border border-border p-4">
          <p className="text-sm font-medium">
            {swap.status === "PENDING"
              ? "Saved before Swap Deals stopped needing approval. Put it through now: stock moves, and say what was paid. Anything unpaid goes on the customer's account."
              : receivable > 0
              ? "Stock has moved. Say what they paid and finish the invoice. Anything unpaid goes on their account."
              : payable > 0
                ? "Stock has moved. Say what was paid back and finish the invoice. Anything not paid back stays on their account."
                : "Stock has moved. Finish the invoice. No money either way."}
          </p>
          <ActionForm
            action={completeSwap}
            submit={swap.status === "PENDING" ? "Put it through & invoice" : receivable > 0 || payable > 0 ? "Settle & invoice" : "Finish invoice"}
            successMessage="Swap finished and invoiced."
            className="grid gap-2 sm:grid-cols-2"
            onSuccess={onDone}
          >
            <input type="hidden" name="id" value={swap.id} />
            <div className="space-y-3 sm:col-span-2">
              <DifferenceSettle
                balance={swap.balanceAmount}
                moneyFields={
                  <div className="grid gap-2 sm:grid-cols-2">
                    <SwapPaymentFields banks={banks} branchId={swap.branchId} payingOut={payable > 0} />
                  </div>
                }
              />
            </div>
          </ActionForm>
        </div>
      ) : null}
      {(swap.status === "APPROVED" || swap.status === "COMPLETED") && swap.canCancel ? (
        <CancelRecordCard
          bare
          action={cancelSwap}
          idName="id"
          id={swap.id}
          title="Cancel this Swap Deal"
          description="Typed by mistake: the wrong phone, the wrong values, or the deal fell through. Both phones and the money go back as before."
          submit="Cancel this Swap Deal"
          confirmTitle={`Cancel ${swap.swapNumber}?`}
          impact={[
            `${swap.newImei?.imei1 ?? "The shop phone"} comes back In shop.`,
            `${swap.oldImei.imei1} leaves the shelf: it goes back to ${swap.customer.name}.`,
            "Money taken on it comes off the till or the bank; money paid to the customer comes back in; their account is put back.",
          ]}
        />
      ) : null}
    </div>
  )
}
