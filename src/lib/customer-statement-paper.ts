import { jsPDF } from "jspdf"
import { formatPdfMoney } from "@/lib/books-pack"
import { formatLagosStamp } from "@/lib/lagos-day"
import type { LetterheadBrand } from "@/lib/letterhead"
import { drawPdfLetterhead, drawPdfPaperFooter } from "@/lib/pdf-letterhead"
import { formatDate } from "@/lib/utils"

export type StatementData = {
  brand: LetterheadBrand
  name: string
  phone: string
  shop: string
  /** "All time" or the period picked on the page. */
  period: string
  /** Brought forward for a period; null for All time. */
  broughtForward: number | null
  /** At the end of the period, or the balance now for All time. */
  closing: number
  summary: Array<{ label: string; value: number }>
  /** Oldest first, as a statement reads. */
  lines: Array<{ at: string; tag: string; description: string; reference: string; amount: number; balance: number }>
  invoices: Array<{ number: string; at: string; total: number; returned: number; state: string }>
}

const INK: [number, number, number] = [15, 23, 42]
const MUTED: [number, number, number] = [100, 116, 139]
const PAPER: [number, number, number] = [248, 250, 252]
const NAVY: [number, number, number] = [0, 27, 206]

/** The PDF's built-in font has no naira sign or long minus: write them plainly. */
const plain = (text: string) => text.replace(/₦\s?/g, "NGN ").replace(/[−–—]/g, "-").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')

function standing(balance: number) {
  if (balance > 0.005) return "They owe us"
  if (balance < -0.005) return "We owe them (credit on their account)"
  return "Nothing owed either way"
}

