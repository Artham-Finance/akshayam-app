/**
 * The cash statement's layout and arithmetic - no server code, so the page and its editable table
 * add up the same way: the server for the figures it sends, the browser for a cell as it is keyed.
 *
 * Direct method: what came in and what went out, by kind, month by month. A line holds the amount
 * as shown - a payment line holds what was paid, positive - and its `sign` says whether it adds to
 * cash (+1, a receipt) or takes from it (-1, a payment).
 *
 * The layout is built by the server for each statement: the heads of expense worth showing, and
 * the verticals receipts are broken up by, differ from company to company. A line can have child
 * lines (receipts from customers, by vertical); its figure is then the sum of them.
 */

import type { HeadLine } from "@/lib/vendor-heads";

export type Section = "receipts" | "payments" | "statutory" | "investing" | "financing";

export type CashTotalCode =
  | "total_receipts"
  | "total_payments"
  | "total_statutory"
  | "cfo"
  | "cfi"
  | "cff"
  | "net_change";

export interface CashLineRow {
  kind: "line";
  /** "tds", "customers", "customers:DLR", "head:Dues and Subscriptions" */
  code: string;
  label: string;
  sign: 1 | -1;
  section: Section;
  /** the line this one is a part of; the parent's figure is the sum of its children */
  parent?: string;
  /** a line made of child lines; it holds no figure of its own */
  hasChildren?: boolean;
  hint?: string;
}

export type CashRow =
  | { kind: "heading"; label: string }
  | { kind: "subheading"; label: string }
  | CashLineRow
  | { kind: "total"; code: CashTotalCode; label: string; strong?: boolean };

/** A head of expense shown on its own line. */
export interface ExpenseHead {
  code: string;
  label: string;
  hint?: string;
}

/** The expense heads the statement always names, in this order. */
export const NAMED_HEADS: ExpenseHead[] = [
  { code: "salaries", label: "Salaries and stipend (incl. incentives)" },
  { code: "professional", label: "Professional fees" },
  { code: "consultants", label: "External consultants" },
  { code: "rent", label: "Office rent (Sethupathy and Sangeetha)", hint: "Only what is paid to the two landlords of the office" },
  { code: "electricity", label: "Electricity" },
  { code: "accounting", label: "Accounting fees" },
];

export const OTHER_EXPENSES: ExpenseHead = { code: "other_expenses", label: "All other expenses" };
/** Rent paid to anyone but the office's two landlords (a flat, equipment, a branch): not office rent. */
export const OTHER_RENT: ExpenseHead = { code: "other:rent", label: "Other rent" };
/** What is under "all other expenses" that no account is itemised for. */
export const OTHER_REST = "other:rest";

/** Every line that is not a head of expense or a breakup row. */
export const STATIC_LINE_CODES = [
  "customers",
  "other_receipts",
  "reimbursements",
  "interest",
  "other_payments",
  "tds",
  "gst",
  "advance_tax",
  "prof_tax",
  "pf_esi",
  "investments",
  "investing",
  "drawings",
  "intercompany",
  "salaries",
  "professional",
  "consultants",
  "rent",
  "electricity",
  "accounting",
];

