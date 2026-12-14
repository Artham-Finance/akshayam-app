import { query } from "@/lib/db";
import { getAvailableFinancialYears, type Entity } from "@/lib/entity";
import { getReportingPeriod, ledgerWrittenTo } from "@/lib/reporting-period";
import { fyMonths, type FyMonth } from "@/lib/period";
import {
  CHECKLIST_BLOCKS,
  SUMMARY_ITEMS,
  UNRULED_HEADS,
  type ChecklistBlock,
  type ChecklistRule,
  type RuleStatus,
  type RuleTest,
  type SummaryItem,
} from "@/lib/ledger-review-rules";

/**
 * Running the Ledger Scrutiny Checklist against the ledger.
 *
 * The rules are data (`ledger-review-rules.ts`); this is the one place that knows how to test them. For the
 * company and window asked for it reads the postings of every account the checklist names - plus the
 * payables accounts, where a bill's payment is recorded - and works rule by rule, month by month:
 *
 *   - "accounted": a posting exists on the head's account in the month (or quarter, or half year);
 *   - "paid": every bill on the head has a payment entry against it, matched by the bill's number and payee;
 *   - "TDS": every bill on the head has a credit to TDS Payable against it, matched the same way;
 *   - the statutory ones (GST, TDS remittance, advance tax) against their due day.
 *
 * Each result is Passed, Exception (with the entries or amounts that failed), Manual check (the rule needs a
 * document or a figure from outside the ledger), Not applicable (the head is not in this company's books) or
 * Not yet due (the month is still open, or the due day has not come). Nothing is guessed: an account the
 * checklist expects and the chart does not have is reported, never skipped silently.
 */

export interface Finding {
  date: string | null;
  reference: string;
  party: string;
  amount: number | null;
  detail: string;
}

/** A bill on a head and the bank payment(s) made against it: what the checklist's "Bank payment made on ___" asks for. */
export interface BillPayment {
  /** the bill's date */
  billDate: string;
  reference: string;
  party: string;
  /** what was payable on the bill (the amount paid, for a direct bank payment) */
  amount: number;
  /** each bank payment against it, by date */
  paid: { date: string; amount: number }[];
}

export interface MonthResult {
  status: RuleStatus;
  summary: string;
  findings: Finding[];
  /** the payment rule only: every bill of the month with the date(s) it was paid from the bank */
  payments?: BillPayment[];
}

export interface RuleResult {
  id: string;
  text: string;
  kind: RuleTest["kind"];
  status: RuleStatus;
  /** the findings behind the exceptions, counted */
  exceptionCount: number;
  /** why the rule is not applicable or is a manual check, in words */
  note: string | null;
  months: Record<string, MonthResult>;
  /** the workbook leaves the vendor cell empty on this line */
  omitVendor: boolean;
}

export interface BlockResult {
  key: string;
  head: string;
  vendor: string | null;
  inGrid: boolean;
  accounts: string[];
  status: RuleStatus;
  exceptionCount: number;
  rules: RuleResult[];
}

export interface SummaryResult {
  head: string;
  checklist: string;
  status: RuleStatus;
  exceptionCount: number;
  months: Record<string, { status: RuleStatus; count: number }>;
  notes: string[];
}

export interface ReviewMonth {
  key: string;
  label: string;
  start: string;
  end: string;
  /** inside the period asked for */
  inPeriod: boolean;
  /** the ledger runs to the end of the month */
  closed: boolean;
}

export interface LedgerReview {
  entityName: string;
  fyStartYear: number;
  periodLabel: string;
  /** the date the ledger is written to, which decides what is still open */
  asOf: string;
  months: ReviewMonth[];
  blocks: BlockResult[];
  summary: SummaryResult[];
  unruledHeads: string[];
  totals: Record<RuleStatus, number>;
}

// ------------------------------------------------------------------------------------------ helpers

const PAYMENT_TYPES = new Set(["vendor_payment", "tds_payment", "customer_payment", "vendor_credit_refund"]);
/** A bill unpaid for less than this long is not yet an exception: it is simply in the payment run. */
const PAYMENT_GRACE_DAYS = 7;
const MONEY_TOLERANCE = 1;
const MONTH_SHORT = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const pad = (n: number) => String(n).padStart(2, "0");

