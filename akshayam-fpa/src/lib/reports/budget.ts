import { query } from "@/lib/db";
import { verticalScope, type Entity } from "@/lib/entity";
import { hasRevisedBudget, revisedBudgetForVertical } from "@/lib/reports/scorecard-budget";

/**
 * Budget versus actual, by vertical.
 *
 * The period budget is the annual budget times the share of the year the
 * period covers. For a year-to-date view that share is whole months - a ledger
 * pasted to 24 August carries five months of budget, not four and
 * three-quarters - which is the firm's own convention and keeps the figure a
 * round twelfth multiple.
 *
 * Actuals:
 *   revenue      the ledger's Revenue from Operations - net of credit notes by
 *                construction, and equal to the P&L line exactly
 *   collection   fee receipts, excluding reimbursement recoveries, since a
 *                recharge of a client-paid cost is not collection performance
 */

export type Measure = "revenue" | "collection";

/** Draft key for activity carrying no vertical at all. */
const UNASSIGNED = "unassigned";

/** One window's worth of figures: what was budgeted, what happened, the gap. */
export interface BudgetCells {
  periodBudget: number;
  actual: number;
  variance: number;
  /** actual as a percentage of the period budget (0-100); null when there is no budget */
  achievement: number | null;
  /**
   * The split of actual between the monthly retainer and one-off work.
   * Null where the window is not whole months: retainers are billed monthly,
   * so a single week has no defensible share of one and inventing a fifth of a
   * month's retainer would put a number on the page that no invoice supports.
   */
  retainership: number | null;
  professional: number | null;
}

export interface BudgetRow {
  code: string | null;
  name: string;
  /**
   * True for the one row holding activity that carries no vertical at all.
   * Not the same as a null code: a budget line whose vertical has since been
   * deleted also has none, and that is a gap in the reference data rather than
   * a document nobody tagged.
   */
  unattributed: boolean;
  annual: number;
  /** the chosen week, month or year to date */
  period: BudgetCells;
  /** the year to date up to the end of that period; absent when they are the same */
  cumulative?: BudgetCells;
}

export interface BudgetVsActual {
  rows: BudgetRow[];
  total: BudgetRow;
  /** true when some actual activity sits outside every budgeted vertical */
  hasUnbudgeted: boolean;
  /** column heading for the cumulative group, when there is one */
  cumulativeLabel: string | null;
  /** the budgets are the revised quarterly budget, not the annual figures spread by month */
  revised: boolean;
}

/** A date range and the share of the annual budget it earns. */
export interface BudgetWindow {
  start: string;
  end: string;
  fraction: number;
  label?: string;
  /** true when the window covers whole calendar months, so the retainer split applies */
  monthAligned?: boolean;
}

interface ActualRow {
  vertical_id: number | null;
  name: string | null;
  actual: number;
}

/** What a measure actually did between two dates, split by vertical. */
async function actualsByVertical(
  entityIds: number[],
  verticalIds: number[] | null,
  verticalId: number | null,
  measure: Measure,
  window: BudgetWindow,
): Promise<ActualRow[]> {
  if (measure === "revenue") {
    /**
     * Revenue as the ledger has it: the accounts mapped to Revenue from
     * Operations, signed credit less debit, split by the ledger's own
     * reporting tag - plus outside-books revenue, which by definition has no
     * ledger entry to be read from there at all.
     *
     * Taken from the ledger rather than the invoice register on purpose. It is
     * net of credit notes by construction - a credit note debits the revenue
     * account - and it equals the P&L line exactly, so budget performance and
     * the profit statement can never tell two different stories. The invoice
     * register also attributes by salesperson, which is a weaker signal than
     * the tag the entry was actually posted with: reading Common from the
     * ledger gives 11.8 L against the register's 3.2 L, and the ledger is the
     * one that agrees with the client's own report.
     *
     * OSB revenue is unioned in rather than folded into the same query,
     * because it is not a ledger row - buildProfitAndLoss reaches the same
     * total the same way, reading the same is_osb rows, so the two stay
     * equal without either copying the other's total.
     */
    const [gl, osb, transferred] = await Promise.all([
      query<ActualRow>(
        `select g.vertical_id, max(v.name) as name,
                sum(g.credit - g.debit)::numeric as actual
           from gl_entries g
           join accounts a on a.id = g.account_id
           left join verticals v on v.id = g.vertical_id
          where g.entity_id = any($1::int[]) and g.txn_date between $2 and $3
            and a.statement = 'pnl' and a.group_code = 'revenue'
            ${verticalScope("$4", "g.vertical_id")}
            and ($5::int is null or g.vertical_id = $5)
          group by g.vertical_id`,
        [entityIds, window.start, window.end, verticalIds, verticalId],
      ),
      query<ActualRow>(
        `select i.vertical_id, max(v.name) as name,
                sum(i.amount_base)::numeric as actual
           from invoice_lines i
           left join verticals v on v.id = i.vertical_id
          where i.entity_id = any($1::int[]) and i.is_osb
            and i.invoice_date between $2 and $3
            ${verticalScope("$4", "i.vertical_id")}
            and ($5::int is null or i.vertical_id = $5)
          group by i.vertical_id`,
        [entityIds, window.start, window.end, verticalIds, verticalId],
      ),
      revenueTransferByVertical(entityIds, verticalIds, verticalId, window),
    ]);
    return [...gl, ...osb, ...transferred];
  }

  // Fee receipts only: a reimbursement recovery is not collection performance,
  // and the allocation split is what keeps a mixed remittance out of the wrong
  // half.
  const [collections, transferred] = await Promise.all([
    query<ActualRow>(
      `select a.vertical_id, max(v.name) as name,
              sum(case when a.is_reimbursement then 0 else a.amount_base end)::numeric as actual
         from payment_allocations a
         join payments p on p.id = a.payment_id
         left join verticals v on v.id = a.vertical_id
        where a.entity_id = any($1::int[]) and p.payment_date between $2 and $3
          ${verticalScope("$4", "a.vertical_id")}
          and ($5::int is null or a.vertical_id = $5)
        group by a.vertical_id`,
      [entityIds, window.start, window.end, verticalIds, verticalId],
    ),
    // Only the ones marked paid - collection performance, not billing.
    revenueTransferByVertical(entityIds, verticalIds, verticalId, window, true),
  ]);
  return [...collections, ...transferred];
}

