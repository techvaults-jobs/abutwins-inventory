import Link from "next/link"
import { notFound } from "next/navigation"
import { getImeiDetail } from "@/app/actions/imei"
import { ImeiConditionForm } from "@/app/(app)/imei/condition-form"
import { ImeiShelfStateForm } from "@/app/(app)/imei/shelf-state-form"
import { PageHeader, StatusBadge } from "@/components/shared"
import { WorkflowSteps } from "@/components/workflow-steps"
import { cn, formatCurrency, formatDateTime, money } from "@/lib/utils"
import { statusLabel } from "@/lib/status"
import { phoneLookLabel } from "@/lib/phone-look"
import { formatRecordChange } from "@/lib/shop-speak"
import { warrantyState } from "@/lib/warranty"
import { canManageCatalog, canSeeCost } from "@/lib/rbac"
import { requireUser } from "@/lib/session"
import { unitIdentityKind, unitIdentityLabel } from "@/lib/unit-identity"
import { UnitIdentityForm } from "@/app/(app)/imei/identity-form"
import { MoveUnitsForm } from "@/components/move-units-form"
import { productSpecLine } from "@/lib/product-specs"
import { shopConditionLabel } from "@/lib/conditions"
import { normalizeStorage } from "@/lib/item-specs"
import { formatShopWhen } from "@/lib/lagos-day"
import { moneyIn, moneyOut, whereItIs, type Standing } from "@/lib/unit-standing"

const lifecycle = ["RECEIVED", "IN_STOCK", "TRANSFERRED", "WITH_DEALER", "SOLD", "RETURNED", "FAULTY", "RETURNED_TO_SUPPLIER", "REPAIRED", "SWAPPED", "DISPOSED"]