/** A name as compared: lower case, titles dropped, punctuation and spacing ignored. */
export function normaliseName(text: string | null | undefined): string {
  return (text ?? "")
    .toLowerCase()
    .replace(/\b(mr|mrs|ms|dr|shri|smt)\b\.?/g, " ")
    .replace(/m\/s\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** The ledger's payee equals the alias, or one starts with the other at a word boundary. */
function payeeMatches(payee: string, alias: string): boolean {
  if (!payee || !alias) return false;
  return payee === alias || payee.startsWith(`${alias} `) || alias.startsWith(`${payee} `);
}

const inr = (n: number) =>
  `₹${Math.abs(n).toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}${n < 0 ? " Cr" : ""}`;

const dateLabel = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTH_SHORT[m - 1][0].toUpperCase()}${MONTH_SHORT[m - 1].slice(1)} ${y}`;
};

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** "2026-04" -> "2026-05" */
function nextMonthKey(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
}

const monthShort = (m: FyMonth) => m.label.slice(0, 3).toLowerCase();

const result = (status: RuleStatus, summary: string, findings: Finding[] = []): MonthResult => ({
  status,
  summary,
  findings,
});

// ------------------------------------------------------------------------------------------ the ledger

interface Acct {
  id: number;
  entityId: number;
  name: string;
  key: string;
  type: string | null;
}

interface Entry {
  id: number;
  entity: number;
  date: string;
  month: string;
  acct: Acct;
  type: string;
  number: string;
  desc: string;
  descKey: string;
  contactKey: string;
  debit: number;
  credit: number;
  /** the bill this line belongs to: company, number, payee */
  group: string;
}

/** What the payables and TDS lines of one bill say, found by the bill's key. */
interface BillLinks {
  payable: number;
  paid: number;
  lastPaid: string | null;
  /** each payment entry against the bill */
  payments: { date: string; amount: number }[];
  tds: number;
  /** the payables accounts the bill is credited to (a credit card is one) */
  payableAccounts: Set<string>;
}

interface BillGroup {
  key: string;
  date: string;
  month: string;
  number: string;
  party: string;
  amount: number;
  type: string;
  links: BillLinks | undefined;
}

interface Context {
  asOf: string;
  months: FyMonth[];
  allMonths: FyMonth[];
  entries: Entry[];
  links: Map<string, BillLinks>;
}

interface BlockContext extends Context {
  block: ChecklistBlock;
  accounts: Acct[];
  /** postings on the accounts the rule looks at, narrowed to the payee where there is one */
  rows: Entry[];
  /** the named accounts that are in this company's chart */
  presentNames: string[];
  side: "debit" | "credit";
}

const isClosed = (ctx: Context, m: FyMonth) => ctx.asOf >= m.end;

function billGroups(ctx: BlockContext, types: string[]): BillGroup[] {
  const amountOf = (e: Entry) => (ctx.side === "credit" ? e.credit : e.debit);
  const groups = new Map<string, BillGroup>();
  for (const e of ctx.rows) {
    if (!types.includes(e.type) || amountOf(e) <= 0) continue;
    // a direct bank payment (an "expense") has no number to join on: it is its own group
    const key = e.type === "expense" ? `${e.group}|${e.id}` : e.group;
    const found = groups.get(key);
    if (found) {
      found.amount += amountOf(e);
      if (e.date < found.date) {
        found.date = e.date;
        found.month = e.month;
      }
    } else {
      groups.set(key, {
        key,
        date: e.date,
        month: e.month,
        number: e.number,
        party: e.desc,
        amount: amountOf(e),
        type: e.type,
        links: ctx.links.get(e.group),
      });
    }
  }
  return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date));
}

const groupFinding = (g: BillGroup, detail: string): Finding => ({
  date: g.date,
  reference: g.number,
  party: g.party,
  amount: g.amount,
  detail,
});

// ------------------------------------------------------------------------------------------ the tests

type Runner = (ctx: BlockContext, rule: ChecklistRule) => Record<string, MonthResult>;

function runPosting(ctx: BlockContext, rule: ChecklistRule): Record<string, MonthResult> {
  const t = rule.test as Extract<RuleTest, { kind: "posting" }>;
  const side = t.side ?? "debit";
  const amountOf = (e: Entry) => (side === "credit" ? e.credit : e.debit);
  const rows = ctx.rows.filter((e) => amountOf(e) > 0 && !PAYMENT_TYPES.has(e.type));
  const out: Record<string, MonthResult> = {};
  const firstKey = rows.reduce<string | null>((min, e) => (min === null || e.month < min ? e.month : min), null);
  const hasPayee = !!ctx.block.payees?.length;
  const accountsWord = ctx.presentNames.join(", ") || ctx.block.accounts.join(", ");

  const missingFor = (inRange: (e: Entry) => boolean): string[] =>
    ctx.presentNames.filter((name) => {
      const key = normaliseName(name);
      return !rows.some((e) => e.acct.key === key && inRange(e));
    });

  const evaluate = (
    m: FyMonth,
    inRange: (e: Entry) => boolean,
    closed: boolean,
    what: string,
  ): MonthResult => {
    const hit = rows.filter(inRange);
    const lacking = t.every ? missingFor(inRange) : hit.length === 0 ? [accountsWord] : [];
    if (hit.length > 0 && lacking.length === 0) {
      const last = hit[hit.length - 1];
      return result("pass", `${hit.length} entr${hit.length === 1 ? "y" : "ies"} posted, latest ${dateLabel(last.date)}`);
    }
    if (!closed) return result("pending", `${what} not posted yet; the month is still open`);
    if (hasPayee && firstKey !== null && m.key < firstKey && !t.every) {
      return result("na", `Nothing posted before ${firstKey}: the payee starts later`);
    }
    return result("exception", `No entry posted on ${lacking.join(", ")} ${what}`, [
      { date: null, reference: "", party: lacking.join(", "), amount: null, detail: `No posting ${what}` },
    ]);
  };

  switch (t.cadence) {
    case "monthly":
      for (const m of ctx.months) {
        out[m.key] = evaluate(m, (e) => e.month === m.key, isClosed(ctx, m), `in ${m.label}`);
      }
      break;
    case "quarterly": {
      for (const m of ctx.months) {
        if ((m.index - 1) % 3 !== 0) continue;
        const qEnd = ctx.allMonths[m.index + 1];
        const inQuarter = (e: Entry) => e.date >= m.start && e.date <= qEnd.end;
        const deadline = t.dueDay ? addDays(m.start, t.dueDay - 1) : qEnd.end;
        const early = rows.filter((e) => inQuarter(e) && e.date <= deadline);
        if (early.length > 0) {
          out[m.key] = result("pass", `Posted ${dateLabel(early[0].date)}`);
        } else if (ctx.asOf < deadline) {
          out[m.key] = result("pending", `Due by ${dateLabel(deadline)}`);
        } else {
          const late = rows.filter(inQuarter);
          out[m.key] = result(
            "exception",
            late.length
              ? `Posted ${dateLabel(late[0].date)}, after ${dateLabel(deadline)}`
              : `No entry for the quarter by ${dateLabel(deadline)}`,
            [
              {
                date: late[0]?.date ?? null,
                reference: late[0]?.number ?? "",
                party: late[0]?.desc ?? accountsWord,
                amount: late[0] ? amountOf(late[0]) : null,
                detail: late.length
                  ? `Quarter's entry made after the ${t.dueDay ?? ""}${t.dueDay ? "th" : ""} of the first month`
                  : `No entry in the quarter starting ${dateLabel(m.start)}`,
              },
            ],
          );
        }
      }
      break;
    }
    case "quarterly_after": {
      for (const m of ctx.months) {
        // the month after a quarter closes: July, October, January
        if (m.index <= 3 || (m.index - 1) % 3 !== 0) continue;
        out[m.key] = evaluate(m, (e) => e.month === m.key, isClosed(ctx, m), `in ${m.label} for the quarter just ended`);
      }
      break;
    }
    case "half_yearly": {
      for (const m of ctx.months) {
        if (m.index !== 6 && m.index !== 12) continue;
        const from = ctx.allMonths[m.index - 6];
        out[m.key] = evaluate(m, (e) => e.date >= from.start && e.date <= m.end, isClosed(ctx, m), `from ${from.label} to ${m.label}`);
      }
      break;
    }
    case "advance_tax": {
      for (const m of ctx.months) {
        if (m.index % 3 !== 0) continue;
        const from = ctx.allMonths[m.index - 3];
        const due = `${m.key}-15`;
        const hit = rows.filter((e) => e.date >= from.start && e.date <= due);
        if (hit.length > 0) {
          const total = hit.reduce((s, e) => s + amountOf(e), 0);
          out[m.key] = result("pass", `${inr(total)} paid by ${dateLabel(hit[hit.length - 1].date)}; agree to the tax computation`);
        } else if (ctx.asOf < due) {
          out[m.key] = result("pending", `Due ${dateLabel(due)}`);
        } else {
          out[m.key] = result("exception", `No advance tax booked by ${dateLabel(due)}`, [
            { date: null, reference: "", party: accountsWord, amount: null, detail: `No payment booked between ${dateLabel(from.start)} and ${dateLabel(due)}` },
          ]);
        }
      }
      break;
    }
  }
  return out;
}