export function buildLayout(opts: {
  /** the other heads of expense worth a line of their own, largest first */
  notableHeads: ExpenseHead[];
  /** the verticals receipts are broken up by */
  verticals: { code: string; label: string }[];
  /** the accounts that make up "all other expenses", largest first (codes "other:<account>") */
  otherHeads: ExpenseHead[];
  /** the heads of the vendor list: with one, they are the statement's heads of expense in place of the named ones and the notable ones */
  vendorHeads?: HeadLine[];
}): CashRow[] {
  const line = (
    code: string,
    label: string,
    sign: 1 | -1,
    section: Section,
    extra: Partial<CashLineRow> = {},
  ): CashLineRow => ({ kind: "line", code, label, sign, section, ...extra });

  const receipts: CashRow[] = [
    line("customers", "Receipts from customers", 1, "receipts", {
      hasChildren: true,
      hint: "By vertical, the fee collections of the Collections tab. Forecast: the collection budget (108% of the revised revenue budget; Akshayam 104%)",
    }),
    ...opts.verticals.map((v) =>
      line(`customers:${v.code}`, v.label, 1, "receipts", { parent: "customers" }),
    ),
    line("customers:ri", "Reimbursement recoveries from clients (RI)", 1, "receipts", {
      parent: "customers",
      hint: "What clients repaid of the expenses paid on their behalf, from the payments upload",
    }),
    line("customers:osb", "Less: OSB collections (billed outside the books, no bank receipt)", 1, "receipts", {
      parent: "customers",
      hint: "Collections against invoices billed outside the books (OSB) are in the verticals' collections above, but no money came to the bank for them, so they are taken off here (a negative figure), on a line of their own and not netted into the line below. The OSB collections sheet of the Excel lists them",
    }),
    line("customers:advance", "Customer advances (received, less refunded)", 1, "receipts", {
      parent: "customers",
      hint: "Money customers paid in advance of an invoice (booked to an Unadjusted credit account), less what was paid back to them. It is not a vertical's fee collection until the customer is billed. The Customer advances sheet of the Excel lists each one",
    }),
    line("customers:other", "Receipts at the bank not in Collections (to reconcile)", 1, "receipts", {
      parent: "customers",
      hint: "What the bank received from customers that is not a vertical's fee collection or an RI recovery: receipts not yet allocated, receipts for a different amount, timing. The Receipts to reconcile sheet of the Excel lists them",
    }),
    line("other_receipts", "Other receipts", 1, "receipts", { hint: "Forecast: the other income budget" }),
  ];

  // With a vendor list the heads are its heads. The five the statement always had stay (a company whose list
  // has no salaries still pays some); each of the list's other heads of the payments section is a line of its own.
  const vendorOn = !!opts.vendorHeads && opts.vendorHeads.length > 0;
  const staticCodes = new Set(["reimbursements", "investments", "investing", "drawings", "intercompany"]);
  const fromList = (opts.vendorHeads ?? []).filter((h) => !staticCodes.has(h.code));
  const heads: ExpenseHead[] = vendorOn
    ? [
        ...["salaries", "professional", "consultants", "rent", "accounting"].map((code) => {
          const listed = fromList.find((h) => h.code === code);
          const named = NAMED_HEADS.find((h) => h.code === code)!;
          return { code, label: listed?.label ?? named.label };
        }),
        ...fromList
          .filter((h) => h.section === "payments" && !NAMED_HEADS.some((n) => n.code === h.code))
          .sort((a, b) => a.label.localeCompare(b.label))
          .map((h) => ({ code: h.code, label: h.label })),
      ]
    : [...NAMED_HEADS, ...opts.notableHeads];
  const listedFinancing = fromList.filter((h) => h.section === "financing").sort((a, b) => a.label.localeCompare(b.label));
  const listedInvesting = fromList.filter((h) => h.section === "investing").sort((a, b) => a.label.localeCompare(b.label));
  const others: ExpenseHead[] = [OTHER_RENT, ...opts.otherHeads, { code: OTHER_REST, label: "Other (not itemised)" }];
  return [
    { kind: "heading", label: "Cash flows from operating activities" },
    { kind: "subheading", label: "Receipts" },
    ...receipts,
    { kind: "total", code: "total_receipts", label: "Total receipts" },
    { kind: "subheading", label: "Payments (by head of expense)" },
    ...heads.map((h) =>
      line(h.code, h.label, -1, "payments", {
        hint: "Forecast: the budget of the head's group (team cost, direct cost, overheads), shared by this year's spend",
      }),
    ),
    line(OTHER_EXPENSES.code, OTHER_EXPENSES.label, -1, "payments", {
      hasChildren: true,
      hint: "Every other head of expense, account by account; open the line",
    }),
    ...others.map((h) => line(h.code, h.label, -1, "payments", { parent: OTHER_EXPENSES.code })),
    line("reimbursements", "Reimbursable expenses paid for clients (RI)", -1, "payments", {
      hint: "Paid on a client’s behalf (stamp duty, MCA fees and the like) and billed back as RI invoices; the clients’ repayments are in receipts from customers. Forecast: the reimbursements budget (its net cost)",
    }),
    line("interest", "Interest and bank charges", -1, "payments", { hint: "Forecast: the interest budget" }),
    line("other_payments", "Other payments", -1, "payments"),
    { kind: "total", code: "total_payments", label: "Total payments" },
    { kind: "subheading", label: "Statutory payments" },
    line("tds", "TDS paid", -1, "statutory"),
    line("gst", "GST paid", -1, "statutory"),
    line("advance_tax", "Advance tax", -1, "statutory"),
    line("prof_tax", "Professional tax", -1, "statutory"),
    line("pf_esi", "PF, ESI and other statutory", -1, "statutory"),
    { kind: "total", code: "total_statutory", label: "Total statutory payments" },
    { kind: "total", code: "cfo", label: "Net cash from operating activities", strong: true },
    { kind: "heading", label: "Cash flows from investing activities" },
    line("investments", "Investments in mutual funds (net of redemptions)", -1, "investing", {
      hint: "Money put into mutual funds, less what was redeemed; a fund account is a current asset marked investing in the chart of accounts",
    }),
    line("investing", "Assets purchased", -1, "investing", {
      hint: "Fixed assets (laptops, furniture, vehicles) and other capital items such as pre-operative expenses",
    }),
    ...listedInvesting.map((h) => line(h.code, h.label, -1, "investing")),
    { kind: "total", code: "cfi", label: "Net cash from investing activities", strong: true },
    { kind: "heading", label: "Cash flows from financing activities" },
    line("drawings", "Payments to partners (drawings, salary, variable pay; net of capital)", -1, "financing", {
      hint: "Actual: payments to the partners, found from the bills booked to their current accounts. Forecast: the partners' drawings budget",
    }),
    ...listedFinancing.map((h) => line(h.code, h.label, -1, "financing")),
    line("intercompany", "Inter-company and other financing (net inflow)", 1, "financing"),
    { kind: "total", code: "cff", label: "Net cash from financing activities", strong: true },
    { kind: "total", code: "net_change", label: "Net change in cash", strong: true },
  ];
}

