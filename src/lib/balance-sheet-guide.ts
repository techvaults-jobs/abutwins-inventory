/**
 * "How to read the balance sheet": the guide the CEO and the main admin
 * asked for, in plain words with the accounting term beside each one. The
 * same text is shown at /help/balance-sheet and printed to the PDF handout,
 * so the two never drift apart.
 */

export type GuideTable = { head: string[]; rows: string[][] }
export type GuideSection = { id: string; title: string; term?: string; body: string[]; table?: GuideTable; steps?: string[] }

export const BALANCE_SHEET_GUIDE: GuideSection[] = [
  {
    id: "what",
    title: "What the balance sheet is",
    term: "Statement of financial position",
    body: [
      "The balance sheet is a picture of the business on one day: everything it owns, everything it owes, and what is left over for the owner. Profit & loss tells you what happened over a period (a month, a year); the balance sheet tells you where things stand at the end of it.",
      "It always rests on one rule, the accounting equation: Assets = Liabilities + Owner's equity. Every naira the business holds was either borrowed from someone (a liability) or belongs to the owner (equity). That is why the two sides must always come to the same total.",
    ],
  },
  {
    id: "assets",
    title: "Assets: what we own",
    term: "Current assets",
    body: ["Each line comes straight from the screen that keeps it, so the balance sheet can never disagree with the shops' own figures. Click a line on the sheet to open the records behind it."],
    table: {
      head: ["Line on the sheet", "Accounting term", "Where it comes from"],
      rows: [
        ["Cash in the tills", "Cash on hand", "Opening cash + cash sales + cash collected − approved shop bills − cash pay-outs − cash moved to the bank (Money in & out)"],
        ["Money in the bank", "Cash at bank", "Opening balances + transfers and POS received + cash paid in − supplier payments − refunds by bank, per named account"],
        ["Customers owe us", "Trade receivables (debtors)", "Credit sales not yet paid, after returns; plus debts carried in from before the software"],
        ["Suppliers owe us", "Supplier credit / prepayments", "Goods sent back for credit, or bills paid for more than they came to"],
        ["Stock on the shelf, at cost", "Inventory", "Every piece on every shelf × what it costs us (never the selling price)"],
        ["Stock on the road between shops", "Goods in transit", "Only on older transfers that took stock off the sending shelf before the other shop accepted. Still the sending shop's"],
      ],
    },
  },
  {
    id: "liabilities",
    title: "Liabilities: what we owe",
    term: "Current liabilities",
    body: ["Money the business must still pay out, or goods it must still hand over."],
    table: {
      head: ["Line on the sheet", "Accounting term", "Where it comes from"],
      rows: [
        ["We owe suppliers", "Trade payables (creditors)", "Supplier bills not yet paid in full. Opening stock is never counted as owed."],
        ["Credit notes customers can still spend", "Customer credit (deferred revenue)", "Store credit given on returns that the customer has not used yet"],
      ],
    },
  },
  {
    id: "equity",
    title: "Owner's equity: the owner's share",
    term: "Capital and reserves",
    body: [
      "Equity is what would be left for the owner if every asset were turned into money and every liability paid. On this sheet it is built from the records, line by line, so you can see where it came from:",
    ],
    table: {
      head: ["Line on the sheet", "Accounting term", "What it means"],
      rows: [
        ["Capital the business started with", "Opening capital", "What the shops held on the day the software started: opening cash, opening bank balances, opening stock at cost, and debts customers already owed"],
        ["Profit kept since the start", "Retained earnings", "Every sale less what the goods cost, less approved shop bills, from the start to the day of the sheet"],
        ["Stock found less stock missing on counts", "Inventory gains and losses", "Approved stock counts, at cost. A missing phone is a loss to the owner; a found one is a gain"],
        ["Stock received from other shops less stock sent", "Inter-branch transfers", "Accepted shop-to-shop transfers, at cost. The sending shop's stock goes down and the receiving shop's goes up by the same amount. Across every shop it comes to zero"],
        ["Owner's money put in less taken out", "Capital introduced less drawings", "Money the owner put into a till or bank from outside, or took out for themselves, posted as an adjusting entry"],
        ["Corrections posted", "Prior-period adjustments", "Errors that could not be fixed at their source, each posted by the System Administrator with a reason"],
        ["Not explained yet", "Suspense / unreconciled difference", "The part of what the business holds that its records cannot explain. See below."],
      ],
    },
  },
  {
    id: "unexplained",
    title: "\"Not explained yet\": the most important line",
    term: "Suspense account",
    body: [
      "Assets − Liabilities is what the business actually holds. The equity lines above it are what the records say it should hold. If every sale, bill, payment and count were recorded exactly, the two would be the same and \"Not explained yet\" would be zero.",
      "When it is not zero, the difference is shown on its own line rather than hidden inside another figure. It is not a profit and not a loss: it is records that are missing or typed wrong. Accountants call this a suspense balance, and the job at month end is to clear it.",
      "A minus figure means the business holds less than its records say. The usual causes are a supplier bill typed too high (an extra zero), money paid out that was never recorded coming in (the owner's own money used to pay a supplier), or stock billed that never reached the shelf.",
      "A plus figure means the business holds more than its records say: money put in by the owner and not recorded, or stock on the shelf with no supplier bill or opening record behind it.",
    ],
  },
  {
    id: "checks",
    title: "The two checks: where the difference sits",
    term: "Stock roll-forward and unrecorded movements",
    body: [
      "Below the sheet, two checks split \"Not explained yet\" into the part that sits in the stock and the part that sits in the money.",
      "Check 1, the stock: opening stock + goods bought on supplier bills − cost of the goods sold ± counts ± stock moved between shops gives the stock the papers explain. Set against the stock actually on the shelf, the gap is stock with a paper problem: a bill typed wrong, goods billed that never arrived, or goods on the shelf with no bill.",
      "Check 2, the money: whatever is left of the difference once the stock gap is taken out. It sits in the tills, the banks or what is owed: the owner's own money in or out, a payment recorded twice, or a cost paid and never entered.",
    ],
  },
  {
    id: "transfers",
    title: "Stock moved between shops",
    term: "Inter-branch transfers",
    body: [
      "A shop-to-shop transfer moves value only when the receiving shop accepts it. At that moment the sending shop's stock goes down by what the goods cost, and the receiving shop's goes up by the same amount. A transfer that is still waiting, or was rejected, moves nothing: the goods are still the sending shop's.",
      "Looking at one shop, the sheet shows \"Stock received from other shops less stock sent\" in the owner's equity, so a shop that sent stock away is not shown as having lost it. Looking at every shop, what one shop sent another received, so the line comes to zero.",
      "Under the sheet, \"Stock in each shop\" lists every shop with what it received, what it sent, and the stock it holds, so you can see each branch's share of the stock and how transfers moved it. If only part of a transfer is accepted, only that part moves; the rest stays with the sending shop.",
    ],
  },
  {
    id: "found",
    title: "Records that look typed wrong",
    body: [
      "The system compares every record with the rest of the books and lists the ones most likely behind the difference, largest first, each with a button that opens it and a line saying how to fix it:",
    ],
    table: {
      head: ["What it finds", "Why it matters", "How to fix"],
      rows: [
        ["A supplier bill line far from what the item costs (4× or more)", "Usually an extra or missing zero. The bill, the stock papers and anything paid on it are all wrong by the same amount", "Open the bill → Correct cost. If the wrong total was also paid, check the bank statement, Undo payment, and pay the right figure"],
        ["A bill paid well past what it comes to", "Either the supplier really was overpaid (they owe us), or the payment was typed wrong", "Check the bank statement. Leave it, or Undo payment and pay the right figure"],
        ["A sale whose cost is several times its price", "Profit reads too low on that sale", "Correct the cost on the supplier bill it came from; the sale is fixed with it"],
        ["The biggest stock count differences", "Counts move profit and equity", "If the count was wrong, correct it on Corrections"],
      ],
    },
  },
  {
    id: "fix",
    title: "How to put an error right",
    term: "Correcting entries",
    body: [
      "Always fix a record at its source first: the wrong bill, sale, payment or count. Every screen and the accounts move together, and Who did what keeps the old figure and the reason. Accounts → Corrections lists every correction tool, where it is, and who may use it.",
      "Only when there is no record to fix, post an adjusting entry on Corrections. These are for the System Administrator, always with a date and the proof in the reason:",
    ],
    steps: [
      "Owner's money put in (capital introduced): the owner paid in from outside, for example paid a supplier from a personal account. Cash or bank goes up, and so does equity.",
      "Owner's money taken out (drawings): the owner took money for themselves. Cash or bank goes down, and so does equity.",
      "Correction to the books (prior-period adjustment): no money moves. It names part of \"Not explained yet\" once the records have been checked and nothing else can be fixed. Use it last, and say exactly what was checked.",
      "A posted entry is never edited. If it is wrong, reverse it (it stays on the list, crossed out) and post the right one.",
    ],
  },
  {
    id: "dates",
    title: "Looking at a past day",
    body: [
      "Pick any day with the date picker (or the month-end buttons) to see the balance sheet as it stood at the close of that day. It is worked back from today's records: every sale, payment, bill, stock move and count after that day is taken off. Stock is valued at each item's cost today. A record typed in later with an earlier date is counted on the day it was typed.",
    ],
  },
  {
    id: "month-end",
    title: "Month end: who does what",
    steps: [
      "Every day, the shops sell, take payments, ask for shop bills and close the day. Nothing is typed twice.",
      "At month end, the Accountant opens the balance sheet, works through \"Records that look typed wrong\" until \"Not explained yet\" is as small as it can be, approves waiting bills, and closes the books.",
      "The Internal Auditor matches the close against the bank statements, the till counts and the stock count, then signs it off. The person who closed cannot sign off their own close. A signed-off close is final.",
    ],
    body: [],
  },
  {
    id: "words",
    title: "The words, side by side",
    body: [],
    table: {
      head: ["On the screen", "Accounting term"],
      rows: [
        ["What we own", "Assets"],
        ["What we owe", "Liabilities"],
        ["The owner's share", "Owner's equity / net worth"],
        ["Customers owe us", "Receivables / debtors"],
        ["We owe suppliers", "Payables / creditors"],
        ["Stock at cost", "Inventory"],
        ["Cost of the goods sold", "Cost of sales (COGS)"],
        ["Profit kept since the start", "Retained earnings"],
        ["Not explained yet", "Suspense / unreconciled difference"],
        ["Adjusting entry", "Journal entry"],
        ["Closing the books", "Month-end close"],
      ],
    },
  },
]