function runPayment(ctx: BlockContext): Record<string, MonthResult> {
  const out: Record<string, MonthResult> = {};
  const groups = billGroups(ctx, ["bill", "expense"]);
  for (const m of ctx.months) {
    const here = groups.filter((g) => g.month === m.key);
    if (here.length === 0) {
      out[m.key] = result("na", "No bills this month");
      continue;
    }
    const overdue: Finding[] = [];
    const payments: BillPayment[] = [];
    let waiting = 0;
    let paid = 0;
    let testable = 0;
    for (const g of here) {
      if (g.type === "expense") {
        // paid from the bank in the same entry
        paid++;
        testable++;
        payments.push({ billDate: g.date, reference: g.number, party: g.party, amount: g.amount, paid: [{ date: g.date, amount: g.amount }] });
        continue;
      }
      if (!g.links || g.links.payable <= 0) continue; // booked without a payable: nothing to pay against
      payments.push({
        billDate: g.date,
        reference: g.number,
        party: g.party,
        amount: g.links.payable,
        paid: [...g.links.payments].sort((a, b) => a.date.localeCompare(b.date)),
      });
      testable++;
      const outstanding = g.links.payable - g.links.paid;
      if (outstanding <= MONEY_TOLERANCE) {
        paid++;
      } else if (addDays(g.date, PAYMENT_GRACE_DAYS) > ctx.asOf) {
        waiting++;
      } else {
        overdue.push(
          groupFinding(
            g,
            g.links.paid > 0
              ? `Part paid: ${inr(g.links.paid)} of ${inr(g.links.payable)}, ${inr(outstanding)} outstanding`
              : `No payment entry against this bill (${inr(g.links.payable)} payable)`,
          ),
        );
      }
    }
    if (testable === 0) out[m.key] = result("na", "Bills booked without a payable");
    else if (overdue.length > 0) out[m.key] = result("exception", `${overdue.length} of ${testable} bill(s) unpaid`, overdue);
    else if (waiting > 0) out[m.key] = result("pending", `${waiting} bill(s) raised in the last ${PAYMENT_GRACE_DAYS} days, not yet paid`);
    else out[m.key] = result("pass", `${paid} bill(s) paid`);
    if (testable > 0) out[m.key].payments = payments;
  }
  return out;
}

