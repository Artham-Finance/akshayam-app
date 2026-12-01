import { query, queryOne } from "@/lib/db";
import { listAllEntities, type Entity } from "@/lib/entity";
import { fyBounds, fyMonths, type FyMonth } from "@/lib/period";
import { ledgerWrittenTo } from "@/lib/reporting-period";
import { ROWS, scorecardRowCodeFor } from "@/lib/reports/scorecard";
import {
  COLLECTION_BUDGET_RATIO,
  hasRevisedBudget,
  revisedBudgetForVertical,
} from "@/lib/reports/scorecard-budget";
import {
  NAMED_HEADS,
  OTHER_EXPENSES,
  buildLayout,
  cashBalances,
  computeTotals,
  emptyLineValues,
  lineRows,
  type CashRow,
  type ExpenseHead,
  type LineValues,
} from "@/lib/cash-statement-calc";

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
 * 108% of the revised revenue budget by vertical, each group of expense (team cost, direct cost,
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
  if (/\brent|rental/.test(n)) return "rent";
  if (/electric/.test(n)) return "electricity";
  if (/accounting/.test(n)) return "accounting";
  return `head:${accountName.trim()}`;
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
  if (name.includes("inter concern") || name.includes("inter-concern") || name.includes("intercompany")) {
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
  if (a?.cf_category === "investing" || type === "fixed_asset") return { kind: "line", code: "investing" };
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
  txnType: string;
  account: Account | null;
  verticalId: number | null;
  /** the cash effect: positive in, negative out */
  cash: number;
  /** paid to (or received from) a partner: the payee is one whose bills are booked to a partner's current account */
  partner?: boolean;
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
    txn_type: string;
    account_id: number | null;
    vertical_id: number | null;
    bank_desc: string | null;
    cash: number;
  }>(
    `with cashacc as (
       select id from accounts where entity_id = $1 and cf_category = 'cash'
     ),
     bank as (
       select g.txn_type, g.txn_number, g.txn_date, sum(g.debit - g.credit) as net,
              -- the vertical for a leg with none of its own: the bank leg's, else (a customer's payment) the one
              -- the payments upload allocated most of the receipt to
              coalesce(max(g.vertical_id), max(pv.vertical_id)) as bank_v,
              -- who the bank leg is made out to
              max(lower(btrim(g.description))) filter (where a0.cf_category = 'cash') as bank_desc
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
     other as (
       select b.txn_type, b.txn_number, b.txn_date, o.account_id,
              coalesce(o.vertical_id, b.bank_v) as vertical_id, b.bank_desc, sum(o.debit - o.credit) as amt
         from bank b
         join gl_entries o
           on o.entity_id = $1 and o.txn_type = b.txn_type and o.txn_number = b.txn_number
          and o.txn_date = b.txn_date and o.account_id not in (select id from cashacc)
        group by 1, 2, 3, 4, 5, 6
     ),
     resid as (
       select b.txn_type, b.txn_date, b.bank_v, b.bank_desc, b.net + coalesce(sum(l.amt), 0) as residual
         from bank b
         left join other l on l.txn_type = b.txn_type and l.txn_number = b.txn_number and l.txn_date = b.txn_date
        group by b.txn_type, b.txn_number, b.txn_date, b.net, b.bank_v, b.bank_desc
     )
     select to_char(txn_date, 'YYYY-MM') as m, txn_type, account_id, vertical_id, bank_desc, sum(cash)::float8 as cash
       from (
         select txn_type, txn_date, account_id, vertical_id, bank_desc, -amt as cash from other
         union all
         select txn_type, txn_date, null::int, bank_v, bank_desc, residual from resid where abs(residual) > 0.004
       ) x
      group by 1, 2, 3, 4, 5`,
    [entityId, start, end],
  );
  for (const r of numbered) {
    legs.push({
      m: r.m,
      txnType: r.txn_type,
      account: r.account_id ? (accounts.get(r.account_id) ?? null) : null,
      verticalId: r.vertical_id,
      cash: Number(r.cash),
      partner: !!r.bank_desc && payees.has(r.bank_desc),
    });
  }

  /* Transactions with no number (TDS and GST payments, expenses, transfers, drawings): pooled by kind
     and day. A cash leg is matched to the other leg of the same amount; what is left of the day's
     cash is shared over the legs left, in proportion; with none left it stays unclassed. */
  const bankLegs = await query<{ txn_type: string; d: string; net: number; payee: string | null }>(
    `select g.txn_type, g.txn_date::text as d, (g.debit - g.credit)::float8 as net, lower(btrim(g.description)) as payee
       from gl_entries g join accounts a on a.id = g.account_id
      where g.entity_id = $1 and g.txn_date between $2 and $3
        and a.cf_category = 'cash' and coalesce(g.txn_number, '') = ''`,
    [entityId, start, end],
  );
  if (bankLegs.length > 0) {
    const others = await query<{ txn_type: string; d: string; account_id: number; vertical_id: number | null; amt: number }>(
      `select g.txn_type, g.txn_date::text as d, g.account_id, g.vertical_id, (g.debit - g.credit)::float8 as amt
         from gl_entries g join accounts a on a.id = g.account_id
        where g.entity_id = $1 and g.txn_date between $2 and $3
          and a.cf_category is distinct from 'cash' and coalesce(g.txn_number, '') = ''
          and (g.txn_type, g.txn_date) in (
                select g2.txn_type, g2.txn_date from gl_entries g2 join accounts a2 on a2.id = g2.account_id
                 where g2.entity_id = $1 and g2.txn_date between $2 and $3
                   and a2.cf_category = 'cash' and coalesce(g2.txn_number, '') = '')`,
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
        legs.push({ m: b.d.slice(0, 7), txnType: b.txn_type, account: null, verticalId: null, cash: Number(b.net), partner: true });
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
async function hintsFor(companies: Entity[], fy: number, actualEnd: string | null): Promise<Hints> {
  const { start } = fyBounds(fy);
  const byHead = new Map<string, number>();
  for (const c of companies) {
    const w = await expenseWeights(c.id, start, actualEnd);
    for (const [h, v] of w.byHead) byHead.set(h, (byHead.get(h) ?? 0) + v);
  }

  const withReceipts = await verticalsWithReceipts(companies.map((c) => c.id), start, actualEnd);
  const found = new Map(withReceipts.map((v) => [v.code, v.name]));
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
  const verticals = [...found.entries()]
    .map(([code, label]) => ({ code, label }))
    .sort((a, b) => order(a.code) - order(b.code) || a.label.localeCompare(b.label));
  return { notable: notableHeads(byHead), verticals };
}

/* ---------- one company ---------- */

async function companyStatement(
  company: Entity,
  fy: number,
  months: FyMonth[],
  writtenTo: string | null,
  lastActualKey: string | null,
  layout: CashRow[],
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
  /** a head that is not named or notable is "all other expenses" */
  const fold = (head: string) => (codes.has(head) ? head : OTHER_EXPENSES.code);

  const [accounts, verticalRows, weights] = await Promise.all([
    loadAccounts(entityId),
    query<{ id: number; code: string }>("select id, code from verticals where entity_id = $1", [entityId]),
    expenseWeights(entityId, fyStart, actualEnd),
  ]);
  const verticalCode = new Map(verticalRows.map((v) => [v.id, v.code]));

  /* ----- actuals ----- */
  if (actualEnd) {
    const legs = await loadCashLegs(entityId, fyStart, actualEnd, accounts, await partnerPayees(entityId));
    // What is spent on the heads (non-salary: salaries are paid against their own payable), to share a payment by.
    const poolWeights = [...weights.byHead.entries()].filter(([h]) => h !== "salaries");
    const poolTotal = poolWeights.reduce((s, [, v]) => s + v, 0);

    for (const leg of legs) {
      if (!(leg.m in values.customers)) continue;
      // Paid to a partner (salary, drawings, variable pay): the partners' line, whatever it was booked against.
      if (leg.partner) {
        add(values, "drawings", leg.m, -leg.cash);
        continue;
      }
      const t = classify(leg.txnType, leg.account);
      if (t.kind === "customers") {
        const code = leg.verticalId ? verticalCode.get(leg.verticalId) : null;
        const line = code && verticalCodes.has(code) ? `customers:${code}` : "customers:none";
        add(values, codes.has(line) ? line : "customers:none", leg.m, leg.cash);
      } else if (t.kind === "line") {
        const l = lines.find((x) => x.code === t.code)!;
        add(values, t.code, leg.m, l.sign * leg.cash);
      } else if (t.kind === "expense") {
        add(values, fold(t.head), leg.m, -leg.cash);
      } else if (poolTotal > 0) {
        for (const [head, w] of poolWeights) add(values, fold(head), leg.m, (-leg.cash * w) / poolTotal);
      } else {
        add(values, OTHER_EXPENSES.code, leg.m, -leg.cash);
      }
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
    // Collections: 108% of the revised revenue budget, vertical by vertical.
    if (revisedOn) {
      for (const code of verticalCodes) {
        const b = revisedBudgetForVertical(company.slug, code, m.start, m.end);
        add(defaults, `customers:${code}`, k, b ? b.collection : 0);
      }
    } else {
      add(defaults, "customers:none", k, budget("revenue", k) * COLLECTION_BUDGET_RATIO);
    }
    add(defaults, "other_receipts", k, budget("other_income", k));
    // Each group of expense is shared over its heads by what the year has spent on each.
    for (const group of EXPENSE_GROUPS) {
      const b = budget(group, k);
      const shares = weights.byGroup.get(group);
      const total = shares ? [...shares.values()].reduce((s, v) => s + v, 0) : 0;
      if (!shares || total === 0) {
        add(defaults, OTHER_EXPENSES.code, k, b);
      } else {
        for (const [head, v] of shares) add(defaults, fold(head), k, (b * v) / total);
      }
    }
    add(defaults, OTHER_EXPENSES.code, k, budget("osb_expenses", k));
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
      where a.cf_category = 'cash'`,
    [entityId, fyStart],
  );
  const openingCash = Number(opening?.v ?? 0);

  let reconciliation: CashStatementResult["reconciliation"] = null;
  if (actualEnd) {
    const posted = await queryOne<{ v: number }>(
      `select coalesce(sum(g.debit - g.credit), 0)::float8 as v
         from gl_entries g join accounts a on a.id = g.account_id
        where g.entity_id = $1 and a.cf_category = 'cash' and g.txn_date between $2 and $3`,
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
  };
}

/* ---------- the entity: a company, or the group as the sum of its companies ---------- */

export async function buildCashStatement(opts: { entity: Entity; fyStartYear: number }): Promise<CashStatementResult> {
  const { entity, fyStartYear: fy } = opts;
  const months = fyMonths(fy);
  const writtenTo = await ledgerWrittenTo(entity.memberIds, fy);
  const lastActualKey = writtenTo ? writtenTo.slice(0, 7) : null;
  const actualEnd = lastActualKey ? months.find((m) => m.key === lastActualKey)!.end : null;

  const all = await listAllEntities();
  const companies = entity.memberIds.map((id) => all.find((e) => e.id === id)!).filter(Boolean);

  // One layout for everyone, so the group can add its companies line by line.
  const hints = await hintsFor(companies, fy, actualEnd);
  const layout = buildLayout({
    notableHeads: hints.notable,
    verticals: [...hints.verticals, { code: "none", label: "Not attributed to a vertical" }],
  });

  const parts = await Promise.all(companies.map((c) => companyStatement(c, fy, months, writtenTo, lastActualKey, layout)));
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
  };
}
