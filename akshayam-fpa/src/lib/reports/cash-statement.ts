import { query, queryOne } from "@/lib/db";
import { listAllEntities, type Entity } from "@/lib/entity";
import { fyBounds, fyMonths, type FyMonth } from "@/lib/period";
import { collectionByMonthAndVertical } from "@/lib/reports/budget";
import { ledgerWrittenTo } from "@/lib/reporting-period";
import { buildBalanceSheet } from "@/lib/reports/statements";
import { ROWS, scorecardRowCodeFor } from "@/lib/reports/scorecard";
import {
  collectionBudgetRatio,
  hasRevisedBudget,
  revisedBudgetForVertical,
} from "@/lib/reports/scorecard-budget";
import {
  NAMED_HEADS,
  OTHER_REST,
  buildLayout,
  cashBalances,
  computeTotals,
  lastActualMonthKey,
  emptyLineValues,
  lineRows,
  type CashRow,
  type ExpenseHead,
  type LineValues,
} from "@/lib/cash-statement-calc";
import {
  aliasHeadCode,
  headLineFor,
  headLinesOf,
  isCustomerRefundHead,
  vendorKey,
  type CashFlowKind,
  type HeadLine,
  type VendorHead,
} from "@/lib/vendor-heads";

/**
 * The cash statement, direct method: what came in and what went out, month by month.
 *
 * Actuals are the ledger's own postings to the bank and cash accounts, classed by what the other
 * side of each entry is. Every posting to a cash account is taken, so the closing cash ties to the
 * bank accounts by construction; what cannot be classed lands on "other payments" rather than being
 * dropped.
 *
 *  - Receipts from customers are broken up by the vertical the receipt is tagged to.
 *  - Payments are by head of expense. A payment of an expense (rent, electricity) is that head; a
 *    payment against a payable - Accounts Payable, prepaid expenses, a credit card, which is how
 *    most vendors are paid - is shared out across the heads by what the year has spent on each,
 *    because the ledger does not tie a payment to the bills it settles.
 *  - The export does not number every transaction (TDS and GST payments, expenses and transfers
 *    carry none), so for those the other side is found by the amount, on the same day and of the
 *    same kind, and what is left over is shared in proportion.
 *
 * The forecast, for the months after the last one posted, starts from the budget - collections at
 * 108% of the revised revenue budget (Akshayam 104%) by vertical, each group of expense (team cost, direct cost,
 * overheads) shared over its heads by what the year has spent on each - or from nil for the
 * statutory payments, and any cell can be overwritten (kept in cash_forecast_inputs). The group is
 * the sum of its companies, read only.
 */

export interface CashStatementMonth {
  key: string;
  label: string;
  /** a forecast month: after the last one the ledger has posted */
  forecast: boolean;
}

/** One payment to a vendor and the bills it was applied to - to check a head of expense against the bills. */
export interface BillPayment {
  company: string;
  payee: string;
  /** the payment's date and its own number */
  date: string;
  number: string;
  /** what left the bank */
  paid: number;
  matches: { bill: string; billDate: string; amount: number; heads: string }[];
  /** the part of it no bill in the ledger could take */
  unmatched: number;
}

/**
 * A collection against an invoice billed outside the books. It is in the verticals' collections (the Collections
 * tab counts it) but no money reached the bank for it, so the statement takes it off on a line of its own.
 */
export interface OsbReceipt {
  company: string;
  month: string;
  date: string;
  customer: string;
  /** what the payment was allocated to fees and reimbursement recoveries: the part that is in the statement's lines */
  amount: number;
}

/** A payment of the payments upload that Collections does not count in full (an advance, unused credit, a part with no invoice). */
export interface UncountedReceipt {
  company: string;
  month: string;
  date: string;
  number: string;
  customer: string;
  /** what the payments upload has for it */
  upload: number;
  /** the part Collections counts as fee */
  fee: number;
  /** the part counted as a reimbursement recovery */
  reimbursement: number;
  /** upload less fee less reimbursement: what is left out of Collections */
  left: number;
}

/** A refund paid back to a customer, and the vertical it was netted against (null: none found, it stays on the balancing line). */
export interface CustomerRefund {
  company: string;
  month: string;
  date: string;
  customer: string;
  /** negative: money out */
  amount: number;
  vertical: string | null;
  /** where it is not netted against a vertical, why (the part that repays the customer's advance) */
  note?: string;
}

/** A customer receipt the bank ledger and the payments upload do not agree on: what makes the balancing line. */
export interface ReceiptDifference {
  company: string;
  date: string;
  customer: string;
  /** what the bank ledger has for the customer that day (null: nothing) */
  bank: number | null;
  /** what the payments upload has (null: nothing) */
  upload: number | null;
  /** bank less upload */
  difference: number;
  /** the receipt went to a customer's Unadjusted credit account: an advance, shown on the Customer advances line */
  advance?: boolean;
}

/** Money a customer paid in advance of an invoice, or an advance paid back to them: the Customer advances line. */
export interface CustomerAdvance {
  company: string;
  month: string;
  date: string;
  customer: string;
  /** received: positive; paid back: negative */
  amount: number;
  kind: "received" | "refunded";
}

/** A payment that is on the "Other payments" line, and why it is not on a head of expense. */
export interface OtherPayment {
  company: string;
  date: string;
  /** who the bank paid, where the ledger names them */
  payee: string;
  /** the kind of transaction in the ledger, e.g. vendor_payment, expense, transfer_fund */
  txnType: string;
  /** the account on the other side of the bank entry */
  account: string;
  amount: number;
  reason: string;
}

/** A party paid under a line of the statement, month by month (a payment line holds what was paid, positive). */
export interface PartyRow {
  name: string;
  /** the party is in the vendor list; null where the entry names no party (a petty cash voucher, an account) */
  listed: boolean | null;
  values: Record<string, number>;
}

export interface CashStatementResult {
  fyStartYear: number;
  months: CashStatementMonth[];
  /** the latest ledger date, or null if nothing is posted this year */
  writtenTo: string | null;
  layout: CashRow[];
  /** what is shown: actuals for the posted months, the forecast (keyed, else the default) after */
  values: LineValues;
  /** the budget-based start of each forecast cell, before anything keyed */
  defaults: LineValues;
  /** forecast cells that have been keyed over their default: line -> month keys */
  edited: Record<string, string[]>;
  /** cash at the start of the year */
  openingCash: number;
  /** the actual closing cash against the bank accounts, or null with no actual month */
  reconciliation: { statement: number; ledger: number; gap: number } | null;
  /** a company's statement can be edited; the group's is the sum of its companies */
  editable: boolean;
  /** the closing cash of the last actual month against the Balance Sheet's cash at the same date */
  balanceSheetCheck: {
    statement: number;
    balanceSheet: number;
    gap: number;
    /** every actual month's closing cash against the Balance Sheet's, the months that differ first */
    months: { key: string; label: string; statement: number; balanceSheet: number; gap: number }[];
  } | null;
  /** the vendor payments of the actual months, each with the bills it was applied to */
  billPayments: BillPayment[];
  /** what is on the Other payments line, item by item */
  otherPayments: OtherPayment[];
  /** the parties paid under each line (by line code), largest first - the actual months */
  parties: Record<string, PartyRow[]>;
  /** the company's vendor lists are in use: the heads are the lists' */
  vendorList: boolean;
  /** the customer receipts of the actual months the bank ledger and the payments upload disagree on */
  receiptDifferences: ReceiptDifference[];
  /** payments of the upload Collections does not count in full, and the refunds to customers: the parts of the balancing line */
  uncountedReceipts: UncountedReceipt[];
  customerRefunds: CustomerRefund[];
  /** the collections against invoices billed outside the books (OSB) in the actual months: in Collections, never at the bank */
  osbReceipts: OsbReceipt[];
  /** the customer advances received and paid back in the actual months: a line of their own, out of the balancing line */
  customerAdvances: CustomerAdvance[];
}

/* ---------- classing a posting ---------- */

interface Account {
  id: number;
  name: string;
  zoho_type: string | null;
  group_code: string | null;
  cf_category: string | null;
}

const EXPENSE_GROUPS = ["direct_cost", "establishment_cost", "overheads"];

/** The head of expense an account belongs to: one of the named heads, or "head:<account name>". */
export function headOf(accountName: string): string {
  const n = accountName.toLowerCase();
  if (/salar|stipend|wages?\b|incentive|bonus/.test(n)) return "salaries";
  if (/professional\s*fee/.test(n)) return "professional";
  if (/consult/.test(n)) return "consultants";
  // The rent expense account is the office's; any other rent (a flat, equipment, a branch) is not.
  if (/^rent( expense)?$/.test(n.trim())) return "rent_acct";
  if (/\brent|rental/.test(n)) return "other_rent";
  if (/electric/.test(n)) return "electricity";
  if (/accounting/.test(n)) return "accounting";
  return `head:${accountName.trim()}`;
}

/** The office's two landlords: only what is paid to them is office rent. */
const OFFICE_LANDLORDS = /sethupathy|sangeetha/i;

/** Rent is office rent when it is paid to the office's landlords, and other rent when it is paid to anyone else. */
function rentTarget(code: string, payee: string | null | undefined): string {
  if (code !== "rent" && code !== "other:rent") return code;
  return OFFICE_LANDLORDS.test(payee ?? "") ? "rent" : "other:rent";
}

type Target =
  | { kind: "line"; code: string }
  | { kind: "customers"; vertical: number | null }
  | { kind: "expense"; head: string }
  | { kind: "pool" };