function runTds(ctx: BlockContext): Record<string, MonthResult> {
  const out: Record<string, MonthResult> = {};
  const groups = billGroups(ctx, ["bill"]);
  for (const m of ctx.months) {
    const here = groups.filter((g) => g.month === m.key);
    if (here.length === 0) {
      out[m.key] = result("na", "No bills this month");
      continue;
    }
    const missing = here
      .filter((g) => !g.links || g.links.tds <= 0)
      .map((g) => groupFinding(g, "No TDS credited to TDS Payable against this bill"));
    out[m.key] =
      missing.length > 0
        ? result("exception", `TDS missing on ${missing.length} of ${here.length} bill(s)`, missing)
        : result("pass", `TDS deducted on ${here.length} bill(s)`);
  }
  return out;
}

function runFixedTotal(ctx: BlockContext, rule: ChecklistRule): Record<string, MonthResult> {
  const t = rule.test as Extract<RuleTest, { kind: "fixed_total" }>;
  const out: Record<string, MonthResult> = {};
  for (const m of ctx.months) {
    const here = ctx.rows.filter((e) => e.month === m.key && e.debit > 0 && !PAYMENT_TYPES.has(e.type));
    const total = here.reduce((s, e) => s + e.debit, 0);
    const equal = Math.abs(total - t.expected) <= MONEY_TOLERANCE;
    if (equal) {
      out[m.key] = result("pass", `${inr(total)} booked, as expected`);
    } else if (!isClosed(ctx, m)) {
      out[m.key] = result("pending", `${inr(total)} so far of ${inr(t.expected)}`);
    } else {
      const byAccount = new Map<string, number>();
      for (const e of here) byAccount.set(e.acct.name, (byAccount.get(e.acct.name) ?? 0) + e.debit);
      const findings: Finding[] = ctx.presentNames.map((name) => ({
        date: null,
        reference: "",
        party: name,
        amount: byAccount.get(name) ?? 0,
        detail: (byAccount.get(name) ?? 0) > 0 ? "Booked" : "Nothing booked",
      }));
      findings.push({
        date: null,
        reference: "",
        party: "Total",
        amount: total,
        detail: `${inr(total)} against ${inr(t.expected)} expected: ${total < t.expected ? "short" : "over"} by ${inr(Math.abs(t.expected - total))}`,
      });
      out[m.key] = result("exception", `${inr(total)} booked against ${inr(t.expected)}`, findings);
    }
  }
  return out;
}

/** The month a "GST payable for the month of Apr" journal says it is for, if it says. */
function namedMonth(desc: string): string | null {
  const hit = /month of\s+([a-z]{3})/i.exec(desc);
  return hit ? hit[1].toLowerCase() : null;
}

function gstProvisionFor(ctx: BlockContext, m: FyMonth): Entry | null {
  const short = monthShort(m);
  const credits = ctx.rows.filter((e) => e.credit > 0 && !PAYMENT_TYPES.has(e.type));
  return (
    credits.find((e) => namedMonth(e.desc) === short && e.date >= m.start) ??
    credits.find((e) => namedMonth(e.desc) === null && e.month === m.key) ??
    null
  );
}

function runGstProvision(ctx: BlockContext): Record<string, MonthResult> {
  const out: Record<string, MonthResult> = {};
  for (const m of ctx.months) {
    const hit = gstProvisionFor(ctx, m);
    const due = `${nextMonthKey(m.key)}-20`;
    if (hit) out[m.key] = result("pass", `${inr(hit.credit)} provided, entry of ${dateLabel(hit.date)}`);
    else if (ctx.asOf < due) out[m.key] = result("pending", `GST for ${m.label} falls due ${dateLabel(due)}`);
    else
      out[m.key] = result("exception", `No GST Payable entry for ${m.label}`, [
        { date: null, reference: "", party: "GST Payable", amount: null, detail: `No journal naming ${m.label} and no credit dated in the month` },
      ]);
  }
  return out;
}

function runGstPayment(ctx: BlockContext, rule: ChecklistRule): Record<string, MonthResult> {
  const t = rule.test as Extract<RuleTest, { kind: "gst_payment" }>;
  const out: Record<string, MonthResult> = {};
  for (const m of ctx.months) {
    const provision = gstProvisionFor(ctx, m);
    const nextKey = nextMonthKey(m.key);
    const due = `${nextKey}-${pad(t.dueDay)}`;
    if (!provision) {
      out[m.key] = ctx.asOf < due ? result("pending", `Due ${dateLabel(due)}`) : result("na", "No provision found for the month (see the entry rule)");
      continue;
    }
    const debits = ctx.rows.filter((e) => e.debit > 0 && e.month === nextKey);
    const paid =
      debits.find((e) => Math.abs(e.debit - provision.credit) <= MONEY_TOLERANCE) ??
      debits.reduce<Entry | null>(
        (best, e) => (best === null || Math.abs(e.debit - provision.credit) < Math.abs(best.debit - provision.credit) ? e : best),
        null,
      );
    if (!paid) {
      out[m.key] =
        ctx.asOf < due
          ? result("pending", `${inr(provision.credit)} due ${dateLabel(due)}`)
          : result("exception", `No payment found in ${nextKey}`, [
              { date: null, reference: "", party: "GST Payable", amount: provision.credit, detail: `${inr(provision.credit)} provided for ${m.label}; no payment entry in ${nextKey}` },
            ]);
    } else if (paid.date > due) {
      out[m.key] = result("exception", `Paid ${dateLabel(paid.date)}, after the ${t.dueDay}th`, [
        { date: paid.date, reference: paid.number, party: "GST Payable", amount: paid.debit, detail: `Due ${dateLabel(due)}; paid ${dateLabel(paid.date)}` },
      ]);
    } else if (Math.abs(paid.debit - provision.credit) > MONEY_TOLERANCE) {
      out[m.key] = result("exception", `Paid ${inr(paid.debit)} against ${inr(provision.credit)} provided`, [
        { date: paid.date, reference: paid.number, party: "GST Payable", amount: paid.debit, detail: `Provided ${inr(provision.credit)}; the payment on ${dateLabel(paid.date)} is ${inr(paid.debit)}` },
      ]);
    } else {
      out[m.key] = result("pass", `${inr(paid.debit)} paid ${dateLabel(paid.date)}`);
    }
  }
  return out;
}