/**
 * Revenue passed on to RBJV, deducted from the vertical it was raised
 * under (GIFT, for Akshayam) rather than left in that vertical's own
 * figures - the portion is really RBJV's team's work, not Akshayam's.
 *
 * Negative by construction, unioned into actualsByVertical's own totals the
 * same way OSB revenue is added: as a plain row the caller sums in, not a
 * special case it has to know about.
 *
 * Akshayam's own entries only: it is a deduction from Akshayam's revenue, so
 * RBJV's views never subtract it (and never grow a GIFT line for it). The
 * group, which includes Akshayam, still does.
 */
async function revenueTransferByVertical(
  entityIds: number[],
  verticalIds: number[] | null,
  verticalId: number | null,
  window: BudgetWindow,
  paidOnly = false,
): Promise<ActualRow[]> {
  return query<ActualRow>(
    `select t.vertical_id, max(v.name) as name,
            -sum(t.amount)::numeric as actual
       from revenue_transfer_entries t
       left join verticals v on v.id = t.vertical_id
      where t.entity_id = any($1::int[]) and t.entity_id in (select id from entities where slug = 'akshayam') and t.invoice_date between $2 and $3
        and (not $6::boolean or lower(coalesce(t.status, '')) = 'paid')
        ${verticalScope("$4", "t.vertical_id")}
        and ($5::int is null or t.vertical_id = $5)
      group by t.vertical_id`,
    [entityIds, window.start, window.end, verticalIds, verticalId, paidOnly],
  );
}

function cells(
  annual: number,
  actual: number,
  fraction: number,
  retainership: number | null,
  /** the window's budget where it is not simply annual x fraction (the revised quarterly budget) */
  budgetOverride?: number,
): BudgetCells {
  const periodBudget = budgetOverride ?? annual * fraction;
  return {
    periodBudget,
    actual,
    variance: actual - periodBudget,
    achievement: periodBudget > 0 ? (actual / periodBudget) * 100 : null,
    retainership,
    // Professional fee is the remainder, never a second measurement. That is
    // what keeps the two halves adding to the ledger total exactly, so a
    // retainer figure that is slightly off shifts the split without ever
    // changing the revenue the page reports.
    professional: retainership === null ? null : actual - retainership,
  };
}

/** Monthly retainer billed in a window, by vertical. Empty unless whole months. */
async function retainersByVertical(
  entityIds: number[],
  verticalIds: number[] | null,
  verticalId: number | null,
  measure: Measure,
  window: BudgetWindow,
): Promise<Map<number | null, number>> {
  if (measure !== "revenue" || !window.monthAligned) return new Map();
  const rows = await query<{ vertical_id: number | null; amount: number }>(
    `select vertical_id, sum(amount_base)::numeric as amount
       from retainer_revenue
      where entity_id = any($1::int[]) and month between $2 and $3
        ${verticalScope("$4")}
        and ($5::int is null or vertical_id = $5)
      group by vertical_id`,
    [entityIds, window.start, window.end, verticalIds, verticalId],
  );
  return new Map(rows.map((r) => [r.vertical_id, Number(r.amount)]));
}