/** Where a posting to cash goes, from the transaction and the other side. */
export function classify(txnType: string, a: Account | null): Target {
  const tx = txnType.toLowerCase();
  const name = (a?.name ?? "").toLowerCase();
  const type = (a?.zoho_type ?? "").toLowerCase();
  const group = a?.group_code ?? "";

  // A customer's payment is a receipt whatever it settles: invoices, an advance, the TDS they deducted.
  if (tx.startsWith("customer_payment") || tx === "customer_refund") return { kind: "customers", vertical: null };
  if (/inter[\s-]*(concern|company)/.test(name)) {
    return { kind: "line", code: "intercompany" };
  }
  if (name.startsWith("unadjusted credit") || name === "unearned revenue" || type === "accounts_receivable") {
    return { kind: "customers", vertical: null };
  }
  if (tx === "owner_drawings" || tx === "owner_contribution" || type === "equity") return { kind: "line", code: "drawings" };
  if (name.includes("professional tax")) return { kind: "line", code: "prof_tax" };
  if (name.includes("advance tax") || name.includes("income tax")) return { kind: "line", code: "advance_tax" };
  if (/\b(pf|epf|esi|esic|provident)\b/.test(name)) return { kind: "line", code: "pf_esi" };
  if (name.includes("tds")) return { kind: "line", code: "tds" };
  if (name.includes("gst") && !name.startsWith("input")) return { kind: "line", code: "gst" };
  if (name.startsWith("input")) return { kind: "pool" }; // GST on an expense, paid with it
  if (name.includes("salar")) return { kind: "expense", head: "salaries" };
  if (group === "reimbursements" || name.includes("reimburs")) return { kind: "line", code: "reimbursements" };
  if (group === "finance_cost" || name.includes("bank charges") || name.includes("bank fees")) {
    return { kind: "line", code: "interest" };
  }
  if (a?.cf_category === "investing" || type === "fixed_asset") {
    // A mutual fund is not an asset purchased: an account of the investments group, or a current asset the chart
    // marks investing. A fund account is not always typed "other current asset" (one that came in from the ledger
    // as a plain "asset" is typed so, with only its group to show it is a current asset), so the group counts too.
    const fund =
      group === "investments" ||
      (a?.cf_category === "investing" && type !== "fixed_asset" && (type === "other_current_asset" || group === "other_ca"));
    return { kind: "line", code: fund ? "investments" : "investing" };
  }
  if (type === "income" || type === "other_income" || group === "other_income") return { kind: "line", code: "other_receipts" };
  if (EXPENSE_GROUPS.includes(group) || group === "osb_expenses") return { kind: "expense", head: headOf(a!.name) };
  if (type === "expense" || type === "other_expense") return { kind: "expense", head: headOf(a!.name) };
  // Paid against what is owed: vendors, prepaid expenses, a credit card.
  if (type === "accounts_payable" || type === "other_current_asset") return { kind: "pool" };
  return { kind: "line", code: "other_payments" };
}

/* ---------- the cash legs of a company ---------- */

interface CashLeg {
  m: string;
  /** the day of the posting */
  d: string;
  txnType: string;
  account: Account | null;
  verticalId: number | null;
  /** the cash effect: positive in, negative out */
  cash: number;
  /** paid to (or received from) a partner: the payee is one whose bills are booked to a partner's current account */
  partner?: boolean;
  /** who the bank paid, as the ledger names the payee */
  payee?: string | null;
  /** the payment's own number - the number of the bill it pays, in this ledger's export */
  txnNumber?: string | null;
  /** a payment to a vendor, taken whole (not leg by leg): classed by who was paid */
  whole?: boolean;
}

/**
 * The payees of the partners: whoever the bills booked to a partner's current account are made out to
 * ("Bhuvana Raman", "Mr. Jayanth Viswanathan"). A partner's salary, drawings and variable pay are
 * billed to the current account and then paid from the bank like any bill, against Accounts Payable
 * or prepaid expenses - so what the bank shows is found by the payee, not by the account it clears.
 */
async function partnerPayees(entityId: number): Promise<Set<string>> {
  const rows = await query<{ payee: string }>(
    `select distinct lower(btrim(g.description)) as payee
       from gl_entries g join accounts a on a.id = g.account_id
      where g.entity_id = $1 and a.zoho_type = 'equity' and a.name ilike '%current a%'
        and g.txn_type = 'bill' and coalesce(btrim(g.description), '') <> ''`,
    [entityId],
  );
  return new Set(rows.map((r) => r.payee));
}