function runTdsRemittance(ctx: BlockContext, rule: ChecklistRule): Record<string, MonthResult> {
  const t = rule.test as Extract<RuleTest, { kind: "tds_remittance" }>;
  const out: Record<string, MonthResult> = {};
  for (const m of ctx.months) {
    const due = `${nextMonthKey(m.key)}-${pad(t.dueDay)}`;
    const deducted = ctx.rows.reduce((s, e) => (e.date <= m.end ? s + e.credit : s), 0);
    const remitted = ctx.rows.reduce((s, e) => (e.date <= due ? s + e.debit : s), 0);
    const inMonth = ctx.rows.filter((e) => e.month === m.key && e.credit > 0);
    const monthTotal = inMonth.reduce((s, e) => s + e.credit, 0);
    const outstanding = deducted - remitted;
    if (outstanding <= MONEY_TOLERANCE) {
      out[m.key] = result("pass", `${inr(monthTotal)} deducted in ${m.label}; everything remitted by ${dateLabel(due)}`);
    } else if (ctx.asOf < due) {
      out[m.key] = result("pending", `${inr(monthTotal)} deducted; due ${dateLabel(due)}`);
    } else {
      out[m.key] = result("exception", `${inr(outstanding)} not remitted by ${dateLabel(due)}`, [
        {
          date: due,
          reference: "",
          party: "TDS Payable",
          amount: outstanding,
          detail: `Deducted to ${dateLabel(m.end)}: ${inr(deducted)} (${inr(monthTotal)} in ${m.label}); remitted by ${dateLabel(due)}: ${inr(remitted)}; outstanding ${inr(outstanding)}`,
        },
      ]);
    }
  }
  return out;
}

function runDscTransfer(ctx: BlockContext): Record<string, MonthResult> {
  const out: Record<string, MonthResult> = {};
  const token = ctx.accounts.filter((a) => a.key === normaliseName(ctx.block.accounts[0]));
  const ids = new Set(token.map((a) => a.id));
  const tokenRows = ctx.entries.filter((e) => ids.has(e.acct.id));
  for (const m of ctx.months) {
    const balance = tokenRows.reduce((s, e) => (e.date <= m.end ? s + e.debit - e.credit : s), 0);
    const moved = tokenRows.filter((e) => e.month === m.key && e.credit > 0).reduce((s, e) => s + e.credit, 0);
    if (balance <= MONEY_TOLERANCE) out[m.key] = result("pass", "No token balance waiting to be transferred");
    else if (moved > 0) out[m.key] = result("pass", `${inr(moved)} transferred to DSC expenses`);
    else if (!isClosed(ctx, m)) out[m.key] = result("pending", `${inr(balance)} token balance; month still open`);
    else
      out[m.key] = result("exception", `${inr(balance)} still sits in DSC Asset Token`, [
        { date: m.end, reference: "", party: token[0]?.name ?? "DSC Asset Token", amount: balance, detail: `Balance at ${dateLabel(m.end)} with no transfer to DSC expenses in ${m.label}` },
      ]);
  }
  return out;
}

function runDepreciation(ctx: BlockContext): Record<string, MonthResult> {
  const out: Record<string, MonthResult> = {};
  for (const m of ctx.months) {
    const hit = ctx.rows.filter((e) => e.month === m.key);
    if (hit.length > 0) out[m.key] = result("pass", `Depreciation entry of ${dateLabel(hit[0].date)}`);
    else if (!isClosed(ctx, m)) out[m.key] = result("pending", "Month still open");
    else
      out[m.key] = result(
        "exception",
        ctx.accounts.length ? `No depreciation entry in ${m.label}` : "No depreciation account in the chart of accounts",
        [
          {
            date: null,
            reference: "",
            party: ctx.accounts.map((a) => a.name).join(", ") || "Depreciation",
            amount: null,
            detail: ctx.accounts.length
              ? `Nothing posted to ${ctx.accounts.map((a) => a.name).join(", ")} in ${m.label}`
              : "The chart of accounts has no depreciation expense account and nothing has been provided",
          },
        ],
      );
  }
  return out;
}

function runCardSubscription(ctx: BlockContext): Record<string, MonthResult> {
  const out: Record<string, MonthResult> = {};
  const isCard = (name: string) => /cred[a-z]*\s*card/i.test(name);
  const groups = billGroups(ctx, ["bill", "expense", "journal"]);
  for (const m of ctx.months) {
    const here = groups.filter((g) => g.month === m.key);
    const viaCard = here.filter((g) => g.links && [...g.links.payableAccounts].some(isCard));
    if (viaCard.length > 0) {
      out[m.key] = result("pass", `${viaCard.length} entr${viaCard.length === 1 ? "y" : "ies"} through a credit card`);
    } else if (!isClosed(ctx, m)) {
      out[m.key] = result("pending", "Month still open");
    } else {
      out[m.key] = result(
        "exception",
        here.length ? "Entries this month, none through a credit card" : "No subscription entry this month",
        here.length
          ? here.map((g) => groupFinding(g, "Booked to Dues and Subscriptions but not through a credit card account"))
          : [{ date: null, reference: "", party: "Dues and Subscriptions", amount: null, detail: `No entry in ${m.label}` }],
      );
    }
  }
  return out;
}

