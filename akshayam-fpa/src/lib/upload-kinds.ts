import type { UploadKindInfo } from "@/components/UploadForm";

/**
 * The catalogue of reports the app accepts.
 *
 * Kept here rather than beside the upload form because two screens need it and
 * they must not drift: the Upload tab describes each report to whoever is about
 * to send one, and the Download tab names the same report against the file that
 * was sent. A kind whose title differed between the two would read as two
 * different things.
 */
export const UPLOAD_KINDS: Omit<UploadKindInfo, "lastUpload">[] = [
  {
    kind: "gl",
    title: "General Ledger",
    zohoPath: "Reports → Accountant → General Ledger",
    blurb:
      "The backbone of the whole dashboard. Every P&L, balance sheet and cash flow figure is derived from this one file, and each number stays clickable back to the transactions behind it. Export the full financial year; re-uploading a period simply replaces it.",
    cadence: "Monthly",
    needsAsOf: false,
  },
  {
    kind: "opening_tb",
    title: "Opening Trial Balance",
    zohoPath: "Reports → Accountant → Trial Balance",
    blurb:
      "The closing trial balance of the previous financial year. The ledger alone cannot tell us what the balance sheet opened at, so this seeds it. Needed once a year.",
    cadence: "Once a year",
    needsAsOf: true,
    asOfLabel: "As at",
  },
  {
    kind: "budget",
    title: "Budget — planning workbook",
    zohoPath: "Not a Zoho report — the firm's own planning workbook",
    blurb:
      "The budgeted P&L, month by month, and the breakdown behind Overheads. Without it every page shows actuals with nothing to compare them against. One file covers the group and both companies — it loads all three whichever view you drop it on, and replaces the whole year rather than adding to it. Vertical revenue and collection targets are separate and already set up.",
    cadence: "Once a year",
    needsAsOf: false,
  },
  {
    kind: "invoices",
    title: "Invoice Details",
    zohoPath: "Reports → Sales → Invoice Details",
    blurb:
      "Drives the revenue view: billing by month, client, vertical and salesperson, plus client concentration. " +
      "Export any span you like — a file replaces exactly the dates it covers and leaves every other period alone, " +
      "so a back-year export loaded alongside the weekly one adds history without disturbing the current week. " +
      "Worth doing once: a receipt settling an invoice raised before the ledger starts cannot be matched to it, " +
      "and shows up on Collections as untraceable until the invoice it pays is loaded.",
    cadence: "Weekly, plus prior years once",
    needsAsOf: false,
  },
  {
    kind: "credit_notes",
    title: "Credit Note Details",
    zohoPath: "Reports → Sales → Credit Note Details",
    blurb:
      "Credit notes reduce revenue in the ledger but never appear in Invoice Details, so without this file the Revenue page reads high against the P&L. One credit note applied to several invoices is exported once per invoice; it is counted once.",
    cadence: "Weekly",
    needsAsOf: false,
  },
  {
    kind: "retainers",
    title: "Recurring Retainership Fee",
    zohoPath: "Reports → Sales → Sales by Item",
    blurb:
      "Splits revenue between the monthly retainer and one-off professional work — the split shown on the Revenue page and in Budget vs Actual. Two shapes are read: one row per customer per month (customer_name, amount, Month), or the hand-kept table with one column per month. Re-uploading replaces every month the file covers, so a corrected list fixes itself.",
    cadence: "Monthly",
    needsAsOf: false,
  },
  {
    kind: "payments",
    title: "Customer Payments",
    zohoPath: "Reports → Sales → Customer Payments",
    blurb:
      "Drives collections and DSO — what was billed against what actually came in. " +
      "Like Invoice Details, a file replaces exactly the dates it covers, so prior years can be loaded " +
      "alongside the weekly export without touching it.",
    cadence: "Weekly, plus prior years once",
    needsAsOf: false,
  },
  {
    kind: "tds_26as",
    title: "Form 26AS — TDS credits",
    zohoPath: "Not a Zoho report — income tax portal → e-File → Income Tax Returns → View Form 26AS",
    blurb:
      "The income tax department's record of what customers deducted and deposited against the firm's PAN. Reconciled on the Receivables tab against the TDS receivable the books raise when an invoice is approved. Download the tax year as XLSX; re-uploading replaces the period rather than adding to it, which is what you want because the department revises entries as deductors file corrections.",
    cadence: "Quarterly",
    needsAsOf: false,
  },
  {
    kind: "ar_aging",
    title: "AR Aging Details",
    zohoPath: "Reports → Receivables → AR Aging Details",
    blurb:
      "A snapshot of what is outstanding and how old it is. Each upload is a dated snapshot, so the trend builds up over time.",
    cadence: "Weekly",
    needsAsOf: true,
    asOfLabel: "Snapshot date",
  },
  {
    kind: "reimbursement_expense_txns",
    title: "Account Transactions — reimbursement expense (for RE / RI reconciliation)",
    zohoPath: "Reports → Accountant → Account Transactions, filtered to the reimbursement expense account",
    blurb:
      "Only the bank-paid (net banking) lines feed the RE / RI Reconciliation view: a bill's own RI " +
      "number already comes from the item-wise Bills upload and a petty-cash entry's from the General " +
      "Ledger directly, but a reimbursement paid straight from the bank carries no RI number in either " +
      "of those - only this report's own Reference Number column has it. A file replaces exactly the " +
      "dates it covers.",
    cadence: "Weekly",
    needsAsOf: false,
  },
  {
    kind: "osb_entries",
    title: "OSB Entries — Revenue transfer to RBJV",
    zohoPath: "Not a Zoho report — a hand-maintained list of the invoices transferred",
    blurb:
      "For Akshayam: invoices raised through GIFT where a portion of the value is really RBJV's " +
      "own team's work. Shown as its own card on the P&L (no ledger entry of its own to fold " +
      "into the statement) and deducted from GIFT's revenue and collection actuals on the " +
      "Revenue and Collections tabs. Replaces the whole list on every upload — remove a row " +
      "from the file and it disappears here too.",
    cadence: "Weekly",
    needsAsOf: false,
  },
  {
    kind: "osb_expenses",
    title: "OSB Expenses — costs paid outside the books",
    zohoPath: "Not a Zoho report — a hand-made sheet: the event's name, then a row per vertical with its amount under the month",
    blurb:
      "For RBJV: costs that never reach Zoho, such as an event or team outing. The sheet carries the " +
      "event's name on top, then one row per vertical (use its code, e.g. CFC or Common) with the " +
      "amount under the month it belongs to. Shown on the P&L as its own line after Reimbursable " +
      "Costs Recovered, inside EBITDA, with no budget; it appears on Budget vs Actual, in the " +
      "vertical's own P&L, and in the cost apportionment (Common's share is spread by head count). " +
      "Re-uploading the same event for the same months replaces it; other events are left alone.",
    cadence: "As incurred",
    needsAsOf: false,
  },
  {
    kind: "tds_corrections",
    title: "TDS Corrections",
    zohoPath: "Not a Zoho report — a hand-kept sheet of the corrections the client asks for",
    blurb:
      "For RBJV: one-off corrections to the TDS receivables on the MAK meeting, kept in one sheet that " +
      "grows. Each is an instruction line and a table under it - Customer, the vertical it is moved from " +
      "(Tfd from) and the vertical it is moved to (Tfd to), and optionally a Year column to limit a row to " +
      "one financial year. A customer moved from one vertical to another shows on the new vertical's TDS " +
      "rows, and only that vertical's head sees it. Add each new correction to the same sheet and upload " +
      "it again: the upload replaces the whole list, so a row removed from the sheet stops having effect, " +
      "and says what each row changed.",
    cadence: "As needed",
    needsAsOf: false,
    companies: ["rbjv"],
  },
  {
    kind: "historical_pl",
    title: "Past years' monthly Profit and Loss",
    zohoPath: "Reports → Accountant → Profit and Loss (accrual basis), one sheet per month",
    blurb:
      "For RBJV and Akshayam, each on its own view: the accountant's monthly Profit and Loss for earlier years, one sheet per month - the three " +
      "financial years' files can be sent one at a time or together. They feed Trend Analysis → Performance, " +
      "which compares any month, quarter or half year with the same period of the years before on Revenue, " +
      "Expenses, Profit before tax and Profit after tax (35% tax for RBJV, 25% for Akshayam, as the P&L already applies). The group view adds the two companies. A month in these files is read from them; " +
      "a month not in them is read from the General Ledger, so the current year needs nothing here. An " +
      "income-tax provision booked inside expenses is taken out, so profit is shown before tax. Re-uploading " +
      "a month replaces it; other months are left alone.",
    cadence: "Once, for past years",
    needsAsOf: false,
    companies: ["rbjv", "akshayam"],
  },
  {
    kind: "bad_debts",
    title: "Bad debts written off",
    zohoPath: "Reports → Accountant → Account Transactions, for the Bad Debts account",
    blurb:
      "For RBJV and Akshayam, each on its own view: the invoices written off as bad debts - date, " +
      "reference (invoice number), amount (debit), customer and, for RBJV, the vertical. They show as a card " +
      "on Receivables, between unadjusted credit and the items without a vertical, with the list behind it, " +
      "and as a note under the Actual figure on Collections (\"Bad debts written off\") for the vertical " +
      "they belong to. Akshayam's sheet has no vertical, so its write-offs belong to the company. A file " +
      "replaces exactly the dates it covers and leaves every other date alone, so a cumulative sheet can be " +
      "sent again and a month's sheet can be sent on its own.",
    cadence: "As written off",
    needsAsOf: false,
    companies: ["rbjv", "akshayam"],
  },
  {
    kind: "vendor_heads",
    title: "Vendor list — heads of expense",
    zohoPath: "Not a Zoho report — the firm's own vendor sheet (Vendor Number, Contact Name, Expense Head, Exp head, cash flow head)",
    blurb:
      "Which head of expense a payment to each vendor goes to. The Cash Flow Statement's Payments section takes its heads " +
      "from this list, and under each head shows the vendors paid, which can be expanded and collapsed. The \"Exp head\" " +
      "column is the head the statement uses and \"cash flow head\" says whether it is operating, investing or financing " +
      "(drawings, loans and asset purchases leave the operating section). A vendor listed as Credit card has no head of " +
      "its own: a payment to the card is traced to the bills booked for it and takes their heads. A vendor not in the " +
      "list falls back to the head of its bills. Replaces the whole list for the company on every upload.",
    cadence: "When vendors change",
    needsAsOf: false,
    companies: ["rbjv", "akshayam"],
  },
  {
    kind: "ledger_checklist",
    title: "GL review checklist",
    zohoPath: "Not a Zoho report — the firm's own Ledger Scrutiny Checklist workbook (head, vendor and a numbered rule per line)",
    blurb:
      "The rules the Ledger review tab on the P&L runs against the General Ledger, for the company on this view. The sheet is the " +
      "checklist's own grid: a column for the head of expense or asset (Expense/Asset head list), one for the vendor (Vendors) and one " +
      "for the numbered rules (Rules); any month columns are ignored. A head is on the first line of its block, and the block's rules " +
      "run beneath it. Each rule is read by its wording: \"bills accounted\" is an entry on the head each month, \"bank payment made\" " +
      "is a payment against every bill (with the date it was paid), \"TDS deducted\" is TDS credited against every bill, and a rule " +
      "that says every quarter or half year is checked on that cycle. Any other rule is a manual check. A head is found in the " +
      "company's chart of accounts by its name; where the account is named differently, or the ledger writes the vendor differently, " +
      "add a \"Ledger account\" or \"Payee\" column (several names separated by a semicolon). Replaces the whole checklist of the " +
      "company on every upload; a company with none uploaded keeps the built-in checklist.",
    cadence: "When the checklist changes",
    needsAsOf: false,
    companies: ["rbjv", "akshayam"],
  },
  {
    kind: "reimbursement_bills",
    title: "Bills — item-wise (for RE / RI reconciliation)",
    zohoPath: "Purchases → Bills → Export (item-wise), or Settings → Import/Export → Export Data",
    blurb:
      "Only the reimbursable-expense (RE) lines feed the RE / RI Reconciliation view: the General Ledger " +
      "export collapses a bill's line items and loses the RI number typed into each one, so this narrower, " +
      "item-level export is read instead, and only lines booked to a reimbursement account are kept. " +
      "A file replaces exactly the bill dates it covers.",
    cadence: "Weekly",
    needsAsOf: false,
  },
];

/** The report title behind a stored upload's `kind`. */
export function kindTitle(kind: string): string {
  return UPLOAD_KINDS.find((k) => k.kind === kind)?.title ?? kind;
}
