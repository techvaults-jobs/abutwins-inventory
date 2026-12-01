import { PageHeader } from "@/components/shared"
import { PrintButton } from "@/components/print-button"
import { BALANCE_SHEET_GUIDE } from "@/lib/balance-sheet-guide"

export default function BalanceSheetGuidePage() {
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader
        title="How to read the balance sheet"
        backHref="/accounts/balance-sheet"
        description="Each line in plain words with its accounting name, how the sheet adds up, and how to put an error right."
        actions={<PrintButton label="Print / Save PDF" />}
      />
      <nav className="surface-card p-4 text-sm print:hidden" aria-label="On this page">
        <ol className="grid gap-1 sm:grid-cols-2">
          {BALANCE_SHEET_GUIDE.map((section, index) => (
            <li key={section.id}>
              <a href={`#${section.id}`} className="text-primary hover:underline">
                {index + 1}. {section.title}
              </a>
            </li>
          ))}
        </ol>
      </nav>
      {BALANCE_SHEET_GUIDE.map((section, index) => (
        <section key={section.id} id={section.id} className="surface-card scroll-mt-20 space-y-3 p-5 print:break-inside-avoid">
          <h2 className="text-base font-semibold">
            {index + 1}. {section.title}
            {section.term ? <span className="ml-2 text-xs font-normal uppercase tracking-wide text-muted-foreground">{section.term}</span> : null}
          </h2>
          {section.body.map((paragraph) => (
            <p key={paragraph.slice(0, 40)} className="text-sm leading-relaxed text-muted-foreground">
              {paragraph}
            </p>
          ))}
          {section.steps ? (
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
              {section.steps.map((step) => (
                <li key={step.slice(0, 40)}>{step}</li>
              ))}
            </ul>
          ) : null}
          {section.table ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    {section.table.head.map((head) => (
                      <th key={head} className="py-2 pr-3 font-medium">
                        {head}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {section.table.rows.map((row) => (
                    <tr key={row[0]} className="border-b border-border/50 align-top">
                      {row.map((cell, cellIndex) => (
                        <td key={cellIndex} className={cellIndex === 0 ? "py-2 pr-3 font-medium" : "py-2 pr-3 text-muted-foreground"}>
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ))}
    </div>
  )
}