const RUNNERS: Partial<Record<RuleTest["kind"], Runner>> = {
  posting: runPosting,
  payment: (ctx) => runPayment(ctx),
  tds: (ctx) => runTds(ctx),
  fixed_total: runFixedTotal,
  gst_provision: (ctx) => runGstProvision(ctx),
  gst_payment: runGstPayment,
  tds_remittance: runTdsRemittance,
  dsc_transfer: (ctx) => runDscTransfer(ctx),
  depreciation: (ctx) => runDepreciation(ctx),
  card_subscription: (ctx) => runCardSubscription(ctx),
};

// ------------------------------------------------------------------------------------------ rolling up

function combine(statuses: RuleStatus[]): RuleStatus {
  if (statuses.includes("exception")) return "exception";
  if (statuses.includes("pass")) return "pass";
  if (statuses.includes("pending")) return "pending";
  if (statuses.includes("manual")) return "manual";
  return "na";
}

function overall(months: Record<string, MonthResult>, kind: RuleTest["kind"]): RuleStatus {
  const statuses = Object.values(months).map((r) => r.status);
  if (statuses.length === 0) return kind === "manual" ? "manual" : "na";
  return combine(statuses);
}

const countExceptions = (months: Record<string, MonthResult>) =>
  Object.values(months).reduce((s, r) => (r.status === "exception" ? s + Math.max(1, r.findings.length) : s), 0);

// ------------------------------------------------------------------------------------------ the review

function toEntry(row: {
  id: number;
  entity_id: number;
  d: string;
  account_id: number;
  txn_type: string | null;
  txn_number: string | null;
  description: string | null;
  contact_name: string | null;
  debit: number;
  credit: number;
}, accountById: Map<number, Acct>): Entry | null {
  const acct = accountById.get(row.account_id);
  if (!acct) return null;
  const desc = (row.description ?? "").trim();
  const number = (row.txn_number ?? "").trim();
  return {
    id: row.id,
    entity: row.entity_id,
    date: row.d,
    month: row.d.slice(0, 7),
    acct,
    type: row.txn_type ?? "",
    number,
    desc,
    descKey: normaliseName(desc),
    contactKey: normaliseName(row.contact_name),
    debit: Number(row.debit),
    credit: Number(row.credit),
    group: `${row.entity_id}|${normaliseName(number)}|${normaliseName(desc)}`,
  };
}

interface ChecklistSet {
  blocks: ChecklistBlock[];
  summary: SummaryItem[];
  unruled: string[];
}

const withoutNumber = (text: string) => text.replace(/^\s*\d+\s*[.)]?\s*/, "").replace(/_+/g, "").replace(/\s+/g, " ").trim();

/**
 * The checklist the review runs for a view.
 *
 * A company that has uploaded its checklist (the "GL review checklist" on the Upload tab) runs that one: a block
 * for each head and vendor, and a summary line for each. A company that has not keeps the built-in checklist.
 * The group view runs each member's own checklist, each looked for in that member's chart only, and the
 * built-in one for any member that has none; with no upload anywhere it is the built-in checklist, as ever.
 */
async function loadChecklist(entity: Entity): Promise<ChecklistSet> {
  const builtIn: ChecklistSet = { blocks: CHECKLIST_BLOCKS, summary: SUMMARY_ITEMS, unruled: UNRULED_HEADS };
  const rows = await query<{
    entity_id: number;
    entity_name: string;
    block_no: number;
    head: string;
    vendor: string | null;
    accounts: string[];
    payees: string[];
    rule_text: string | null;
    test: RuleTest | null;
    omit_vendor: boolean;
  }>(
    `select c.entity_id, e.name as entity_name, c.block_no, c.head, c.vendor, c.accounts, c.payees,
            c.rule_text, c.test, c.omit_vendor
       from ledger_checklist c join entities e on e.id = c.entity_id
      where c.entity_id = any($1::int[])
      order by c.entity_id, c.block_no, c.rule_no`,
    [entity.memberIds],
  );
  if (rows.length === 0) return builtIn;

  const several = entity.memberIds.length > 1;
  const uploaded = new Set(rows.map((r) => r.entity_id));
  const blocks: ChecklistBlock[] = [];
  const summary: SummaryItem[] = [];
  const unruled: string[] = [];
  const byBlock = new Map<string, ChecklistBlock>();

  for (const r of rows) {
    const company = several ? ` (${r.entity_name.split(/\s+/)[0]})` : "";
    if (r.rule_text === null || r.test === null) {
      unruled.push(`${r.head}${company}`);
      continue;
    }
    const key = `u${r.entity_id}-${r.block_no}`;
    let block = byBlock.get(key);
    if (!block) {
      block = {
        key,
        head: r.head,
        vendor: r.vendor,
        accounts: r.accounts,
        ...(r.payees.length ? { payees: r.payees } : {}),
        ...(several ? { entityIds: [r.entity_id] } : {}),
        rules: [],
      };
      byBlock.set(key, block);
      blocks.push(block);
    }
    block.rules.push({ text: r.rule_text, test: r.test, ...(r.omit_vendor ? { omitVendor: true } : {}) });
  }
  for (const block of blocks) {
    const company = several ? ` (${rows.find((r) => `u${r.entity_id}-${r.block_no}` === block.key)?.entity_name.split(/\s+/)[0] ?? ""})` : "";
    summary.push({
      head: `${block.head.trim()}${block.vendor ? ` - ${block.vendor.trim()}` : ""}${company}`,
      checklist: block.rules.map((x) => withoutNumber(x.text)).join("; "),
      blocks: [block.key],
    });
  }

  // a member with no checklist of its own keeps the built-in one, looked for in its chart only
  const without = entity.memberIds.filter((id) => !uploaded.has(id));
  if (without.length > 0) {
    blocks.push(...CHECKLIST_BLOCKS.map((b) => ({ ...b, entityIds: without })));
    summary.push(...SUMMARY_ITEMS);
    unruled.push(...UNRULED_HEADS);
  }
  return { blocks, summary, unruled };
}