export async function buildBudgetVsActual(opts: {
  entity: Entity;
  fyStartYear: number;
  measure: Measure;
  /**
   * One vertical to report on, from the page's own picker. Narrows the budget
   * as well as the actual: a page filtered to one vertical must not measure it
   * against the whole company's target.
   */
  verticalId?: number | null;
  /** the chosen week, month or year to date */
  period: BudgetWindow;
  /** the year to date up to the end of that period, when it differs */
  cumulative?: BudgetWindow | null;
  /**
   * Read the budgets from the revised quarterly budget (30 Sep 2026) instead of
   * the annual figures held per vertical, where one exists for the year. The
   * Overview, Revenue and Collections pages read it, so a period's budget is the
   * same on every page; a period's budget is then the quarters it touches.
   */
  revised?: boolean;
}): Promise<BudgetVsActual> {
  const { entity, fyStartYear, measure, period, cumulative, verticalId = null } = opts;
  const useRevised = !!opts.revised && hasRevisedBudget(fyStartYear);
  const ids = entity.memberIds;
  /**
   * Only revenue splits. A retainer is an invoice, not a receipt: the cash for
   * one arrives whenever the client pays, so attributing part of a month's
   * collections to it would be a guess dressed as a fact.
   */
  const splits = measure === "revenue";

  const [
    budgets,
    verticals,
    periodActuals,
    cumulativeActuals,
    periodRetainers,
    cumulativeRetainers,
  ] = await Promise.all([
    query<{
      vertical_id: number | null;
      code: string | null;
      name: string;
      sort_order: number;
      annual: number;
    }>(
      `select b.vertical_id, v.code,
              coalesce(max(b.display_name), v.name, 'Unassigned') as name,
              min(b.sort_order) as sort_order,
              sum(b.annual_amount)::numeric as annual
         from budgets b
         left join verticals v on v.id = b.vertical_id
        where b.entity_id = any($1::int[]) and b.fy_start_year = $2 and b.measure = $3
          ${verticalScope("$4", "b.vertical_id")}
          and ($5::int is null or b.vertical_id = $5)
        group by b.vertical_id, v.code, v.name`,
      [ids, fyStartYear, measure, entity.verticalIds, verticalId],
    ),
    query<{ id: number; code: string; name: string; sort_order: number; slug: string }>(
      `select v.id, v.code, v.name, v.sort_order, e.slug
         from verticals v join entities e on e.id = v.entity_id
        where v.entity_id = any($1::int[])`,
      [ids],
    ),
    actualsByVertical(ids, entity.verticalIds, verticalId, measure, period),
    cumulative
      ? actualsByVertical(ids, entity.verticalIds, verticalId, measure, cumulative)
      : Promise.resolve([]),
    retainersByVertical(ids, entity.verticalIds, verticalId, measure, period),
    cumulative
      ? retainersByVertical(ids, entity.verticalIds, verticalId, measure, cumulative)
      : Promise.resolve(new Map<number | null, number>()),
  ]);

  /**
   * Budgets and actuals are held per entity, but the group reports one line per
   * vertical *code* - RBJV's AIF and Akshayam's GIFT are different rows, while
   * the same code in both companies is one. Keying on the code rather than the
   * id is what makes the consolidated view add up instead of listing a vertical
   * twice.
   */
  const codeOf = new Map(verticals.map((v) => [v.id, v.code]));
  const keyOf = (code: string | null, verticalId: number | null) =>
    code ?? (verticalId === null ? UNASSIGNED : `id:${verticalId}`);

  interface Draft {
    code: string | null;
    name: string;
    unattributed: boolean;
    /** the budget's own running order; unbudgeted lines sort after it */
    order: number;
    annual: number;
    periodActual: number;
    cumulativeActual: number;
    periodRetainer: number;
    cumulativeRetainer: number;
    /** the revised quarterly budget over each window, when it is in use */
    revised?: { annual: number; period: number; cumulative: number };
  }
  const drafts = new Map<string, Draft>();

  for (const b of budgets) {
    const key = keyOf(b.code, b.vertical_id);
    const existing = drafts.get(key);
    if (existing) existing.annual += Number(b.annual);
    else
      drafts.set(key, {
        code: b.code,
        name: b.name,
        unattributed: key === UNASSIGNED,
        order: Number(b.sort_order),
        annual: Number(b.annual),
        periodActual: 0,
        cumulativeActual: 0,
        periodRetainer: 0,
        cumulativeRetainer: 0,
      });
  }

  /**
   * The revised quarterly budget, in place of the annual figures: each vertical's
   * budget over the window is its own quarters spread over the months and days
   * the window covers. A window of whole months is struck on whole months, the
   * way the rest of the app counts a part-month in full. A vertical with no
   * revised figure has none.
   */
  if (useRevised) {
    const scoped = verticals.filter(
      (v) =>
        (!entity.verticalIds || entity.verticalIds.includes(v.id)) &&
        (verticalId === null || v.id === verticalId),
    );
    // A code can sit under both companies (a stray GIFT in RBJV's books), so a
    // code reads every company that holds it - each vertical only its own budget.
    const slugsOf = new Map<string, string[]>();
    for (const v of verticals) slugsOf.set(v.code, [...(slugsOf.get(v.code) ?? []), v.slug]);
    const wholeMonths = (w: BudgetWindow) => {
      if (!w.monthAligned) return { start: w.start, end: w.end };
      const [y, m] = w.end.split("-").map(Number);
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return {
        start: `${w.start.slice(0, 7)}-01`,
        end: `${w.end.slice(0, 7)}-${String(last).padStart(2, "0")}`,
      };
    };
    const over = (code: string | null, w: { start: string; end: string }) => {
      if (!code) return 0;
      return (slugsOf.get(code) ?? []).reduce((sum, slug) => {
        const b = revisedBudgetForVertical(slug, code, w.start, w.end);
        return sum + (b ? (measure === "revenue" ? b.revenue : b.collection) : 0);
      }, 0);
    };
    const fy = { start: `${fyStartYear}-04-01`, end: `${fyStartYear + 1}-03-31` };
    // A vertical the revised budget carries but the old table did not still gets a row.
    for (const v of scoped) {
      const key = keyOf(v.code, v.id);
      if (!drafts.has(key) && over(v.code, fy) > 0) {
        drafts.set(key, {
          code: v.code,
          name: v.name,
          unattributed: false,
          order: Number(v.sort_order),
          annual: 0,
          periodActual: 0,
          cumulativeActual: 0,
          periodRetainer: 0,
          cumulativeRetainer: 0,
        });
      }
    }
    for (const d of drafts.values()) {
      d.annual = over(d.code, fy);
      d.revised = {
        annual: d.annual,
        period: over(d.code, wholeMonths(period)),
        cumulative: cumulative ? over(d.code, wholeMonths(cumulative)) : 0,
      };
    }
  }

  let hasUnbudgeted = false;
  const post = (rows: ActualRow[], field: "periodActual" | "cumulativeActual") => {
    for (const a of rows) {
      const code = a.vertical_id === null ? null : (codeOf.get(a.vertical_id) ?? null);
      const key = keyOf(code, a.vertical_id);
      let draft = drafts.get(key);
      if (!draft) {
        // Activity in a vertical nobody budgeted. Shown rather than dropped: a
        // dashboard whose actuals do not add up to the page's own total is
        // worse than one with an awkward extra line.
        hasUnbudgeted = true;
        draft = {
          code,
          name: a.name ?? "Not attributed to a vertical",
          unattributed: key === UNASSIGNED,
          order: 9999,
          annual: 0,
          periodActual: 0,
          cumulativeActual: 0,
          periodRetainer: 0,
          cumulativeRetainer: 0,
        };
        drafts.set(key, draft);
      }
      draft[field] += Number(a.actual);
    }
  };
  post(periodActuals, "periodActual");
  if (cumulative) post(cumulativeActuals, "cumulativeActual");

  const postRetainers = (
    source: Map<number | null, number>,
    field: "periodRetainer" | "cumulativeRetainer",
  ) => {
    for (const [verticalId, amount] of source) {
      const code = verticalId === null ? null : (codeOf.get(verticalId) ?? null);
      const draft = drafts.get(keyOf(code, verticalId));
      // A retainer against a vertical with no revenue and no budget has nowhere
      // to sit; the actuals loop above would already have created a row for any
      // vertical that billed anything at all.
      if (draft) draft[field] += Number(amount);
    }
  };
  postRetainers(periodRetainers, "periodRetainer");
  if (cumulative) postRetainers(cumulativeRetainers, "cumulativeRetainer");

  const rows: BudgetRow[] = [...drafts.values()]
    // The budget's running order, not size. The partners know the schedule by
    // its sequence and read down it for their own line; re-sorting the report
    // against the thing it reports on only makes them hunt.
    .sort((a, b) => a.order - b.order || b.annual - a.annual)
    .map((d) => ({
      code: d.code,
      name: d.name,
      unattributed: d.unattributed,
      annual: d.annual,
      period: cells(
        d.annual,
        d.periodActual,
        period.fraction,
        splits && period.monthAligned ? d.periodRetainer : null,
        d.revised?.period,
      ),
      ...(cumulative
        ? {
            cumulative: cells(
              d.annual,
              d.cumulativeActual,
              cumulative.fraction,
              splits && cumulative.monthAligned ? d.cumulativeRetainer : null,
              d.revised?.cumulative,
            ),
          }
        : {}),
    }));

  const sum = (pick: (r: BudgetRow) => BudgetCells | undefined) =>
    rows.reduce((t, r) => t + (pick(r)?.actual ?? 0), 0);
  const sumRetainer = (pick: (r: BudgetRow) => BudgetCells | undefined) =>
    rows.reduce((t, r) => t + (pick(r)?.retainership ?? 0), 0);
  const annual = rows.reduce((t, r) => t + r.annual, 0);

  const total: BudgetRow = {
    code: null,
    name: "Total",
    unattributed: false,
    annual,
    period: cells(
      annual,
      sum((r) => r.period),
      period.fraction,
      splits && period.monthAligned ? sumRetainer((r) => r.period) : null,
      useRevised ? rows.reduce((t, r) => t + (r.period?.periodBudget ?? 0), 0) : undefined,
    ),
    ...(cumulative
      ? {
          cumulative: cells(
            annual,
            sum((r) => r.cumulative),
            cumulative.fraction,
            splits && cumulative.monthAligned ? sumRetainer((r) => r.cumulative) : null,
            useRevised ? rows.reduce((t, r) => t + (r.cumulative?.periodBudget ?? 0), 0) : undefined,
          ),
        }
      : {}),
  };

  return { rows, total, hasUnbudgeted, cumulativeLabel: cumulative?.label ?? null, revised: useRevised };
}

