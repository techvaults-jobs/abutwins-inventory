import { getAuditMonitor } from "@/app/actions/audit"
import { getBooksCheck } from "@/app/actions/books-check"
import { AuditExportButton } from "@/app/(app)/audit/export-button"
import { AuditLogRows } from "@/app/(app)/audit/log-rows"
import { PageHeader } from "@/components/shared"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { statusLabel } from "@/lib/status"
import { ROLE_LABELS } from "@/lib/roles"
import { getRedFlagReport, verifyWholeTrail } from "@/app/actions/audit-centre"
import { ActionForm } from "@/components/action-form"
import { formatCurrency } from "@/lib/utils"

const ACTIONS = ["LOGIN", "LOGOUT", "CREATE", "UPDATE", "DELETE", "APPROVE", "REJECT", "EXPORT", "IMPORT", "DENIED", "VIEW"]

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; action?: string; risk?: string; userId?: string; role?: string; result?: string; from?: string; to?: string; views?: string }>
}) {
  const filters = await searchParams
  const [data, books, flags] = await Promise.all([getAuditMonitor(filters), getBooksCheck(), getRedFlagReport({ window: "7" })])

  return (
    <div className="space-y-6">
      <PageHeader
        title="Who did what"
        description="Who did an important action, when, and what changed."
        actions={
          <div className="flex flex-wrap gap-2">
            <AuditExportButton filters={filters} />
          </div>
        }
      />


      <div className={`flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm ${data.integrity.ok ? "bg-success-soft text-success" : "bg-danger-soft text-danger"}`}>
        <p>
          {data.integrity.ok
            ? `Sealed trail intact: the newest ${data.integrity.checked.toLocaleString("en-NG")} records match their seals, so none was edited or removed.`
            : "A sealed record does not match its seal: something in the trail was edited or removed. Tell the main admin and the auditor."}
        </p>
        <ActionForm action={verifyWholeTrail} submit="Check the whole trail" pendingLabel="Checking every record" successMessage="Trail checked" variant="outline" size="sm" buttonClassName="" resetOnSuccess={false}>
          {null}
        </ActionForm>
      </div>

      {flags && flags.report.totals.count > 0 ? (
        <a href="/audit/red-flags?window=7" className="block rounded-xl border border-danger/25 bg-danger-soft/40 px-4 py-3 text-sm transition-colors hover:border-danger/50">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="font-medium text-danger">
              {flags.report.totals.count} red flag{flags.report.totals.count === 1 ? "" : "s"} in the last 7 days
              {flags.report.totals.high ? `, ${flags.report.totals.high} high` : ""}
            </p>
            <span className="text-primary">Open Red flags</span>
          </div>
          <ul className="mt-1.5 space-y-0.5 text-muted-foreground">
            {flags.report.flags.slice(0, 3).map((flag) => (
              <li key={flag.id} className="truncate">
                · {flag.title}
                {flag.amount != null && flag.amount > 0.5 ? ` (${formatCurrency(flag.amount)})` : ""}
              </li>
            ))}
          </ul>
        </a>
      ) : null}
      {books ? (
        <a
          href="/audit/books"
          className={`block rounded-xl px-4 py-3 text-sm ${books.openCount ? "bg-warning-soft text-warning" : "surface-card"}`}
        >
          <p className="font-medium">Check the books</p>
          <p className="mt-1">{books.verdict}</p>
          <p className="mt-1 text-primary">Open Check the books</p>
        </a>
      ) : null}

      <div className="grid grid-cols-2 gap-2 sm:gap-3 md:grid-cols-4 xl:grid-cols-4">
        <WatchCard href="/audit?role=SUPER_ADMIN" label="Main admin's work (7 days)" value={data.watch.mainAdmin} hot={data.watch.mainAdmin > 0} />
        <WatchCard href="/audit?action=DELETE" label="Removals (7 days)" value={data.watch.removals} hot={data.watch.removals > 0} />
        <WatchCard href="/audit?result=failed&action=LOGIN" label="Failed sign-ins (24 hours)" value={data.watch.failedLogins} hot={data.watch.failedLogins > 0} />
        <WatchCard href="/audit?risk=HIGH" label="High-risk work (24 hours)" value={data.watch.highRisk} hot={data.watch.highRisk > 0} />
        <WatchCard href="/audit?action=DENIED" label="Not allowed (24 hours)" value={data.watch.denied} hot={data.watch.denied > 0} />
        <WatchCard href="/audit?action=EXPORT" label="Downloads (7 days)" value={data.watch.exports} hot={data.watch.exports > 0} />
        <WatchCard href="/audit" label="Work after shop hours (7 days)" value={data.watch.afterHours} hot={data.watch.afterHours > 3} />
        <WatchCard href="/audit?action=VIEW&views=1" label="Screens opened (24 hours)" value={data.watch.screens} />
      </div>

      <form className="surface-card grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4 lg:items-end">
        <label className="text-sm sm:col-span-2">
          <span className="mb-1 block text-muted-foreground">Search</span>
          <Input name="q" defaultValue={filters.q} placeholder="Actor name, email, IMEI, or invoice #" />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">Action Type</span>
          <Select name="action" defaultValue={filters.action ?? ""}>
            <option value="">All actions</option>
            {ACTIONS.map((action) => (
              <option key={action} value={action}>{statusLabel(action)}</option>
            ))}
          </Select>
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">Risk Level</span>
          <Select name="risk" defaultValue={filters.risk ?? ""}>
            <option value="">All Risk Levels</option>
            <option value="HIGH">High Risk</option>
            <option value="MEDIUM">Medium Risk</option>
            <option value="LOW">Low Risk</option>
          </Select>
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">Actor / User</span>
          <Select name="userId" defaultValue={filters.userId ?? ""}>
            <option value="">All Users</option>
            {data.staff.map((person) => (
              <option key={person.id} value={person.id}>{person.name}</option>
            ))}
          </Select>
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">Job</span>
          <Select name="role" defaultValue={filters.role ?? ""}>
            <option value="">Every job</option>
            {Object.entries(ROLE_LABELS).map(([role, label]) => (
              <option key={role} value={role}>{label}</option>
            ))}
          </Select>
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">Result</span>
          <Select name="result" defaultValue={filters.result ?? ""}>
            <option value="">All Results</option>
            <option value="ok">Success</option>
            <option value="failed">Failed / Rejected</option>
          </Select>
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">Start Date</span>
          <Input name="from" type="date" defaultValue={filters.from} />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">End Date</span>
          <Input name="to" type="date" defaultValue={filters.to} />
        </label>
        <label className="flex items-center gap-2 text-sm sm:col-span-2 lg:col-span-3">
          <input type="checkbox" name="views" value="1" defaultChecked={filters.views === "1"} />
          Include screens opened and records read
        </label>
        <button type="submit" className="min-h-11 rounded-xl bg-primary px-4 text-sm font-medium text-primary-foreground sm:col-span-2 lg:col-span-1">
          Apply filter
        </button>
      </form>

      <div className="grid gap-4 xl:grid-cols-[1.4fr_0.6fr]">
        <div className="surface-card overflow-hidden">
          <div className="border-b border-border px-4 py-3">
            <h3 className="font-semibold">Event Log</h3>
            <p className="text-xs text-muted-foreground">Select any log entry to view client telemetry, payload differentials, and mutated records.</p>
          </div>
          <AuditLogRows
            resetKey={[filters.q, filters.action, filters.risk, filters.userId, filters.role, filters.result, filters.from, filters.to, filters.views].join("|")}
            logs={data.logs.map((log) => ({
              ...log,
              when: log.when,
            }))}
          />
        </div>
        <div className="surface-card p-5">
          <h3 className="mb-3 font-semibold">User Activity Distribution (7 Days)</h3>
          <div className="space-y-3 text-sm">
            {data.activity.map((row) => (
              <div key={row.name} className="flex items-center justify-between gap-3">
                <span>{row.name}</span>
                <span className="text-muted-foreground">
                  {row.count} events{row.high ? ` · ${row.high} high risk` : ""}
                </span>
              </div>
            ))}
            {data.activity.length === 0 ? <p className="text-muted-foreground">No user activity recorded for this period.</p> : null}
          </div>
        </div>
      </div>
    </div>
  )
}

function WatchCard({ href, label, value, hot }: { href: string; label: string; value: number; hot?: boolean }) {
  return (
    <a href={href} className={`surface-card p-4 ${hot ? "border-danger/30" : ""}`}>
      <p className="text-2xl font-semibold">{value}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </a>
  )
}