export async function buildLedgerReview(opts: {
  entity: Entity;
  fyStartYear: number;
  /** the FY months inside the period being reviewed */
  periodMonths: FyMonth[];
  periodLabel: string;
  /** the date the ledger is written to; a month it does not reach is still open */
  writtenTo: string | null;
  /** fallback "as of" when the ledger has no date, normally the period end */
  periodEnd: string;
}): Promise<LedgerReview> {
  const { entity, fyStartYear, periodMonths, periodLabel, periodEnd } = opts;
  const asOf = opts.writtenTo ?? periodEnd;
  const allMonths = fyMonths(fyStartYear, entity.fy_start_month);
  const endOfView = periodMonths.length ? periodMonths[periodMonths.length - 1].end : periodEnd;

  const accountRows = await query<{ id: number; entity_id: number; name: string; zoho_type: string | null }>(
    `select id, entity_id, name, zoho_type from accounts where entity_id = any($1::int[])`,
    [entity.memberIds],
  );
  const accountById = new Map<number, Acct>();
  for (const a of accountRows) {
    accountById.set(a.id, { id: a.id, entityId: a.entity_id, name: a.name, key: normaliseName(a.name), type: a.zoho_type });
  }
  const allAccounts = [...accountById.values()];

  const checklist = await loadChecklist(entity);

  const wanted = new Set<string>();
  for (const b of checklist.blocks) {
    b.accounts.forEach((n) => wanted.add(normaliseName(n)));
    b.rules.forEach((r) => r.accounts?.forEach((n) => wanted.add(normaliseName(n))));
  }
  const interesting = allAccounts.filter(
    (a) => wanted.has(a.key) || a.type === "accounts_payable" || a.key.includes("depreciation"),
  );

  const entryRows = await query<{
    id: number;
    entity_id: number;
    d: string;
    account_id: number;
    txn_type: string | null;
    txn_number: string | null;
    description: string | null;
    contact_name: string | null;
    debit: number;
    credit: number;
  }>(
    `select id, entity_id, to_char(txn_date, 'YYYY-MM-DD') as d, account_id, txn_type, txn_number,
            description, contact_name, debit, credit
       from gl_entries
      where entity_id = any($1::int[]) and account_id = any($2::int[]) and txn_date <= $3
      order by txn_date, id`,
    [entity.memberIds, interesting.map((a) => a.id), asOf > endOfView ? asOf : endOfView],
  );
  const entries = entryRows.map((r) => toEntry(r, accountById)).filter((e): e is Entry => e !== null);

  // what each bill's payables and TDS lines say, found by the bill's company, number and payee
  const links = new Map<string, BillLinks>();
  const linkFor = (key: string) => {
    let l = links.get(key);
    if (!l) {
      l = { payable: 0, paid: 0, lastPaid: null, payments: [], tds: 0, payableAccounts: new Set() };
      links.set(key, l);
    }
    return l;
  };
  for (const e of entries) {
    if (e.acct.type === "accounts_payable") {
      if (e.type === "vendor_payment" && e.debit > 0) {
        const l = linkFor(e.group);
        l.paid += e.debit;
        l.payments.push({ date: e.date, amount: e.debit });
        l.lastPaid = !l.lastPaid || e.date > l.lastPaid ? e.date : l.lastPaid;
      } else if (e.type !== "vendor_payment" && e.credit > 0) {
        const l = linkFor(e.group);
        l.payable += e.credit;
        l.payableAccounts.add(e.acct.name);
      }
    } else if (e.acct.key === "tds payable" && e.type === "bill" && e.credit > 0) {
      linkFor(e.group).tds += e.credit;
    }
  }

  const reviewMonths: ReviewMonth[] = allMonths.map((m) => ({
    key: m.key,
    label: m.label,
    start: m.start,
    end: m.end,
    inPeriod: periodMonths.some((p) => p.key === m.key),
    closed: asOf >= m.end,
  }));

  const base: Context = { asOf, months: periodMonths, allMonths, entries, links };

  const blocks: BlockResult[] = [];
  for (const block of checklist.blocks) {
    const applies = entity.isGroup || !block.onlyFor || block.onlyFor.includes(entity.slug);
    const payees = (block.payees ?? []).map(normaliseName);
    const hasSide = block.rules.some((r) => r.test.kind === "posting" && r.test.side === "credit");

    const ruleResults: RuleResult[] = block.rules.map((rule, i): RuleResult => {
      const id = `${block.key}.${i + 1}`;
      const common = { id, text: rule.text, kind: rule.test.kind, omitVendor: !!rule.omitVendor };
      if (rule.test.kind === "manual") {
        const months: Record<string, MonthResult> = {};
        for (const m of periodMonths) months[m.key] = result("manual", rule.test.reason);
        return { ...common, status: "manual", exceptionCount: 0, note: rule.test.reason, months };
      }
      if (!applies) {
        return { ...common, status: "na", exceptionCount: 0, note: `This rule is for ${block.onlyFor?.join(" and ")} only`, months: {} };
      }

      const names = rule.accounts ?? block.accounts;
      const keys = new Set(names.map(normaliseName));
      const isDep = rule.test.kind === "depreciation";
      const accounts = allAccounts.filter(
        (a) => (isDep ? a.key.includes("depreciation") : keys.has(a.key)) && (!block.entityIds || block.entityIds.includes(a.entityId)),
      );
      const presentNames = [...new Set(accounts.map((a) => a.name))];
      const ids = new Set(accounts.map((a) => a.id));
      let rows = entries.filter((e) => ids.has(e.acct.id));
      if (payees.length) {
        rows = rows.filter((e) => payees.some((p) => payeeMatches(e.descKey, p) || payeeMatches(e.contactKey, p)));
      }

      if (accounts.length === 0 && !block.required) {
        return { ...common, status: "na", exceptionCount: 0, note: `${names.join(" / ")} is not in this company's chart of accounts`, months: {} };
      }
      if (accounts.length > 0 && payees.length && rows.length === 0 && !block.required) {
        const who = block.vendor?.trim() ?? payees[0];
        return { ...common, status: "na", exceptionCount: 0, note: `No entries for ${who} on ${presentNames.join(", ")} in this company's ledger to ${endOfView}`, months: {} };
      }

      const runner = RUNNERS[rule.test.kind];
      if (!runner) return { ...common, status: "na", exceptionCount: 0, note: null, months: {} };
      const ctx: BlockContext = {
        ...base,
        block,
        accounts,
        rows,
        presentNames: presentNames.length ? presentNames : names,
        side: hasSide ? "credit" : "debit",
      };
      const months = runner(ctx, rule);
      return { ...common, status: overall(months, rule.test.kind), exceptionCount: countExceptions(months), note: null, months };
    });

    blocks.push({
      key: block.key,
      head: block.head,
      vendor: block.vendor,
      inGrid: block.inGrid !== false,
      accounts: block.accounts,
      status: combine(ruleResults.map((r) => r.status)),
      exceptionCount: ruleResults.reduce((s, r) => s + r.exceptionCount, 0),
      rules: ruleResults,
    });
  }

  const byKey = new Map(blocks.map((b) => [b.key, b]));
  const summary: SummaryResult[] = checklist.summary.map((item) => {
    const rules = item.blocks.flatMap((k) => byKey.get(k)?.rules ?? []);
    const months: SummaryResult["months"] = {};
    for (const m of periodMonths) {
      const here = rules.map((r) => r.months[m.key]).filter((r): r is MonthResult => !!r);
      months[m.key] = {
        status: here.length ? combine(here.map((r) => r.status)) : "na",
        count: here.reduce((s, r) => (r.status === "exception" ? s + Math.max(1, r.findings.length) : s), 0),
      };
    }
    // one block says why in words; several (the salary list) only say how many are not in this company's books
    const noted = rules.filter((r) => r.note);
    const notes =
      item.blocks.length > 1 && noted.length > 0
        ? [`${new Set(noted.map((r) => r.id.split(".")[0])).size} of ${item.blocks.length} lines are not in this company's books or are manual checks`]
        : [...new Set(noted.map((r) => r.note as string))];
    return {
      head: item.head,
      checklist: item.checklist,
      status: combine(rules.map((r) => r.status)),
      exceptionCount: rules.reduce((s, r) => s + r.exceptionCount, 0),
      months,
      notes,
    };
  });

  const totals: Record<RuleStatus, number> = { pass: 0, exception: 0, manual: 0, na: 0, pending: 0 };
  for (const b of blocks) for (const r of b.rules) totals[r.status]++;

  return {
    entityName: entity.name,
    fyStartYear,
    periodLabel,
    asOf,
    months: reviewMonths,
    blocks,
    summary,
    unruledHeads: checklist.unruled,
    totals,
  };
}

/**
 * The review for the period the header picker has chosen - the same window the page and its download both
 * read, so the file always matches the screen it came from.
 */
export async function buildLedgerReviewForSelectedPeriod(entity: Entity): Promise<LedgerReview | null> {
  const availableYears = await getAvailableFinancialYears(entity.memberIds);
  if (availableYears.length === 0) return null;
  const preview = await getReportingPeriod(entity, availableYears);
  const writtenTo = await ledgerWrittenTo(entity.memberIds, preview.fyStartYear);
  const period = await getReportingPeriod(entity, availableYears, writtenTo);
  return buildLedgerReview({
    entity,
    fyStartYear: period.fyStartYear,
    periodMonths: period.periodMonths,
    periodLabel: period.label,
    writtenTo,
    periodEnd: period.end,
  });
}