async function loadAccounts(entityId: number): Promise<Map<number, Account>> {
  const rows = await query<Account>(
    "select id, name, zoho_type, group_code, cf_category from accounts where entity_id = $1",
    [entityId],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

async function loadCashLegs(
  entityId: number,
  start: string,
  end: string,
  accounts: Map<number, Account>,
  payees: Set<string>,
): Promise<CashLeg[]> {
  const legs: CashLeg[] = [];

  /* Numbered transactions: the other legs are found by number, type and date. What the other legs do
     not account for (a leg posted to another company) stays on the cash side, unclassed. */
  const numbered = await query<{
    m: string;
    d: string;
    txn_type: string;
    account_id: number | null;
    vertical_id: number | null;
    bank_desc: string | null;
    whole: boolean;
    txn_number: string | null;
    cash: number;
  }>(
    `with cashacc as (
       select id from accounts where entity_id = $1 and group_code = 'cash'
     ),
     bank as (
       select g.txn_type, g.txn_number, g.txn_date, sum(g.debit - g.credit) as net,
              -- the vertical for a leg with none of its own: the bank leg's, else (a customer's payment) the one
              -- the payments upload allocated most of the receipt to
              coalesce(max(g.vertical_id), max(pv.vertical_id)) as bank_v,
              -- who the bank leg is made out to
              max(lower(btrim(g.description))) filter (where a0.group_code = 'cash') as bank_desc
         from gl_entries g
         join accounts a0 on a0.id = g.account_id
         left join lateral (
           select coalesce(p.vertical_id, (
                    select a.vertical_id from payment_allocations a
                     where a.payment_id = p.id and a.vertical_id is not null
                     group by a.vertical_id order by sum(a.amount_base) desc limit 1)) as vertical_id
             from payments p
            where g.txn_type = 'customer_payment' and p.entity_id = $1 and p.payment_number = g.txn_number
            limit 1
         ) pv on true
        where g.entity_id = $1 and g.txn_date between $2 and $3
          and g.account_id in (select id from cashacc)
          and coalesce(g.txn_number, '') <> ''
        group by 1, 2, 3
     ),
     -- A payment to a vendor (or a refund from one) is taken whole, as the bank had it, and classed by who it was:
     -- the legs it clears (what is owed, the TDS held back) say nothing of what it was for.
     bank_x as (
       select b.*, (b.txn_type like 'vendor%' and coalesce(b.bank_desc, '') <> '') as whole from bank b
     ),
     other as (
       select b.txn_type, b.txn_number, b.txn_date, o.account_id,
              coalesce(o.vertical_id, b.bank_v) as vertical_id, b.bank_desc, sum(o.debit - o.credit) as amt
         from bank_x b
         join gl_entries o
           on o.entity_id = $1 and o.txn_type = b.txn_type and o.txn_number = b.txn_number
          and o.txn_date = b.txn_date and o.account_id not in (select id from cashacc)
        where not b.whole
        group by 1, 2, 3, 4, 5, 6
     ),
     resid as (
       select b.txn_type, b.txn_date, b.bank_v, b.bank_desc, b.net + coalesce(sum(l.amt), 0) as residual
         from bank_x b
         left join other l on l.txn_type = b.txn_type and l.txn_number = b.txn_number and l.txn_date = b.txn_date
        where not b.whole
        group by b.txn_type, b.txn_number, b.txn_date, b.net, b.bank_v, b.bank_desc
     )
     select to_char(txn_date, 'YYYY-MM') as m, txn_date::text as d, txn_type, account_id, vertical_id, bank_desc, whole, txn_number,
            sum(cash)::float8 as cash
       from (
         select txn_type, txn_date, account_id, vertical_id, bank_desc, false as whole, null::text as txn_number, -amt as cash from other
         union all
         select txn_type, txn_date, null::int, bank_v, bank_desc, false, null::text, residual from resid where abs(residual) > 0.004
         union all
         select txn_type, txn_date, null::int, bank_v, bank_desc, true, txn_number::text, net from bank_x where whole
       ) x
      group by 1, 2, 3, 4, 5, 6, 7, 8`,
    [entityId, start, end],
  );
  for (const r of numbered) {
    legs.push({
      m: r.m,
      d: r.d,
      txnType: r.txn_type,
      account: r.account_id ? (accounts.get(r.account_id) ?? null) : null,
      verticalId: r.vertical_id,
      cash: Number(r.cash),
      partner: !!r.bank_desc && payees.has(r.bank_desc),
      payee: r.bank_desc,
      whole: r.whole,
      txnNumber: r.txn_number,
    });
  }

  /* Transactions with no number (TDS and GST payments, expenses, transfers, drawings): pooled by kind
     and day. A cash leg is matched to the other leg of the same amount; what is left of the day's
     cash is shared over the legs left, in proportion; with none left it stays unclassed. */
  const bankLegs = await query<{ txn_type: string; d: string; net: number; payee: string | null }>(
    `select g.txn_type, g.txn_date::text as d, (g.debit - g.credit)::float8 as net, lower(btrim(g.description)) as payee
       from gl_entries g join accounts a on a.id = g.account_id
      where g.entity_id = $1 and g.txn_date between $2 and $3
        and a.group_code = 'cash' and coalesce(g.txn_number, '') = ''`,
    [entityId, start, end],
  );
  if (bankLegs.length > 0) {
    const others = await query<{ txn_type: string; d: string; account_id: number; vertical_id: number | null; amt: number }>(
      `select g.txn_type, g.txn_date::text as d, g.account_id, g.vertical_id, (g.debit - g.credit)::float8 as amt
         from gl_entries g join accounts a on a.id = g.account_id
        where g.entity_id = $1 and g.txn_date between $2 and $3
          and a.group_code is distinct from 'cash' and coalesce(g.txn_number, '') = ''
          and (g.txn_type, g.txn_date) in (
                select g2.txn_type, g2.txn_date from gl_entries g2 join accounts a2 on a2.id = g2.account_id
                 where g2.entity_id = $1 and g2.txn_date between $2 and $3
                   and a2.group_code = 'cash' and coalesce(g2.txn_number, '') = '')`,
      [entityId, start, end],
    );
    const pools = new Map<string, { bank: number[]; others: { account_id: number; vertical_id: number | null; amt: number; used: boolean }[] }>();
    const pool = (t: string, d: string) => {
      const key = `${t}|${d}`;
      let p = pools.get(key);
      if (!p) pools.set(key, (p = { bank: [], others: [] }));
      return p;
    };
    for (const b of bankLegs) {
      if (b.payee && payees.has(b.payee)) {
        legs.push({ m: b.d.slice(0, 7), d: b.d, txnType: b.txn_type, account: null, verticalId: null, cash: Number(b.net), partner: true });
      } else if (b.payee && b.txn_type.startsWith("vendor")) {
        // A payment to (or refund from) a vendor with no number: taken whole, by who it was.
        legs.push({ m: b.d.slice(0, 7), d: b.d, txnType: b.txn_type, account: null, verticalId: null, cash: Number(b.net), payee: b.payee, whole: true });
      } else {
        pool(b.txn_type, b.d).bank.push(Number(b.net));
      }
    }
    for (const o of others) pool(o.txn_type, o.d).others.push({ account_id: o.account_id, vertical_id: o.vertical_id, amt: Number(o.amt), used: false });

    for (const [key, p] of pools) {
      const [txnType, d] = key.split("|");
      const m = d.slice(0, 7);
      const push = (leg: { account_id: number; vertical_id: number | null } | null, cash: number) =>
        legs.push({
          m,
          d,
          txnType,
          account: leg ? (accounts.get(leg.account_id) ?? null) : null,
          verticalId: leg?.vertical_id ?? null,
          cash,
        });

      let remaining = 0;
      for (const net of p.bank) {
        // cash out is matched by a debit of the same amount, cash in by a credit
        const match = p.others.find((o) => !o.used && Math.abs(o.amt - -net) < 0.011);
        if (match) {
          match.used = true;
          push(match, net);
        } else {
          remaining += net;
        }
      }
      if (Math.abs(remaining) < 0.005) continue;
      const eligible = p.others.filter((o) => !o.used && (remaining < 0 ? o.amt > 0 : o.amt < 0));
      const total = eligible.reduce((s, o) => s + Math.abs(o.amt), 0);
      if (eligible.length === 0 || total === 0) {
        push(null, remaining);
      } else {
        for (const o of eligible) push(o, (remaining * Math.abs(o.amt)) / total);
      }
    }
  }
  return legs;
}

/** The vendor list of a company: its vendors by the name the ledger writes a payee. */
async function loadVendors(entityId: number): Promise<Map<string, VendorHead>> {
  const rows = await query<{ vendor_name: string; vendor_key: string; head: string; cash_flow: string; credit_card: boolean }>(
    "select vendor_name, vendor_key, head, cash_flow, credit_card from vendor_heads where entity_id = $1",
    [entityId],
  );
  return new Map(
    rows.map((r) => [
      r.vendor_key,
      { name: r.vendor_name, head: r.head, cashFlow: r.cash_flow as CashFlowKind, creditCard: r.credit_card },
    ]),
  );
}

/** A payee as the ledger writes it ("m/s dsc traders"), for showing: each word capitalised. */
const prettyParty = (key: string) => key.replace(/\b([a-z])/g, (c) => c.toUpperCase());

/* ---------- what the year has spent on each head ---------- */

interface Weights {
  /** by head code (before folding to the notable ones), the P&L expense of the year to date */
  byHead: Map<string, number>;
  /** by group, then head code */
  byGroup: Map<string, Map<string, number>>;
}

async function expenseWeights(entityId: number, start: string, end: string | null): Promise<Weights> {
  const w: Weights = { byHead: new Map(), byGroup: new Map() };
  if (!end) return w;
  const rows = await query<{ name: string; group_code: string; amt: number }>(
    `select a.name, a.group_code, sum(g.debit - g.credit)::float8 as amt
       from gl_entries g join accounts a on a.id = g.account_id
      where g.entity_id = $1 and g.txn_date between $2 and $3
        and a.statement = 'pnl' and a.group_code = any($4::text[])
      group by 1, 2
     having sum(g.debit - g.credit) > 0`,
    [entityId, start, end, EXPENSE_GROUPS],
  );
  for (const r of rows) {
    const head = headOf(r.name);
    w.byHead.set(head, (w.byHead.get(head) ?? 0) + Number(r.amt));
    const g = w.byGroup.get(r.group_code) ?? new Map<string, number>();
    g.set(head, (g.get(head) ?? 0) + Number(r.amt));
    w.byGroup.set(r.group_code, g);
  }
  return w;
}

/** The few other heads worth a line of their own, largest first. */
function notableHeads(byHead: Map<string, number>): ExpenseHead[] {
  const named = new Set(NAMED_HEADS.map((h) => h.code));
  return [...byHead.entries()]
    .filter(([code]) => !named.has(code) && code.startsWith("head:"))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([code]) => ({ code, label: code.slice(5) }));
}

interface Hints {
  notable: ExpenseHead[];
  /** the accounts folded into "all other expenses", largest first */
  others: ExpenseHead[];
  verticals: { code: string; label: string }[];
}

async function verticalsWithReceipts(entityIds: number[], start: string, end: string | null) {
  if (!end) return [];
  return query<{ code: string; name: string }>(
    `select distinct v.code, v.name
       from verticals v
      where v.entity_id = any($1::int[]) and v.is_active
        and exists (select 1 from gl_entries g
                     where g.vertical_id = v.id and g.txn_type = 'customer_payment'
                       and g.txn_date between $2 and $3)
      order by v.code`,
    [entityIds, start, end],
  );
}

/** The lines the statement shows for these companies: the heads and the verticals worth a line. */
async function hintsFor(companies: Entity[], fy: number, actualEnd: string | null, vendorLines: HeadLine[]): Promise<Hints> {
  const { start } = fyBounds(fy);
  const byHead = new Map<string, number>();
  for (const c of companies) {
    const w = await expenseWeights(c.id, start, actualEnd);
    for (const [h, v] of w.byHead) byHead.set(h, (byHead.get(h) ?? 0) + v);
  }

  const withReceipts = await verticalsWithReceipts(companies.map((c) => c.id), start, actualEnd);
  const found = new Map(withReceipts.map((v) => [v.code, v.name]));
  // and those the payments upload allocated fee receipts to
  if (actualEnd) {
    const collected = await collectionByMonthAndVertical({
      entityIds: companies.map((c) => c.id),
      verticalIds: null,
      verticalId: null,
      window: { start, end: actualEnd },
    });
    for (const c of collected) if (c.code && c.name && !found.has(c.code)) found.set(c.code, c.name);
  }
  // Verticals the revised budget gives a collection budget to, though nothing has been received yet.
  if (hasRevisedBudget(fy)) {
    const budgeted = await query<{ code: string; name: string; slug: string }>(
      `select v.code, v.name, e.slug from verticals v join entities e on e.id = v.entity_id
        where v.entity_id = any($1::int[]) and v.is_active`,
      [companies.map((c) => c.id)],
    );
    const fyEnd = fyBounds(fy).end;
    for (const v of budgeted) {
      const b = revisedBudgetForVertical(v.slug, v.code, start, fyEnd);
      if (b && b.collection > 0 && !found.has(v.code)) found.set(v.code, v.name);
    }
  }
  const order = (code: string) => {
    const rc = scorecardRowCodeFor(code);
    const i = rc ? ROWS.findIndex((r) => r.code === rc) : -1;
    return i === -1 ? 999 : i;
  };
  // Named as the Collections tab names them ("Vijay - Disputes, Litigation & Resolution"), where the budget does.
  const display = await query<{ code: string; label: string }>(
    `select v.code, max(b.display_name) as label
       from budgets b join verticals v on v.id = b.vertical_id
      where b.entity_id = any($1::int[]) and b.fy_start_year = $2 and b.measure = 'collection' and b.display_name is not null
      group by v.code`,
    [companies.map((c) => c.id), fy],
  );
  const named = new Map(display.map((d) => [d.code, d.label]));
  const verticals = [...found.entries()]
    .map(([code, label]) => ({ code, label: named.get(code) ?? label }))
    .sort((a, b) => order(a.code) - order(b.code) || a.label.localeCompare(b.label));
  // With a vendor list its heads replace the notable ones; an account that belongs to none of them is one of the others.
  const vendorOn = vendorLines.length > 0;
  const notable = vendorOn ? [] : notableHeads(byHead);
  // (the list has no Electricity of its own: an electricity account is its own line under all other expenses unless a head of the list takes it)
  const shown = new Set([
    ...NAMED_HEADS.filter((h) => !vendorOn || h.code !== "electricity").map((h) => h.code),
    ...notable.map((h) => h.code),
  ]);
  const others = [...byHead.entries()]
    .filter(([code]) => (code.startsWith("head:") || (vendorOn && code === "electricity")) && !shown.has(code))
    .filter(([code]) => !(vendorOn && aliasHeadCode(code, vendorLines)))
    .sort((a, b) => b[1] - a[1])
    .map(([code]) =>
      code === "electricity" ? { code: "other:Electricity", label: "Electricity" } : { code: `other:${code.slice(5)}`, label: code.slice(5) },
    );
  return { notable, others, verticals };
}

/**
 * Which of a bill's expense lines its GST was charged on. A bill's GST is one figure in the ledger, not a
 * figure per line; if a bill has a taxed line and an exempt one (maintenance and electricity), the GST
 * belongs to the taxed one. It is found as the lines whose total at a standard rate (18, 12, 5, 28%) is
 * the GST - and only when that is the single way to make it. Null when it is not clear.
 */
function gstLines(entries: [string, number][], gst: number): number[] | null {
  const n = entries.length;
  if (n < 2 || n > 10) return null;
  for (const rate of [0.18, 0.12, 0.05, 0.28]) {
    const hits: number[] = [];
    for (let mask = 1; mask < 1 << n; mask++) {
      let sum = 0;
      for (let i = 0; i < n; i++) if (mask & (1 << i)) sum += entries[i][1];
      if (Math.abs(sum * rate - gst) <= Math.max(1, gst * 0.002)) hits.push(mask);
    }
    if (hits.length === 1) return entries.map((_, i) => i).filter((i) => hits[0] & (1 << i));
    if (hits.length > 1) return null;
  }
  return null;
}

/**
 * The receipts behind the "Advances and other receipts" line: the bank's receipts from customers against the
 * payments upload's, day by day. A receipt is matched by its amount on the day, else by the customer's name
 * on the day; what is left, or differs, is listed.
 */
async function receiptDifferencesFor(entityId: number, company: string, start: string, end: string): Promise<ReceiptDifference[]> {
  const bank = await query<{ d: string; label: string; amt: number; adv: boolean }>(
    `select g.txn_date::text as d,
            case when g.txn_type = 'transfer_fund'
                 then coalesce((select string_agg(distinct oa.name, ' / ')
                                  from gl_entries o join accounts oa on oa.id = o.account_id
                                 where o.entity_id = g.entity_id and o.txn_type = g.txn_type and o.txn_date = g.txn_date
                                   and coalesce(o.txn_number, '') = coalesce(g.txn_number, '')
                                   and oa.group_code is distinct from 'cash'), 'Transfer')
                 else btrim(coalesce(g.description, '')) end as label,
            sum(g.debit - g.credit)::float8 as amt,
            bool_and(exists (select 1 from gl_entries o join accounts oa on oa.id = o.account_id
                              where o.entity_id = g.entity_id and o.txn_type = g.txn_type and o.txn_date = g.txn_date
                                and coalesce(o.txn_number, '') = coalesce(g.txn_number, '')
                                and oa.name ilike 'unadjusted credit%' and o.credit > o.debit)) as adv
       from gl_entries g join accounts a on a.id = g.account_id
      where g.entity_id = $1 and a.group_code = 'cash' and g.txn_type in ('customer_payment', 'transfer_fund')
        and g.txn_date between $2 and $3
      group by 1, 2
     having abs(sum(g.debit - g.credit)) > 0.5`,
    [entityId, start, end],
  );
  const upload = await query<{ d: string; label: string; amt: number }>(
    `select p.payment_date::text as d, btrim(coalesce(p.customer_name, '')) as label, sum(p.amount_base)::float8 as amt
       from payments p
      where p.entity_id = $1 and p.payment_date between $2 and $3 and not p.is_osb
      group by 1, 2
     having abs(sum(p.amount_base)) > 0.5`,
    [entityId, start, end],
  );

  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const left = { bank: [...bank], upload: [...upload] };
  // 1. the same amount on the same day
  for (const b of [...left.bank]) {
    const u = left.upload.find((x) => x.d === b.d && Math.abs(x.amt - b.amt) < 0.5);
    if (u) {
      left.bank.splice(left.bank.indexOf(b), 1);
      left.upload.splice(left.upload.indexOf(u), 1);
    }
  }
  const out: ReceiptDifference[] = [];
  // 2. the same customer on the same day, for a different amount
  for (const b of [...left.bank]) {
    const u = left.upload.find((x) => x.d === b.d && norm(x.label) === norm(b.label) && norm(b.label) !== "");
    if (u) {
      left.bank.splice(left.bank.indexOf(b), 1);
      left.upload.splice(left.upload.indexOf(u), 1);
      out.push({ company, date: b.d, customer: b.label, bank: b.amt, upload: u.amt, difference: b.amt - u.amt, advance: b.adv });
    }
  }
  // 3. what is on one side only
  for (const b of left.bank) out.push({ company, date: b.d, customer: b.label || "(no name)", bank: b.amt, upload: null, difference: b.amt, advance: b.adv });
  for (const u of left.upload) out.push({ company, date: u.d, customer: u.label || "(no name)", bank: null, upload: u.amt, difference: -u.amt });
  return out.sort((a, b) => a.date.localeCompare(b.date) || Math.abs(b.difference) - Math.abs(a.difference));
}

/** The collections against outside-the-books invoices, by payment: the part allocated, which the statement's lines already hold. */
async function osbReceiptsFor(entityId: number, company: string, start: string, end: string): Promise<OsbReceipt[]> {
  const rows = await query<{ m: string; d: string; c: string; amount: number }>(
    `select to_char(p.payment_date, 'YYYY-MM') as m, p.payment_date::text as d, btrim(coalesce(p.customer_name, '')) as c,
            sum(a.amount_base)::float8 as amount
       from payments p join payment_allocations a on a.payment_id = p.id
      where p.entity_id = $1 and p.is_osb and p.payment_date between $2 and $3
      group by 1, 2, 3
     having abs(sum(a.amount_base)) > 0.5
      order by 2, 4 desc`,
    [entityId, start, end],
  );
  return rows.map((r) => ({ company, month: r.m, date: r.d, customer: r.c || "(no name)", amount: Number(r.amount) }));
}

/**
 * The payments of the upload that Collections does not count in full: what the upload has for a payment, less
 * the part allocated to fees and to reimbursement recoveries. Each is part of the balancing line.
 */
async function uncountedReceiptsFor(entityId: number, company: string, start: string, end: string): Promise<UncountedReceipt[]> {
  const rows = await query<{ m: string; d: string; n: string; c: string; upload: number; fee: number; ri: number }>(
    `select to_char(p.payment_date, 'YYYY-MM') as m, p.payment_date::text as d, coalesce(p.payment_number, '') as n,
            btrim(p.customer_name) as c, sum(p.amount_base)::float8 as upload,
            coalesce(sum(al.fee), 0)::float8 as fee, coalesce(sum(al.ri), 0)::float8 as ri
       from payments p
       left join (
         select payment_id,
                sum(case when is_reimbursement then 0 else amount_base end) as fee,
                sum(case when is_reimbursement then amount_base else 0 end) as ri
           from payment_allocations where entity_id = $1 group by payment_id
       ) al on al.payment_id = p.id
      where p.entity_id = $1 and p.payment_date between $2 and $3
      group by 1, 2, 3, 4
     having abs(sum(p.amount_base) - coalesce(sum(al.fee), 0) - coalesce(sum(al.ri), 0)) > 0.5
      order by 2, 5 desc`,
    [entityId, start, end],
  );
  return rows.map((r) => ({
    company,
    month: r.m,
    date: r.d,
    number: r.n,
    customer: r.c,
    upload: Number(r.upload),
    fee: Number(r.fee),
    reimbursement: Number(r.ri),
    left: Number(r.upload) - Number(r.fee) - Number(r.ri),
  }));
}

/* ---------- one company ---------- */

async function companyStatement(
  company: Entity,
  fy: number,
  months: FyMonth[],
  writtenTo: string | null,
  lastActualKey: string | null,
  layout: CashRow[],
  vendors: Map<string, VendorHead>,
  vendorLines: HeadLine[],
): Promise<CashStatementResult> {
  const entityId = company.id;
  const keys = months.map((m) => m.key);
  const { start: fyStart, end: fyEnd } = fyBounds(fy);
  const actualEnd = lastActualKey ? months.find((m) => m.key === lastActualKey)!.end : null;
  const lines = lineRows(layout);
  const codes = new Set(lines.map((l) => l.code));
  const verticalCodes = new Set(lines.filter((l) => l.code.startsWith("customers:")).map((l) => l.code.slice(10)));

  const values = emptyLineValues(layout, keys);
  const defaults = emptyLineValues(layout, keys);
  const add = (v: LineValues, code: string, k: string, amount: number) => {
    if (!v[code]) return;
    if (k in v[code]) v[code][k] += amount;
  };
  /** a head that is not named or notable is one of the accounts under "all other expenses" */
  const fold = (head: string) => {
    // the rent expense account is the office's rent in RBJV (the landlords' company); any other rent is other rent
    if (head === "rent_acct") head = company.slug === "rbjv" ? "rent" : "other_rent";
    if (head === "other_rent") return "other:rent";
    // an account that belongs to a head of the vendor list is that head
    if (vendorLines.length > 0) {
      const listed = aliasHeadCode(head, vendorLines);
      if (listed && codes.has(listed)) return listed;
    }
    if (codes.has(head)) return head;
    const child = head.startsWith("head:") ? `other:${head.slice(5)}` : head === "electricity" ? "other:Electricity" : "";
    return child && codes.has(child) ? child : OTHER_REST;
  };

  /** The line of the statement a vendor's payments go to: its head in the list (a credit card has none). */
  const vendorLine = (payee: string | null | undefined): { code: string; vendor: VendorHead } | null => {
    if (!payee) return null;
    const vendor = vendors.get(vendorKey(payee));
    if (!vendor || vendor.creditCard) return null;
    const line = headLineFor(vendor.head, vendor.cashFlow);
    return line && codes.has(line.code) ? { code: line.code, vendor } : null;
  };

  /* The parties paid under each line, for the actual months: what lines up under a head when it is opened. */
  const partyValues = new Map<string, Map<string, PartyRow>>();
  const recordParty = (code: string, k: string, amount: number, payee: string | null | undefined, label: string) => {
    if (Math.abs(amount) < 0.005) return;
    const key = payee ? vendorKey(payee) : `~${label}`;
    const byParty = partyValues.get(code) ?? new Map<string, PartyRow>();
    const row =
      byParty.get(key) ??
      ({
        name: payee ? (vendors.get(key) ? `${vendors.get(key)!.name}${vendors.get(key)!.creditCard ? " (credit card)" : ""}` : prettyParty(key)) : label,
        listed: payee ? vendors.has(key) : null,
        values: {},
      } as PartyRow);
    row.values[k] = (row.values[k] ?? 0) + amount;
    byParty.set(key, row);
    partyValues.set(code, byParty);
  };

  const [accounts, verticalRows, weights] = await Promise.all([
    loadAccounts(entityId),
    query<{ id: number; code: string }>("select id, code from verticals where entity_id = $1", [entityId]),
    expenseWeights(entityId, fyStart, actualEnd),
  ]);
  const verticalCode = new Map(verticalRows.map((v) => [v.id, v.code]));

  /**
   * What the year's bills were for, by line of the statement: the expense heads, but also what is not an
   * expense (investments, fixed assets) - a payment to a vendor is any of them, and sharing it over the
   * expense heads alone would load them with what is not theirs. Salaries are left out (paid against
   * their own payable, and classed directly), as are the partners' current accounts (found by payee) and
   * GST on a bill (it follows the expense it came with).
   */
  const billWeights = async (): Promise<{
    byPayee: Map<string, Map<string, number>>;
    byNumber: Map<string, Map<string, number>>;
    bills: Map<string, { payee: string; number: string; date: string; mix: Map<string, number>; payable: number }>;
  }> => {
    const rows = await query<{
      payee: string | null;
      number: string | null;
      d: string;
      name: string;
      zoho_type: string | null;
      group_code: string | null;
      cf_category: string | null;
      amt: number;
    }>(
      `select lower(btrim(g.description)) as payee, g.txn_number as number, min(g.txn_date)::text as d, a.name, a.zoho_type, a.group_code, a.cf_category,
              sum(g.debit - g.credit)::float8 as amt
         from gl_entries g join accounts a on a.id = g.account_id
        where g.entity_id = $1 and g.txn_date <= $2 and g.txn_type in ('bill', 'vendor_credit')
          and a.zoho_type not in ('accounts_payable', 'equity') and a.group_code is distinct from 'cash'
        group by 1, 2, 4, 5, 6, 7
       having sum(g.debit - g.credit) > 0`,
      [entityId, actualEnd],
    );
    const byPayee = new Map<string, Map<string, number>>();
    const byNumber = new Map<string, Map<string, number>>();
    const bills = new Map<string, { payee: string; number: string; date: string; mix: Map<string, number>; payable: number }>();
    const gst = new Map<string, number>();
    for (const r of rows) {
      const t = classify("bill", { id: 0, name: r.name, zoho_type: r.zoho_type, group_code: r.group_code, cf_category: r.cf_category });
      let code: string | null = null;
      if (t.kind === "expense") code = fold(t.head);
      else if (t.kind === "line") code = t.code;
      // What a bill is for that is not an expense (an advance to a vendor, a deposit) is another payment;
      // GST on a bill (input credit, reverse charge) follows what it was charged on. A customer's credit, paid back, is a refund.
      else if (t.kind === "pool") code = /input|reverse charge|rcm|gst/i.test(r.name) ? null : "other_payments";
      else if (t.kind === "customers") code = "customers:none";
      // The GST charged on a bill is noted, to be put on the lines it was charged on.
      if (!code && r.number && r.payee && /^input\s*(cgst|sgst|igst)/i.test(r.name)) {
        const key = `${r.payee}|${r.number}`;
        gst.set(key, (gst.get(key) ?? 0) + Number(r.amt));
        continue;
      }
      // Tax held back or charged on a bill is not what the bill was for, and what is paid to the government is
      // its own payment: it never shares out a vendor payment or refund.
      if (code && ["tds", "gst", "advance_tax", "prof_tax", "pf_esi"].includes(code)) continue;
      const line = code ? lines.find((l) => l.code === code) : undefined;
      if (!code || !line) continue;
      // By the bill itself (a payment carries the number of the bill it pays), and by payee, everything
      // the payee was billed for - for a payment that settles several bills, or none we can find.
      if (r.number && r.payee) {
        const key = `${r.payee}|${r.number}`;
        const bill = bills.get(key) ?? { payee: r.payee, number: r.number, date: r.d, mix: new Map<string, number>(), payable: 0 };
        bill.mix.set(code, (bill.mix.get(code) ?? 0) + Number(r.amt));
        if (r.d < bill.date) bill.date = r.d;
        bills.set(key, bill);
      }
      if (r.number) {
        const mix = byNumber.get(r.number) ?? new Map<string, number>();
        mix.set(code, (mix.get(code) ?? 0) + Number(r.amt));
        byNumber.set(r.number, mix);
      }
      if (r.payee) {
        const mix = byPayee.get(r.payee) ?? new Map<string, number>();
        mix.set(code, (mix.get(code) ?? 0) + Number(r.amt));
        byPayee.set(r.payee, mix);
      }
    }
    // The GST of a bill goes to the line(s) it was charged on, so a bill of a taxed and an exempt line is not
    // shared as if both had been taxed.
    for (const [key, tax] of gst) {
      const bill = bills.get(key);
      if (!bill || tax < 0.5) continue;
      const entries = [...bill.mix.entries()].filter(([c, a]) => a > 0.5 && lines.find((l) => l.code === c)?.sign === -1);
      const chosen = entries.length === 1 ? [0] : gstLines(entries, tax);
      if (!chosen) continue;
      const base = chosen.reduce((sum, i) => sum + entries[i][1], 0);
      for (const i of chosen) {
        const [code, amount] = entries[i];
        const add1 = (tax * amount) / base;
        bill.mix.set(code, (bill.mix.get(code) ?? 0) + add1);
        const byNo = byNumber.get(bill.number);
        if (byNo) byNo.set(code, (byNo.get(code) ?? 0) + add1);
        const byPy = byPayee.get(bill.payee);
        if (byPy) byPy.set(code, (byPy.get(code) ?? 0) + add1);
      }
    }
    // What each bill came to payable: the payable accounts' credit, after any TDS held back.
    const payable = await query<{ payee: string; number: string; amt: number }>(
      `select lower(btrim(g.description)) as payee, g.txn_number as number, sum(g.credit - g.debit)::float8 as amt
         from gl_entries g join accounts a on a.id = g.account_id
        where g.entity_id = $1 and g.txn_date <= $2 and g.txn_type = 'bill' and a.zoho_type = 'accounts_payable'
          and coalesce(g.txn_number, '') <> '' and coalesce(btrim(g.description), '') <> ''
        group by 1, 2
       having sum(g.credit - g.debit) > 0`,
      [entityId, actualEnd],
    );
    for (const r of payable) {
      const bill = bills.get(`${r.payee}|${r.number}`);
      if (bill) bill.payable = Number(r.amt);
    }
    return { byPayee, byNumber, bills };
  };

  /**
   * Apply each vendor payment to the bills it paid, and read the head of expense off the bills - the
   * way a person would: find the bill that booked the expense, see how much of it has been paid, and
   * take the payment to that expense. A payment carries the number of the bill it pays; where it does
   * not (or pays more), it goes to that payee's oldest bills still open. What no bill can take is
   * shared over what the payee has been billed for, or - a payee with no bills - is "other payments".
   * Payments are taken from the start of the ledger so a bill part-paid in an earlier month is part-paid.
   */
  const applyPayments = async (mixes: Awaited<ReturnType<typeof billWeights>>) => {
    const labelOf = (code: string) => lines.find((l) => l.code === code)?.label ?? code;
    const heads = (mix: Map<string, number>) => {
      const total = [...mix.values()].reduce((sum, v) => sum + v, 0);
      return [...mix.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([c, w]) => `${labelOf(c)} ${Math.round((w / total) * 100)}%`)
        .join(", ");
    };
    const payments = await query<{ payee: string; d: string; num: string; paid: number }>(
      `select lower(btrim(g.description)) as payee, g.txn_date::text as d, coalesce(g.txn_number, '') as num,
              sum(g.credit - g.debit)::float8 as paid
         from gl_entries g join accounts a on a.id = g.account_id
        where g.entity_id = $1 and g.txn_date <= $2 and a.group_code = 'cash' and g.txn_type = 'vendor_payment'
          and coalesce(btrim(g.description), '') <> ''
        group by 1, 2, 3
       having sum(g.credit - g.debit) > 0
        order by 2, 3`,
      [entityId, actualEnd],
    );

    const open = new Map<string, { number: string; date: string; remaining: number; mix: Map<string, number> }[]>();
    for (const b of mixes.bills.values()) {
      if (b.payable <= 0) continue;
      const list = open.get(b.payee) ?? [];
      list.push({ number: b.number, date: b.date, remaining: b.payable, mix: b.mix });
      open.set(b.payee, list);
    }
    for (const list of open.values()) list.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));

    const alloc = new Map<string, Map<string, number>>();
    const audit: BillPayment[] = [];
    for (const pay of payments) {
      const inYear = pay.d >= fyStart;
      const out = new Map<string, number>();
      const matches: BillPayment["matches"] = [];
      let left = pay.paid;
      const bills = open.get(pay.payee) ?? [];
      const take = (bill: (typeof bills)[number], amount: number) => {
        const x = Math.min(amount, bill.remaining);
        if (x <= 0.004) return 0;
        bill.remaining -= x;
        const total = [...bill.mix.values()].reduce((sum, v) => sum + v, 0);
        for (const [code, w] of bill.mix) out.set(code, (out.get(code) ?? 0) + (x * w) / total);
        matches.push({ bill: bill.number, billDate: bill.date, amount: x, heads: heads(bill.mix) });
        return x;
      };
      // its own bill first, then the oldest still open
      const own = bills.find((b) => b.number === pay.num && b.remaining > 0.004);
      if (own) left -= take(own, left);
      for (const bill of bills) {
        if (left <= 0.004) break;
        left -= take(bill, left);
      }
      let unmatched = 0;
      if (left > 0.004) {
        unmatched = left;
        const mix = mixes.byPayee.get(pay.payee);
        const total = mix ? [...mix.values()].reduce((sum, v) => sum + v, 0) : 0;
        if (mix && total > 0) for (const [code, w] of mix) out.set(code, (out.get(code) ?? 0) + (left * w) / total);
        else out.set("other_payments", (out.get("other_payments") ?? 0) + left);
      }
      if (inYear) {
        const key = `${pay.payee}|${pay.d.slice(0, 7)}|${pay.num}`;
        const into = alloc.get(key) ?? new Map<string, number>();
        for (const [code, v] of out) {
          const to = rentTarget(code, pay.payee);
          into.set(to, (into.get(to) ?? 0) + v);
        }
        alloc.set(key, into);
        audit.push({ company: company.name, payee: pay.payee, date: pay.d, number: pay.num, paid: pay.paid, matches, unmatched });
      }
    }
    return { alloc, audit };
  };

  let billPayments: BillPayment[] = [];
  const otherPayments: OtherPayment[] = [];
  const customerRefunds: CustomerRefund[] = [];
  const customerAdvances: CustomerAdvance[] = [];

  /* ----- actuals ----- */
  if (actualEnd) {
    const legs = await loadCashLegs(entityId, fyStart, actualEnd, accounts, await partnerPayees(entityId));
    const mixes = await billWeights();
    const applied = await applyPayments(mixes);
    billPayments = applied.audit;
    /**
     * Share a payment of `amount` (positive, paid out) over what its bill - or, failing that, its payee's
     * bills - were for. With no bill to go by it is "other payments": spreading it over the year's bills
     * would put some of it on rent, and a recurring payment would no longer read as the same each month.
     */
    // the party of the leg being classed, for the breakup under each line
    let curPayee: string | null = null;
    let curLabel = "(no payee named)";
    const addp = (code: string, k: string, amount: number) => {
      add(values, code, k, amount);
      if (!code.startsWith("customers")) recordParty(code, k, amount, curPayee, code === "investments" ? curLabel.replace(" (no payee named)", "") : curLabel);
    };
    const share = (m: string, amount: number, mix?: Map<string, number>, payee?: string | null) => {
      const use = mix && mix.size > 0 ? mix : undefined;
      const total = use ? [...use.values()].reduce((sum, v) => sum + v, 0) : 0;
      if (!use || total <= 0) {
        addp("other_payments", m, amount);
        return;
      }
      for (const [code, w] of use) {
        const sign = lines.find((l) => l.code === code)?.sign ?? -1;
        // a receipt line (a customer's credit paid back) is reduced by the payment
        addp(rentTarget(code, payee), m, (sign === -1 ? 1 : -1) * ((amount * w) / total));
      }
    };

    const noteOther = (leg: CashLeg, amount: number, reason: string) => {
      if (Math.abs(amount) < 0.5) return;
      otherPayments.push({
        company: company.name,
        date: leg.d,
        payee: leg.payee ?? "",
        txnType: leg.txnType,
        account: leg.account?.name ?? "(no account found for the other side)",
        amount,
        reason,
      });
    };

    /** A posting the vendor list does not decide: a customer's receipt, or a line of its own (TDS, GST, interest, an asset...). */
    const classifiedApart = (leg: CashLeg) => {
      const t = classify(leg.txnType, leg.account);
      return t.kind === "customers" || t.kind === "line";
    };

    /** refunds to customers, by month and vertical, to be taken off that vertical's collection */
    const refundsByVertical = new Map<string, Map<string, number>>();
    /** the vertical most of a customer's receipts were allocated to, by the customer's name */
    let verticalOfCustomer: Map<string, string> | null = null;
    const customerVertical = async (name: string): Promise<string | undefined> => {
      if (!verticalOfCustomer) {
        const rows = await query<{ name: string; vertical_id: number; amt: number }>(
          `select lower(btrim(p.customer_name)) as name, a.vertical_id, sum(a.amount_base)::float8 as amt
             from payment_allocations a join payments p on p.id = a.payment_id
            where a.entity_id = $1 and a.vertical_id is not null and not a.is_reimbursement
            group by 1, 2 order by 3 asc`,
          [entityId],
        );
        // ascending, so the largest allocation of a customer is the one left in the map
        verticalOfCustomer = new Map();
        for (const r of rows) {
          const code = verticalCode.get(r.vertical_id);
          if (code) verticalOfCustomer.set(vendorKey(r.name), code);
        }
      }
      return verticalOfCustomer.get(vendorKey(name));
    };
    /**
     * What a customer's own fee receipts put into a vertical this year, up to a date, less the refunds already
     * netted against it. A refund can take back no more than that from the vertical's collection: money that
     * never reached the vertical (an advance or excess credit, which sits on the balancing line) is refunded
     * from the balancing line, not from the vertical.
     */
    let feeOfCustomer: Map<string, { d: string; amt: number }[]> | null = null;
    const nettedAlready = new Map<string, number>();
    const nettableAgainst = async (name: string, code: string, upTo: string): Promise<number> => {
      if (!feeOfCustomer) {
        const rows = await query<{ name: string; vertical_id: number; d: string; amt: number }>(
          `select lower(btrim(p.customer_name)) as name, a.vertical_id, p.payment_date::text as d, sum(a.amount_base)::float8 as amt
             from payment_allocations a join payments p on p.id = a.payment_id
            where a.entity_id = $1 and a.vertical_id is not null and not a.is_reimbursement
              and p.payment_date between $2 and $3
            group by 1, 2, 3`,
          [entityId, fyStart, actualEnd],
        );
        feeOfCustomer = new Map();
        for (const r of rows) {
          const c = verticalCode.get(r.vertical_id);
          if (!c) continue;
          const key = `${vendorKey(r.name)}|${c}`;
          const list = feeOfCustomer.get(key) ?? [];
          list.push({ d: r.d, amt: Number(r.amt) });
          feeOfCustomer.set(key, list);
        }
      }
      const key = `${vendorKey(name)}|${code}`;
      const received = (feeOfCustomer.get(key) ?? []).filter((x) => x.d <= upTo).reduce((s, x) => s + x.amt, 0);
      return Math.max(0, received - (nettedAlready.get(key) ?? 0));
    };

    /**
     * The advances customers paid, found by the account they were received into ("Unadjusted credit - <customer>"):
     * they sit on the balancing line until the customer is billed - or is paid back. A refund first repays the same
     * customer's advance, so the advance and its refund cancel on the line and neither is left as a figure in
     * the month; only what is more than the advances is taken back from a vertical's collection.
     */
    const customerWords = (name: string) =>
      name
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/\b(private|pvt|limited|ltd|llp|inc|the)\b/g, " ")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
    const sameCustomer = (a: string, b: string) => !!a && !!b && (a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `));
    const advances = legs
      .filter((l) => l.cash > 0 && l.account && /^unadjusted credit\b/i.test(l.account.name))
      .map((l) => ({
        who: customerWords(l.account!.name.replace(/^unadjusted credits?(\s+received\s+from\s+customers?)?\s*[-–:]?\s*/i, "")),
        d: l.d,
        amt: l.cash,
        used: 0,
      }))
      .filter((a) => a.who);

    for (const leg of legs) {
      if (!(leg.m in values.customers)) continue;
      // a petty cash voucher is named by what it was for ("Petty_june-018-Sriram Sir Class"), not by who was paid: one party
      const petty = /^(rbjv_)?petty[_s]/i.test(leg.payee ?? "");
      curPayee = petty ? null : (leg.payee ?? null);
      curLabel = petty ? "Petty cash payments" : leg.account?.name ? `${leg.account.name} (no payee named)` : "(no payee named)";
      // Paid to a partner (salary, drawings, variable pay): the partners' line, whatever it was booked against.
      if (leg.partner) {
        addp("drawings", leg.m, -leg.cash);
        continue;
      }
      // Cash moved to the office's petty cash is a transfer within the firm's own cash (the vendor list's
      // "contra"): the transfer and the bill raised for it net out on one line.
      if (codes.has("vh:contra") && !leg.whole && /petty\s*cash/i.test(leg.payee ?? "") && !classifiedApart(leg)) {
        addp("vh:contra", leg.m, -leg.cash);
        continue;
      }
      // A vendor in the vendor list: its payment goes to the vendor's head, whatever the bills show. (A credit
      // card has no head of its own - it is followed through its bills below.) A refund from the vendor is
      // taken off the same head.
      // Money given back to a customer (the list's "Excess credit refund") is a negative receipt: it is taken
      // off the receipts from customers, as it was before the vendor list.
      const refundOf = leg.payee ? vendors.get(vendorKey(leg.payee)) : undefined;
      if (refundOf && !refundOf.creditCard && isCustomerRefundHead(refundOf.head) && (leg.whole || !classifiedApart(leg))) {
        add(values, "customers:none", leg.m, leg.cash);
        // ...and netted against the collection of the vertical the customer is of: the one on the entry,
        // else the one the customer's own receipts were allocated to most.
        const entryCode = leg.verticalId ? verticalCode.get(leg.verticalId) : undefined;
        const code = entryCode ?? (leg.payee ? await customerVertical(leg.payee) : undefined);
        const customer = leg.payee ? (vendors.get(vendorKey(leg.payee))?.name ?? prettyParty(vendorKey(leg.payee))) : "(no payee named)";
        const verticalLabel = code ? (lines.find((l) => l.code === `customers:${code}`)?.label ?? code) : null;
        // Only what the customer's own fee receipts put into the vertical is taken back from it; the rest of
        // a refund (an advance or excess credit paid back) stays on the balancing line with the advance.
        let viaAdvance = 0;
        if (leg.cash < 0 && leg.payee) {
          const who = customerWords(leg.payee);
          let need = -leg.cash;
          for (const adv of advances) {
            if (need < 0.005) break;
            if (adv.d > leg.d || !sameCustomer(adv.who, who)) continue;
            const take = Math.min(need, adv.amt - adv.used);
            if (take <= 0) continue;
            adv.used += take;
            need -= take;
            viaAdvance += take;
          }
        }
        let netted = leg.cash;
        if (code && verticalCodes.has(code) && leg.cash < 0 && leg.payee && -leg.cash - viaAdvance > 0.004) {
          netted = -Math.min(-leg.cash - viaAdvance, await nettableAgainst(leg.payee, code, leg.d));
          const key = `${vendorKey(leg.payee)}|${code}`;
          nettedAlready.set(key, (nettedAlready.get(key) ?? 0) - netted);
        }
        const toVertical = !!code && verticalCodes.has(code) && -leg.cash - viaAdvance > 0.004;
        if (viaAdvance > 0.004) {
          customerRefunds.push({
            company: company.name, month: leg.m, date: leg.d, customer, amount: -viaAdvance, vertical: null,
            note: "repays the customer's advance (on the Customer advances line)",
          });
        }
        if (toVertical && Math.abs(netted) > 0.004) {
          customerRefunds.push({ company: company.name, month: leg.m, date: leg.d, customer, amount: netted, vertical: verticalLabel });
          const byMonth = refundsByVertical.get(leg.m) ?? new Map<string, number>();
          byMonth.set(code!, (byMonth.get(code!) ?? 0) + netted);
          refundsByVertical.set(leg.m, byMonth);
        }
        const left = leg.cash + viaAdvance - (toVertical ? netted : 0);
        if (Math.abs(left) > 0.004) {
          customerRefunds.push({ company: company.name, month: leg.m, date: leg.d, customer, amount: left, vertical: null });
        }
        continue;
      }
      const listed = leg.whole || !classifiedApart(leg) ? vendorLine(leg.payee) : null;
      if (listed) {
        // a line that counts money in (inter-company) takes the cash as it is; a payment line takes it as an amount paid
        const sign = lines.find((l) => l.code === listed.code)?.sign ?? -1;
        addp(listed.code, leg.m, sign === -1 ? -leg.cash : leg.cash);
        continue;
      }
      // A payment to a vendor: by the bills it was applied to. A refund from a vendor (cash in) goes
      // the way of the vendor's bills.
      if (leg.whole) {
        const done = leg.cash < 0 && leg.payee ? applied.alloc.get(`${leg.payee}|${leg.m}|${leg.txnNumber ?? ""}`) : undefined;
        if (done) {
          const total = [...done.values()].reduce((sum, v) => sum + v, 0);
          for (const [code, v] of done) {
            const sign = lines.find((l) => l.code === code)?.sign ?? -1;
            addp(code, leg.m, (sign === -1 ? 1 : -1) * ((-leg.cash * v) / total));
          }
          noteOther(leg, -leg.cash * ((done.get("other_payments") ?? 0) / total), "Vendor payment: no bill found for the part of it paid on account, and the payee has no bills to go by");
        } else {
          const mix = (leg.txnNumber ? mixes.byNumber.get(leg.txnNumber) : undefined) ?? (leg.payee ? mixes.byPayee.get(leg.payee) : undefined);
          share(leg.m, -leg.cash, mix, leg.payee);
          if (!mix || mix.size === 0) noteOther(leg, -leg.cash, "Vendor payment: the payee has no bill in the ledger to take it to");
        }
        continue;
      }
      const t = classify(leg.txnType, leg.account);
      if (t.kind === "customers") {
        const code = leg.verticalId ? verticalCode.get(leg.verticalId) : null;
        const line = code && verticalCodes.has(code) ? `customers:${code}` : "customers:none";
        add(values, codes.has(line) ? line : "customers:none", leg.m, leg.cash);
      } else if (t.kind === "line") {
        const l = lines.find((x) => x.code === t.code)!;
        addp(t.code, leg.m, l.sign * leg.cash);
        if (t.code === "other_payments") {
          const type = leg.account?.zoho_type ?? "";
          noteOther(leg, -leg.cash, `Posted to an account that is not an expense (${type || "no type"}): a liability, loan, deposit or the like`);
        }
      } else if (t.kind === "expense") {
        addp(rentTarget(fold(t.head), leg.payee), leg.m, -leg.cash);
      } else {
        // Paid against what is owed, with no payee to go by: other payments.
        addp("other_payments", leg.m, -leg.cash);
        noteOther(leg, -leg.cash, "Paid against what is owed (a vendor account or a prepaid), with no payee or bill on the entry");
      }
    }

    /*
     * Receipts from customers: the total is what the bank received (the ledger). It is shown by vertical as
     * the Collections tab has it - fee receipts by vertical, from the payments upload - with the
     * reimbursement recoveries and what is left (advances, receipts not yet allocated, timing) on lines of
     * their own, so the verticals agree with Collections month by month and the whole still ties to the bank.
     */
    const customerChildren = lines.filter((l) => l.parent === "customers").map((l) => l.code);
    const feeCodes = customerChildren.filter((c) => c !== "customers:ri" && c !== "customers:other" && c !== "customers:osb" && c !== "customers:advance");
    const fee = await collectionByMonthAndVertical({
      entityIds: [entityId],
      verticalIds: null,
      verticalId: null,
      window: { start: fyStart, end: actualEnd },
    });
    const ri = await query<{ m: string; v: number }>(
      `select to_char(p.payment_date, 'YYYY-MM') as m, sum(a.amount_base)::float8 as v
         from payment_allocations a join payments p on p.id = a.payment_id
        where a.entity_id = $1 and a.is_reimbursement and p.payment_date between $2 and $3
        group by 1`,
      [entityId, fyStart, actualEnd],
    );
    // The customer advances: the bank's receipts that went to an Unadjusted credit account and that the payments upload
    // has no payment for, less what was paid back to those customers.
    const advanceName = (label: string) =>
      label.replace(/^unadjusted credits?(\s+received\s+from\s+customers?)?\s*[-–:]?\s*/i, "").trim() || "(customer not named)";
    for (const r of await receiptDifferencesFor(entityId, company.name, fyStart, actualEnd)) {
      if (!r.advance || r.difference <= 0.5) continue;
      customerAdvances.push({
        company: company.name, month: r.date.slice(0, 7), date: r.date, customer: advanceName(r.customer), amount: r.difference, kind: "received",
      });
    }
    for (const r of customerRefunds.filter((x) => x.note)) {
      customerAdvances.push({ company: r.company, month: r.month, date: r.date, customer: r.customer, amount: r.amount, kind: "refunded" });
    }
    const osb = await query<{ m: string; v: number }>(
      `select to_char(p.payment_date, 'YYYY-MM') as m, sum(a.amount_base)::float8 as v
         from payment_allocations a join payments p on p.id = a.payment_id
        where a.entity_id = $1 and p.is_osb and p.payment_date between $2 and $3
        group by 1`,
      [entityId, fyStart, actualEnd],
    );
    for (const m of months) {
      if (lastActualKey && m.key > lastActualKey) continue;
      const k = m.key;
      const bank = customerChildren.reduce((sum, c) => sum + values[c][k], 0);
      for (const c of customerChildren) values[c][k] = 0;
      for (const f of fee.filter((x) => x.month === k)) {
        const code = f.code && verticalCodes.has(f.code) ? `customers:${f.code}` : "customers:none";
        values[feeCodes.includes(code) ? code : "customers:none"][k] += f.actual;
      }
      // A refund to a customer is taken off the collection of its vertical.
      for (const [code, amount] of refundsByVertical.get(k) ?? []) {
        if (feeCodes.includes(`customers:${code}`)) values[`customers:${code}`][k] += amount;
      }
      values["customers:ri"][k] = ri.find((x) => x.m === k)?.v ?? 0;
      // What was collected against an invoice billed outside the books is in the lines above but never reached
      // the bank: it is taken off on a line of its own, so it is not netted into the balancing line below.
      values["customers:osb"][k] = -(osb.find((x) => x.m === k)?.v ?? 0);
      values["customers:advance"][k] = customerAdvances.filter((a) => a.month === k).reduce((n, a) => n + a.amount, 0);
      const shown =
        feeCodes.reduce((sum, c) => sum + values[c][k], 0) +
        values["customers:ri"][k] +
        values["customers:osb"][k] +
        values["customers:advance"][k];
      values["customers:other"][k] = bank - shown;
    }
  }

  /* ----- the forecast's starting figures, from the budget ----- */
  const budgetRows = await query<{ month_key: string; group_code: string; amount: number }>(
    `select to_char(month, 'YYYY-MM') as month_key, group_code, sum(amount)::float8 as amount
       from budget_pnl where entity_id = $1 and fy_start_year = $2 group by 1, 2`,
    [entityId, fy],
  );
  const budget = (group: string, k: string) =>
    budgetRows.filter((r) => r.group_code === group && r.month_key === k).reduce((s, r) => s + Number(r.amount), 0);
  const revisedOn = hasRevisedBudget(fy);

  for (const m of months) {
    const k = m.key;
    // Collections: the revised revenue budget at the company's ratio (108%; Akshayam 104%), vertical by vertical.
    if (revisedOn) {
      for (const code of verticalCodes) {
        const b = revisedBudgetForVertical(company.slug, code, m.start, m.end);
        add(defaults, `customers:${code}`, k, b ? b.collection : 0);
      }
    } else {
      add(defaults, "customers:none", k, budget("revenue", k) * collectionBudgetRatio(company.slug));
    }
    add(defaults, "other_receipts", k, budget("other_income", k));
    // Each group of expense is shared over its heads by what the year has spent on each.
    for (const group of EXPENSE_GROUPS) {
      const b = budget(group, k);
      const shares = weights.byGroup.get(group);
      const total = shares ? [...shares.values()].reduce((s, v) => s + v, 0) : 0;
      if (!shares || total === 0) {
        add(defaults, OTHER_REST, k, b);
      } else {
        for (const [head, v] of shares) add(defaults, fold(head), k, (b * v) / total);
      }
    }
    add(defaults, OTHER_REST, k, budget("osb_expenses", k));
    // The budget holds reimbursements as the recovery (income less expense); a cost is its opposite.
    add(defaults, "reimbursements", k, -budget("reimbursements", k));
    add(defaults, "interest", k, budget("finance_cost", k));
    add(defaults, "drawings", k, budget("partner_drawings", k));
  }

  /* ----- what has been keyed over those ----- */
  const keyed = await query<{ month_key: string; line_code: string; amount: number }>(
    `select to_char(month, 'YYYY-MM') as month_key, line_code, amount::float8 as amount
       from cash_forecast_inputs where entity_id = $1 and month between $2 and $3`,
    [entityId, fyStart, fyEnd],
  );
  const edited: Record<string, string[]> = {};
  for (const m of months) {
    if (lastActualKey && m.key <= lastActualKey) continue; // an actual month is the ledger's, not keyed
    for (const l of lines) {
      if (l.hasChildren) continue;
      const override = keyed.find((r) => r.month_key === m.key && r.line_code === l.code);
      values[l.code][m.key] = override ? Number(override.amount) : defaults[l.code][m.key];
      if (override) (edited[l.code] ??= []).push(m.key);
    }
  }

  /* ----- opening cash, and the check against the bank accounts ----- */
  // The same opening position the Balance Sheet starts the year from: the prior-year closing trial
  // balance, plus any ledger movement dated before the year.
  const opening = await queryOne<{ v: number }>(
    `select coalesce(sum(x.amount), 0)::float8 as v
       from (
         select o.account_id, (o.debit - o.credit) as amount
           from opening_balances o where o.entity_id = $1 and o.as_of < $2
         union all
         select g.account_id, (g.debit - g.credit) as amount
           from gl_entries g where g.entity_id = $1 and g.txn_date < $2
       ) x
       join accounts a on a.id = x.account_id
      where a.group_code = 'cash' and a.statement in ('bs', 'none')`,
    [entityId, fyStart],
  );
  const openingCash = Number(opening?.v ?? 0);

  let reconciliation: CashStatementResult["reconciliation"] = null;
  if (actualEnd) {
    const posted = await queryOne<{ v: number }>(
      `select coalesce(sum(g.debit - g.credit), 0)::float8 as v
         from gl_entries g join accounts a on a.id = g.account_id
        where g.entity_id = $1 and a.group_code = 'cash' and g.txn_date between $2 and $3`,
      [entityId, fyStart, actualEnd],
    );
    const { totals } = computeTotals(layout, values, keys);
    const closing = cashBalances(openingCash, totals.net_change, keys).closing[lastActualKey!];
    const ledger = openingCash + Number(posted?.v ?? 0);
    reconciliation = { statement: closing, ledger, gap: closing - ledger };
  }

  return {
    fyStartYear: fy,
    months: months.map((m) => ({ key: m.key, label: m.label, forecast: !lastActualKey || m.key > lastActualKey })),
    writtenTo,
    layout,
    values,
    defaults,
    edited,
    openingCash,
    reconciliation,
    editable: true,
    balanceSheetCheck: null,
    billPayments,
    otherPayments,
    parties: Object.fromEntries(
      [...partyValues.entries()].map(([code, byParty]) => [code, sortParties([...byParty.values()])]),
    ),
    vendorList: vendors.size > 0,
    receiptDifferences: actualEnd ? await receiptDifferencesFor(entityId, company.name, fyStart, actualEnd) : [],
    uncountedReceipts: actualEnd ? await uncountedReceiptsFor(entityId, company.name, fyStart, actualEnd) : [],
    customerRefunds,
    osbReceipts: actualEnd ? await osbReceiptsFor(entityId, company.name, fyStart, actualEnd) : [],
    customerAdvances,
  };
}

const partyTotal = (p: PartyRow) => Object.values(p.values).reduce((s, v) => s + v, 0);
/** Largest paid first. */
const sortParties = (rows: PartyRow[]) => rows.sort((a, b) => Math.abs(partyTotal(b)) - Math.abs(partyTotal(a)) || a.name.localeCompare(b.name));

/** The group's parties: the companies' added up, a party by its name. */
function mergeParties(all: Record<string, PartyRow[]>[]): Record<string, PartyRow[]> {
  const out = new Map<string, Map<string, PartyRow>>();
  for (const parties of all) {
    for (const [code, rows] of Object.entries(parties)) {
      const byName = out.get(code) ?? new Map<string, PartyRow>();
      for (const r of rows) {
        const key = vendorKey(r.name);
        const into = byName.get(key) ?? { name: r.name, listed: r.listed, values: {} };
        into.listed = into.listed === null ? r.listed : r.listed === null ? into.listed : into.listed || r.listed;
        for (const [k, v] of Object.entries(r.values)) into.values[k] = (into.values[k] ?? 0) + v;
        byName.set(key, into);
      }
      out.set(code, byName);
    }
  }
  return Object.fromEntries([...out.entries()].map(([code, byName]) => [code, sortParties([...byName.values()])]));
}

/* ---------- the entity: a company, or the group as the sum of its companies ---------- */

export async function buildCashStatement(opts: { entity: Entity; fyStartYear: number }): Promise<CashStatementResult> {
  const result = await buildCashStatementUnchecked(opts);
  // The Balance Sheet's own cash, worked out independently, at the same date: a statement that does not
  // start from the same opening position, or counts a different set of accounts as cash, shows here.
  if (result.reconciliation && result.writtenTo) {
    try {
      const bs = await buildBalanceSheet({ entity: opts.entity, fyStartYear: opts.fyStartYear, detail: false, asOf: result.writtenTo });
      const last = bs.months[bs.months.length - 1]?.key;
      const cash = bs.lines.find((l) => l.groupCode === "cash" && l.level === 0);
      if (last && cash) {
        const keys = result.months.map((m) => m.key);
        const { totals } = computeTotals(result.layout, result.values, keys);
        const closing = cashBalances(result.openingCash, totals.net_change, keys).closing;
        const months = result.months
          .filter((m) => !m.forecast && m.key in cash.values)
          .map((m) => ({
            key: m.key,
            label: m.label,
            statement: closing[m.key],
            balanceSheet: Number(cash.values[m.key] ?? 0),
            gap: closing[m.key] - Number(cash.values[m.key] ?? 0),
          }))
          .sort((a, b) => Number(Math.abs(b.gap) > 1) - Number(Math.abs(a.gap) > 1) || a.key.localeCompare(b.key));
        const balanceSheet = Number(cash.values[last] ?? 0);
        result.balanceSheetCheck = {
          statement: result.reconciliation.statement,
          balanceSheet,
          gap: result.reconciliation.statement - balanceSheet,
          months,
        };
      }
    } catch {
      // the check is a courtesy; the statement stands without it
    }
  }
  return result;
}

async function buildCashStatementUnchecked(opts: { entity: Entity; fyStartYear: number }): Promise<CashStatementResult> {
  const { entity, fyStartYear: fy } = opts;
  const months = fyMonths(fy);
  const writtenTo = await ledgerWrittenTo(entity.memberIds, fy);
  const lastActualKey = lastActualMonthKey(writtenTo, months[0].key);
  const actualEnd = lastActualKey ? months.find((m) => m.key === lastActualKey)!.end : null;

  const all = await listAllEntities();
  const companies = entity.memberIds.map((id) => all.find((e) => e.id === id)!).filter(Boolean);

  // The vendor lists of the companies: their heads are the statement's heads of expense.
  const vendorsOf = new Map(await Promise.all(companies.map(async (c) => [c.id, await loadVendors(c.id)] as const)));
  const vendorLines = headLinesOf([...vendorsOf.values()].flatMap((m) => [...m.values()]));

  // One layout for everyone, so the group can add its companies line by line.
  const hints = await hintsFor(companies, fy, actualEnd, vendorLines);
  const layout = buildLayout({
    notableHeads: hints.notable,
    otherHeads: hints.others,
    vendorHeads: vendorLines,
    verticals: [...hints.verticals, { code: "none", label: "Not attributed to a vertical" }],
  });

  const parts = await Promise.all(
    companies.map((c) => companyStatement(c, fy, months, writtenTo, lastActualKey, layout, vendorsOf.get(c.id)!, vendorLines)),
  );
  if (parts.length === 1 && !entity.isGroup) return parts[0];

  const keys = months.map((m) => m.key);
  const values = emptyLineValues(layout, keys);
  const defaults = emptyLineValues(layout, keys);
  let openingCash = 0;
  for (const p of parts) {
    openingCash += p.openingCash;
    for (const l of lineRows(layout)) {
      for (const k of keys) {
        values[l.code][k] += p.values[l.code][k];
        defaults[l.code][k] += p.defaults[l.code][k];
      }
    }
  }
  const recs = parts.map((p) => p.reconciliation).filter((r): r is NonNullable<typeof r> => !!r);
  return {
    fyStartYear: fy,
    months: parts[0].months,
    writtenTo,
    layout,
    values,
    defaults,
    edited: {},
    openingCash,
    reconciliation: recs.length
      ? {
          statement: recs.reduce((s, r) => s + r.statement, 0),
          ledger: recs.reduce((s, r) => s + r.ledger, 0),
          gap: recs.reduce((s, r) => s + r.gap, 0),
        }
      : null,
    editable: false,
    balanceSheetCheck: null,
    billPayments: parts.flatMap((p) => p.billPayments),
    otherPayments: parts.flatMap((p) => p.otherPayments),
    parties: mergeParties(parts.map((p) => p.parties)),
    vendorList: parts.some((p) => p.vendorList),
    receiptDifferences: parts.flatMap((p) => p.receiptDifferences),
    uncountedReceipts: parts.flatMap((p) => p.uncountedReceipts),
    customerRefunds: parts.flatMap((p) => p.customerRefunds),
    osbReceipts: parts.flatMap((p) => p.osbReceipts),
    customerAdvances: parts.flatMap((p) => p.customerAdvances),
  };
}