export const lineRows = (layout: CashRow[]) => layout.filter((r): r is CashLineRow => r.kind === "line");

/** Month key -> amount, per line code. */
export type LineValues = Record<string, Record<string, number>>;

export function emptyLineValues(layout: CashRow[], monthKeys: string[]): LineValues {
  const out: LineValues = {};
  for (const l of lineRows(layout)) out[l.code] = Object.fromEntries(monthKeys.map((k) => [k, 0]));
  return out;
}

/**
 * The figure of every line - a line made of children is their sum - and every total, month by month.
 * `resolved` is what to show; the input is not changed.
 */
export function computeTotals(
  layout: CashRow[],
  values: LineValues,
  monthKeys: string[],
): { resolved: LineValues; totals: Record<CashTotalCode, Record<string, number>> } {
  const lines = lineRows(layout);
  const resolved: LineValues = {};
  for (const l of lines) resolved[l.code] = { ...(values[l.code] ?? {}) };
  for (const parent of lines.filter((l) => l.hasChildren)) {
    for (const k of monthKeys) {
      resolved[parent.code][k] = lines
        .filter((c) => c.parent === parent.code)
        .reduce((s, c) => s + (resolved[c.code]?.[k] ?? 0), 0);
    }
  }

  const top = lines.filter((l) => !l.parent);
  const sumSection = (section: Section, k: string) =>
    top.filter((l) => l.section === section).reduce((s, l) => s + resolved[l.code][k], 0);

  const totals = {
    total_receipts: {} as Record<string, number>,
    total_payments: {} as Record<string, number>,
    total_statutory: {} as Record<string, number>,
    cfo: {} as Record<string, number>,
    cfi: {} as Record<string, number>,
    cff: {} as Record<string, number>,
    net_change: {} as Record<string, number>,
  };
  for (const k of monthKeys) {
    totals.total_receipts[k] = sumSection("receipts", k);
    totals.total_payments[k] = sumSection("payments", k);
    totals.total_statutory[k] = sumSection("statutory", k);
    totals.cfo[k] = totals.total_receipts[k] - totals.total_payments[k] - totals.total_statutory[k];
    totals.cfi[k] = -sumSection("investing", k);
    totals.cff[k] = top
      .filter((l) => l.section === "financing")
      .reduce((s, l) => s + l.sign * resolved[l.code][k], 0);
    totals.net_change[k] = totals.cfo[k] + totals.cfi[k] + totals.cff[k];
  }
  return { resolved, totals };
}

/**
 * The last month shown as actual. A month is an actual one only when the ledger is posted through at least
 * its 25th: a ledger posted to the 1st of December has December hardly begun, and December is then still a
 * forecast month (the few postings it has are not mistaken for the month).
 */
export function lastActualMonthKey(writtenTo: string | null, firstMonthKey: string): string | null {
  if (!writtenTo) return null;
  let key = writtenTo.slice(0, 7);
  if (Number(writtenTo.slice(8, 10)) < 25) {
    const [y, m] = key.split("-").map(Number);
    key = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  }
  return key >= firstMonthKey ? key : null;
}

/** Opening and closing cash by month: each month opens where the one before closed. */
export function cashBalances(
  openingFirst: number,
  netChange: Record<string, number>,
  monthKeys: string[],
): { opening: Record<string, number>; closing: Record<string, number> } {
  const opening: Record<string, number> = {};
  const closing: Record<string, number> = {};
  let run = openingFirst;
  for (const k of monthKeys) {
    opening[k] = run;
    run += netChange[k] ?? 0;
    closing[k] = run;
  }
  return { opening, closing };
}