/** What a measure did in each month of a window, by vertical - the same figures `actualsByVertical` totals. */
export interface MonthlyVerticalActual {
  /** "2026-04" */
  month: string;
  verticalId: number | null;
  code: string | null;
  name: string | null;
  actual: number;
}

/**
 * Collections by month and vertical, from the very definition the Collections page's Budget vs actual
 * table totals: fee receipts (reimbursement recoveries left out) plus, for Akshayam, the revenue passed
 * on to RBJV once it is marked paid. Summed over the months of the window they equal that table's Actual
 * for the same window, vertical by vertical.
 */
export async function collectionByMonthAndVertical(opts: {
  entityIds: number[];
  verticalIds: number[] | null;
  verticalId: number | null;
  window: { start: string; end: string };
}): Promise<MonthlyVerticalActual[]> {
  const { entityIds, verticalIds, verticalId, window } = opts;
  const [receipts, transferred] = await Promise.all([
    query<{ m: string; vertical_id: number | null; code: string | null; name: string | null; actual: number }>(
      `select to_char(p.payment_date, 'YYYY-MM') as m, a.vertical_id, v.code, max(v.name) as name,
              sum(case when a.is_reimbursement then 0 else a.amount_base end)::numeric as actual
         from payment_allocations a
         join payments p on p.id = a.payment_id
         left join verticals v on v.id = a.vertical_id
        where a.entity_id = any($1::int[]) and p.payment_date between $2 and $3
          ${verticalScope("$4", "a.vertical_id")}
          and ($5::int is null or a.vertical_id = $5)
        group by 1, 2, 3`,
      [entityIds, window.start, window.end, verticalIds, verticalId],
    ),
    query<{ m: string; vertical_id: number | null; code: string | null; name: string | null; actual: number }>(
      `select to_char(t.invoice_date, 'YYYY-MM') as m, t.vertical_id, v.code, max(v.name) as name,
              -sum(t.amount)::numeric as actual
         from revenue_transfer_entries t
         left join verticals v on v.id = t.vertical_id
        where t.entity_id = any($1::int[]) and t.entity_id in (select id from entities where slug = 'akshayam')
          and t.invoice_date between $2 and $3
          and lower(coalesce(t.status, '')) = 'paid'
          ${verticalScope("$4", "t.vertical_id")}
          and ($5::int is null or t.vertical_id = $5)
        group by 1, 2, 3`,
      [entityIds, window.start, window.end, verticalIds, verticalId],
    ),
  ]);
  return [...receipts, ...transferred].map((r) => ({
    month: r.m,
    verticalId: r.vertical_id,
    code: r.code,
    name: r.name,
    actual: Number(r.actual),
  }));
}
