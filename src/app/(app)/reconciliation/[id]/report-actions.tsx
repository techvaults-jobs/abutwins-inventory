"use client"

import { FileSpreadsheet, Lock, Printer } from "lucide-react"
import { approveRequest, rejectRequest } from "@/app/actions/finance"
import { ActionForm } from "@/components/action-form"
import { Button } from "@/components/ui/button"
import { downloadTable } from "@/lib/download-table"

/**
 * Excel, CSV and Print for a count report. They open once the count is
 * approved: before that the figures are only a proposal, and a printed copy
 * of a count nobody has said yes to was being passed round as final.
 */
export function ReportExtract({ approved, filename, rows }: { approved: boolean; filename: string; rows: Array<Array<string | number>> }) {
  const locked = !approved
  const why = "Opens once a manager approves this count."
  return (
    <div className="flex flex-wrap items-center gap-2 print:hidden">
      {locked ? (
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <Lock className="h-3.5 w-3.5" aria-hidden /> {why}
        </span>
      ) : null}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={locked}
        title={locked ? why : undefined}
        onClick={() => downloadTable(rows, `${filename}.xlsx`, "xlsx")}
      >
        <FileSpreadsheet className="mr-1.5 h-4 w-4" aria-hidden /> Excel
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={locked}
        title={locked ? why : undefined}
        onClick={() => downloadTable(rows, `${filename}.csv`, "csv")}
      >
        CSV
      </Button>
      <Button type="button" size="sm" disabled={locked} title={locked ? why : undefined} onClick={() => window.print()}>
        <Printer className="mr-1.5 h-4 w-4" aria-hidden /> Print / Save PDF
      </Button>
    </div>
  )
}

/** Approve or reject from the report itself, after reading it. */
export function ReportDecision({ approvalId, net, items }: { approvalId: string; net: string; items: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-2 print:hidden">
      <ActionForm
        action={rejectRequest}
        submit="Reject"
        variant="outline"
        size="sm"
        buttonClassName=""
        successMessage="Count rejected. The shelf was not changed."
        confirmModal={{
          title: "Reject this stock count?",
          description: "Nothing on the shelf changes. The shop can count again.",
          tone: "danger",
          confirmLabel: "Reject count",
        }}
      >
        <input type="hidden" name="id" value={approvalId} />
      </ActionForm>
      <ActionForm
        action={approveRequest}
        submit="Approve count"
        size="sm"
        buttonClassName=""
        successMessage="Count approved. The shelf now matches the count, and the report can be printed."
        confirmModal={{
          title: "Approve this stock count?",
          description: `The shelf moves by the differences below. Net effect: ${net}.`,
          tone: "primary",
          impactItems: items,
          confirmLabel: "Approve count",
        }}
      >
        <input type="hidden" name="id" value={approvalId} />
      </ActionForm>
    </div>
  )
}
