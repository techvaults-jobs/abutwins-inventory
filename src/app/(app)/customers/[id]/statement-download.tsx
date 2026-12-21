"use client"

import { useState } from "react"
import { FileDown, FileSpreadsheet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { statementPdf, statementRows, type StatementData } from "@/lib/customer-statement-paper"
import { downloadTable } from "@/lib/download-table"
import { loadLogoDataUrl } from "@/lib/pdf-letterhead"

export type { StatementData }

/**
 * A customer's statement to send them: the same period, lines and invoices as
 * the page, as a PDF on the shop's letterhead or an Excel sheet (client, 21
 * Dec 2026: "so we can send each customer's status when need be").
 */
export function StatementDownload({ data }: { data: StatementData }) {
  const [busy, setBusy] = useState(false)
  const base = `statement-${data.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${data.period.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`

  async function pdf() {
    setBusy(true)
    try {
      statementPdf(data, await loadLogoDataUrl(data.brand.logoSrc)).save(`${base}.pdf`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex shrink-0 items-center gap-1.5 print:hidden">
      <Button type="button" size="sm" onClick={pdf} disabled={busy}>
        <FileDown className="mr-1.5 h-4 w-4" aria-hidden /> {busy ? "Getting the PDF ready" : "Statement PDF"}
      </Button>
      <Button type="button" size="sm" variant="outline" onClick={() => void downloadTable(statementRows(data), `${base}.xlsx`, "xlsx")}>
        <FileSpreadsheet className="mr-1.5 h-4 w-4" aria-hidden /> Excel
      </Button>
    </div>
  )
}