export default async function ImeiDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const [data, me] = await Promise.all([getImeiDetail(id), requireUser()])
  if (!data) notFound()
  const { record, logs } = data
  const canCorrectNumber = await canManageCatalog(me.role)
  const showCost = canSeeCost(me.role)
  const specs = productSpecLine(record.product)
  // Everything booked in about this phone, in one place, so an audit never
  // needs a second click to tell one iPhone 11 Pro from another.
  const details: Array<[string, string]> = [
    ["Item", record.product.name],
    ["Item code", record.product.sku],
    ["Brand", record.product.brand?.name ?? "-"],
    ["Category", record.product.category?.name ?? "-"],
    ["Storage", normalizeStorage(record.product.storage) || "-"],
    ["RAM", record.product.ram || "-"],
    ["Colour", record.product.color || "-"],
    ["Condition", shopConditionLabel(record.product.condition) || phoneLookLabel(record.product.condition) || "-"],
    ["How this phone looks", phoneLookLabel(record.cosmeticGrade) || "Not set yet"],
    ["Battery health", record.batteryHealth != null ? `${record.batteryHealth}%` : "-"],
    ["Shop", record.branch.name],
    ["Supplier", record.supplier?.name ?? "-"],
    ["Booked in", formatShopWhen(record.createdAt)],
    ["Selling price", formatCurrency(money(record.product.sellingPrice))],
    ...(showCost ? ([["Cost", formatCurrency(money(record.product.costPrice))]] as Array<[string, string]>) : []),
    ["Warranty", record.product.warrantyDays ? `${record.product.warrantyDays} days` : "None"],
  ]
  const identityKind = unitIdentityKind(record)
  const current = Math.max(0, lifecycle.indexOf(record.status))
  const swaps = [...record.swapsOld, ...record.swapsNew]
  const warranty = record.sale
    ? warrantyState(record.sale.saleDate, record.product.warrantyDays)
    : null
  const held = record.consignmentLines[0]?.consignment
  const facts = {
    status: record.status,
    shop: record.branch.name,
    customer: record.customer?.name ?? record.sale?.customer?.name ?? null,
    supplier: record.supplier?.name ?? null,
    dealer: held ? { name: held.customer.name, number: held.number } : null,
    sale: record.sale,
    purchase: record.purchase,
  }
  const standing: Array<[string, Standing]> = [
    ["Where it is", whereItIs(facts)],
    ["Money from the buyer", moneyIn(facts)],
  ]
  const owedOut = moneyOut(facts, showCost)
  if (owedOut) standing.push(["Money to the supplier", owedOut])

  return (
    <div className="space-y-6">
      <PageHeader
        title={record.imei1}
        description={`${unitIdentityLabel(identityKind)} · ${record.product.name}${specs ? ` · ${specs}` : ""} · ${record.branch.name}`}
      />
      <div className="surface-card p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">Phone details</h3>
          <Link href={`/products/activity/${record.productId}`} className="text-sm font-medium text-primary hover:underline">
            See everything that happened to this item
          </Link>
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3 lg:grid-cols-4">
          {details.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="break-words font-medium">{value}</dd>
            </div>
          ))}
        </dl>
        {record.conditionNotes ? <p className="mt-3 text-sm text-muted-foreground">{record.conditionNotes}</p> : null}
      </div>
      {/* Where the phone is and where its money stands are separate questions,
          so each gets its own answer instead of sharing one status word. */}
      <div className={cn("grid gap-px overflow-hidden rounded-xl border border-border bg-border", standing.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
        {standing.map(([title, row]) => (
          <div key={title} className="bg-card px-5 py-4">
            <p className="eyebrow">{title}</p>
            <p
              className={cn(
                "mt-1 font-semibold",
                row.tone === "success" && "text-success",
                row.tone === "warning" && "text-warning",
                row.tone === "danger" && "text-danger",
                row.tone === "info" && "text-info"
              )}
            >
              {row.label}
            </p>
            {row.detail ? <p className="mt-0.5 text-xs text-muted-foreground">{row.detail}</p> : null}
          </div>
        ))}
      </div>
      <WorkflowSteps steps={lifecycle.map(statusLabel)} current={current} />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
        <div className="surface-card p-5">
          <p className="text-sm text-muted-foreground">Status</p>
          <StatusBadge value={record.status} />
        </div>
        <div className="surface-card p-5">
          <p className="text-sm text-muted-foreground">Known by</p>
          <p className="font-medium">{unitIdentityLabel(identityKind)}</p>
          {identityKind === "IMEI" && record.imei2 ? (
            <p className="mt-1 font-mono text-xs text-muted-foreground">IMEI 2 {record.imei2}</p>
          ) : null}
        </div>
        <div className="surface-card p-5">
          <p className="text-sm text-muted-foreground">Serial</p>
          <p className="font-mono font-medium">{record.serialNumber ?? "-"}</p>
        </div>
        <div className="surface-card p-5">
          <p className="text-sm text-muted-foreground">Warranty</p>
          <p className="font-medium">{warranty ? warranty.label : "Not sold yet"}</p>
          {warranty ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {warranty.days} days from the sale date
              {warranty.active ? ` · ${warranty.daysLeft} days left` : ""}
            </p>
          ) : null}
        </div>
        <div className="surface-card p-5">
          <p className="text-sm text-muted-foreground">Owner</p>
          <p className="font-medium">
            {record.customer ? (
              <Link href={`/customers/${record.customer.id}`} className="text-primary">{record.customer.name}</Link>
            ) : record.supplier?.name ?? "Vault"}
          </p>
        </div>
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="surface-card p-5 text-sm">
          <h3 className="mb-3 font-semibold">Unit history</h3>
          <div className="space-y-3">
            {record.purchase ? (
              <p>
                Supplier bill{" "}
                <Link href={`/purchases/${record.purchase.id}`} className="font-medium text-primary">
                  {record.purchase.invoiceNumber}
                </Link>
              </p>
            ) : null}
            {record.sale ? (
              <p>
                Invoice{" "}
                <Link href={`/sales/${record.sale.id}`} className="font-medium text-primary">{record.sale.invoiceNumber}</Link>
                {record.sale.customer ? ` · ${record.sale.customer.name}` : ""}
                {` · ${record.sale.branch.name}`}
              </p>
            ) : (
              <p className="text-muted-foreground">This unit has not been sold yet.</p>
            )}
            {record.returns.map((row) => (
              <p key={row.id}>
                Return <Link href="/returns" className="text-primary">{row.returnNumber}</Link>
                {` · ${statusLabel(row.status)} · ${statusLabel(row.reason)} → ${statusLabel(row.outcome)}`}
                {row.refundAmount ? ` · ${formatCurrency(money(row.refundAmount))}` : ""}
              </p>
            ))}
            {record.repairs.map((row) => (
              <p key={row.id}>
                Repair <Link href="/repairs" className="text-primary">{row.repairNumber}</Link>
                {` · ${statusLabel(row.status)} · ${row.issue}`}
              </p>
            ))}
            {swaps.map((row) => (
              <p key={row.id}>
                Swap <Link href="/swaps" className="text-primary">{row.swapNumber}</Link>
                {` · ${statusLabel(row.status)} · ${row.customer.name} · ${row.newProduct.name}`}
              </p>
            ))}
            {record.notes ? <p className="text-muted-foreground">{record.notes}</p> : null}
            <div className="mt-4 space-y-2 border-t border-border pt-4">
              <p className="font-medium">How the phone looks</p>
              <p>{phoneLookLabel(record.cosmeticGrade) || "Not set yet"}</p>
              {record.conditionNotes ? <p className="text-muted-foreground">{record.conditionNotes}</p> : null}
              {record.photoData ? <img src={record.photoData} alt="How the phone looks" className="mt-2 h-48 w-full rounded-xl object-cover" /> : null}
            </div>
          </div>
        </div>
        <div className="surface-card p-5">
          <h3 className="mb-3 font-semibold">What happened to this phone</h3>
          <div className="space-y-3 text-sm">
            {logs.map((log) => {
              const change = formatRecordChange(log.newValue)
              return (
              <div key={log.id} className="border-b border-border/70 pb-2">
                <p className="font-medium">{statusLabel(log.action)} · {log.user?.name ?? "Unknown"}</p>
                <p className="text-xs text-muted-foreground">{formatDateTime(log.createdAt)}</p>
                {change ? <p className="text-sm text-muted-foreground">{change}</p> : null}
              </div>
              )
            })}
            {logs.length === 0 ? <p className="text-sm text-muted-foreground">Nothing has been written about this unit yet.</p> : null}
          </div>
        </div>
      </div>
      {canCorrectNumber ? (
        <div className="surface-card p-5">
          <h3 className="mb-1 font-semibold">Correct the IMEI or serial</h3>
          <p className="mb-3 text-sm text-muted-foreground">
            Fix a number typed wrong, or say this unit is known by its serial number and not an IMEI. Its sale,
            returns, repairs and swaps stay with it.
          </p>
          <UnitIdentityForm
            id={record.id}
            kind={identityKind}
            imei1={record.imei1}
            imei2={record.imei2}
            serialNumber={record.serialNumber}
          />
        </div>
      ) : null}
      {canCorrectNumber && ["IN_STOCK", "FAULTY", "DISPOSED", "RECEIVED"].includes(record.status) ? (
        <div className="surface-card p-5">
          <h3 className="mb-1 font-semibold">Booked under the wrong item?</h3>
          <p className="mb-3 text-sm text-muted-foreground">
            Move this phone to the item it really is (the right storage, colour or condition). It keeps its IMEI, and the
            shelf counts follow it. {record.status === "DISPOSED" ? "It was written off: tick the box to put it back in the shop." : ""}
          </p>
          <MoveUnitsForm
            presetCodes={[record.imei1]}
            source={{
              id: record.product.id,
              name: record.product.name,
              storage: record.product.storage,
              ram: record.product.ram,
              color: record.product.color,
              condition: record.product.condition,
            }}
          />
        </div>
      ) : null}
      <div className="surface-card p-5">
        <h3 className="mb-3 font-semibold">Good (sellable) or Damaged</h3>
        <ImeiShelfStateForm id={record.id} status={record.status} />
      </div>
      <div className="surface-card p-5">
        <h3 className="mb-3 font-semibold">Change how it looks and the photo</h3>
        <ImeiConditionForm
          id={record.id}
          cosmeticGrade={record.cosmeticGrade}
          conditionNotes={record.conditionNotes}
          photoData={record.photoData}
          status={record.status}
        />
      </div>
    </div>
  )
}