/** A customer's statement on the shop's letterhead. `mark` is the logo as a data URL. */
export function statementPdf(data: StatementData, mark?: string) {
  const doc = new jsPDF({ unit: "mm", format: "a4" })
  const pageH = 297
  const left = 12
  const right = 198
  const width = right - left
  let y = 0
  let page = 1
  // The column heads of the table being drawn, repeated when it runs onto a new page.
  let tableHeads: Array<[string, number, "left" | "right"]> | null = null

  const letterhead = (full: boolean) => {
    y = drawPdfLetterhead(doc, data.brand, {
      title: "Customer statement",
      subtitle: data.period,
      meta: full ? [plain(`${data.name} · ${data.phone}`), plain(data.shop), `Prepared ${formatLagosStamp(new Date())} (Lagos)`] : undefined,
      logo: mark,
      full,
    })
  }
  const ensure = (space: number) => {
    if (y + space < pageH - 16) return
    drawPdfPaperFooter(doc, data.brand, page)
    doc.addPage()
    page += 1
    letterhead(false)
    if (tableHeads) heads(tableHeads)
  }
  const section = (title: string) => {
    tableHeads = null
    ensure(14)
    doc.setFillColor(...NAVY)
    doc.rect(left, y, width, 6.5, "F")
    doc.setTextColor(255, 255, 255)
    doc.setFont("helvetica", "bold")
    doc.setFontSize(8)
    doc.text(title.toUpperCase(), left + 2, y + 4.4)
    y += 10
  }
  function heads(cols: Array<[string, number, "left" | "right"]>) {
    tableHeads = cols
    doc.setTextColor(...MUTED)
    doc.setFont("helvetica", "bold")
    doc.setFontSize(7)
    for (const [label, x, align] of cols) doc.text(label, x, y, { align })
    y += 5
  }

  letterhead(true)

  // What they owe, first: the line a customer reads before anything else.
  doc.setFillColor(232, 237, 255)
  doc.roundedRect(left, y, width, 15, 1.5, 1.5, "F")
  doc.setTextColor(...MUTED)
  doc.setFont("helvetica", "bold")
  doc.setFontSize(7)
  doc.text(data.broughtForward === null ? "BALANCE NOW" : "BALANCE AT THE END OF THE PERIOD", left + 3, y + 5)
  doc.setTextColor(...NAVY)
  doc.setFontSize(13)
  doc.text(formatPdfMoney(data.closing), left + 3, y + 11.5)
  doc.setTextColor(...INK)
  doc.setFontSize(9)
  doc.text(standing(data.closing), right - 3, y + 9, { align: "right" })
  y += 20

  section("The account in short")
  data.summary.forEach((row, index) => {
    ensure(7)
    if (index % 2) {
      doc.setFillColor(...PAPER)
      doc.rect(left, y - 3.6, width, 6, "F")
    }
    doc.setTextColor(...INK)
    doc.setFont("helvetica", "normal")
    doc.setFontSize(8)
    doc.text(plain(row.label), left + 1, y)
    doc.text(formatPdfMoney(row.value), right - 1, y, { align: "right" })
    y += 6
  })
  ensure(8)
  doc.setDrawColor(...NAVY)
  doc.line(left, y - 3, right, y - 3)
  doc.setFont("helvetica", "bold")
  doc.text(data.broughtForward === null ? "Balance now" : "At the end of the period", left + 1, y + 1)
  doc.text(formatPdfMoney(data.closing), right - 1, y + 1, { align: "right" })
  y += 9

  section("Money history")
  const cols: Array<[string, number, "left" | "right"]> = [
    ["Date", left + 1, "left"],
    ["Details", left + 24, "left"],
    ["Amount", left + 150, "right"],
    ["Balance", right - 1, "right"],
  ]
  heads(cols)
  if (data.broughtForward !== null) {
    doc.setTextColor(...INK)
    doc.setFont("helvetica", "bold")
    doc.setFontSize(8)
    doc.text("Brought forward", left + 24, y)
    doc.text(formatPdfMoney(data.broughtForward), right - 1, y, { align: "right" })
    y += 6
  }
  if (!data.lines.length) {
    doc.setFont("helvetica", "normal")
    doc.setTextColor(...MUTED)
    doc.text("No money lines in this period.", left + 1, y)
    y += 6
  }
  data.lines.forEach((line, index) => {
    doc.setFontSize(8)
    const details = doc.splitTextToSize(plain(`${line.tag}: ${line.description}`), 100) as string[]
    const tall = details.length * 3.6 + 4
    ensure(tall + 2)
    if (index % 2) {
      doc.setFillColor(...PAPER)
      doc.rect(left, y - 3.6, width, tall + 0.4, "F")
    }
    doc.setTextColor(...INK)
    doc.setFont("helvetica", "normal")
    doc.text(formatDate(line.at), left + 1, y)
    doc.text(details, left + 24, y)
    doc.setTextColor(...MUTED)
    doc.setFontSize(6.5)
    doc.text(line.reference, left + 24, y + details.length * 3.6)
    doc.setTextColor(...INK)
    doc.setFontSize(8)
    doc.text(formatPdfMoney(line.amount), left + 150, y, { align: "right" })
    doc.setFont("helvetica", "bold")
    doc.text(formatPdfMoney(line.balance), right - 1, y, { align: "right" })
    y += tall + 1
  })

  section("Purchases")
  heads([
    ["Invoice", left + 1, "left"],
    ["Date", left + 52, "left"],
    ["Total", left + 112, "right"],
    ["Returned", left + 142, "right"],
    ["Where it stands", right - 1, "right"],
  ])
  if (!data.invoices.length) {
    doc.setFont("helvetica", "normal")
    doc.setTextColor(...MUTED)
    doc.setFontSize(8)
    doc.text("No purchases in this period.", left + 1, y)
    y += 6
  }
  data.invoices.forEach((invoice, index) => {
    ensure(7)
    if (index % 2) {
      doc.setFillColor(...PAPER)
      doc.rect(left, y - 3.6, width, 6, "F")
    }
    doc.setTextColor(...INK)
    doc.setFont("helvetica", "normal")
    doc.setFontSize(8)
    doc.text(invoice.number, left + 1, y)
    doc.text(formatDate(invoice.at), left + 52, y)
    doc.text(formatPdfMoney(invoice.total), left + 112, y, { align: "right" })
    doc.text(invoice.returned > 0.005 ? formatPdfMoney(invoice.returned) : "-", left + 142, y, { align: "right" })
    doc.text(invoice.state, right - 1, y, { align: "right" })
    y += 6
  })

  ensure(16)
  y += 4
  doc.setFont("helvetica", "normal")
  doc.setFontSize(7)
  doc.setTextColor(...MUTED)
  doc.text(
    doc.splitTextToSize(
      "No sign means you owe us; a minus means we owe you (credit you can spend with us). Please call us if anything here does not match your records.",
      width
    ) as string[],
    left,
    y
  )

  drawPdfPaperFooter(doc, data.brand, page)
  return doc
}

/** The same statement as rows for Excel. */
export function statementRows(data: StatementData) {
  const rows: Array<Array<string | number>> = [
    [`Customer statement: ${data.name}`],
    ["Phone", data.phone],
    ["Shop", data.shop],
    ["Period", data.period],
    ["Prepared", `${formatLagosStamp(new Date())} (Lagos)`],
    [],
    ["The account in short", "Amount (NGN)"],
    ...data.summary.map((row) => [row.label, Math.round(row.value * 100) / 100]),
    [data.broughtForward === null ? "Balance now" : "At the end of the period", Math.round(data.closing * 100) / 100],
    [standing(data.closing)],
    [],
    ["Money history"],
    ["Date", "Kind", "Details", "Reference", "Amount (NGN)", "Balance (NGN)"],
    ...(data.broughtForward !== null ? [["", "Brought forward", "", "", "", data.broughtForward]] : []),
    ...data.lines.map((line) => [formatDate(line.at), line.tag, line.description, line.reference, line.amount, line.balance]),
    [],
    ["Purchases"],
    ["Invoice", "Date", "Total (NGN)", "Returned (NGN)", "Where it stands"],
    ...data.invoices.map((invoice) => [invoice.number, formatDate(invoice.at), invoice.total, invoice.returned, invoice.state]),
    [],
    ["No sign means they owe us; a minus means we owe them."],
  ]
  return rows
}
