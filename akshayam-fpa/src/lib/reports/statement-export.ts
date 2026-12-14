import { getVerticals, type Entity } from "@/lib/entity";
import { fyLabel, fyMonths, groupByQuarter, quarterLabel, type FyMonth } from "@/lib/period";
import { buildBudgetVsActualPnl } from "@/lib/reports/budget-pnl";
import { buildEstablishmentDetail } from "@/lib/reports/establishment-detail";
import { buildExpenseDetail, type ExpenseDetailLine } from "@/lib/reports/expense-detail";
import {
  buildBalanceSheet,
  buildProfitAndLoss,
  type StatementResult,
} from "@/lib/reports/statements";
import { buildTeamCost } from "@/lib/reports/team-cost";
import { buildVerticalCostApportionment } from "@/lib/reports/vertical-cost-apportionment";
import {
  addSheet,
  colLetter,
  createWorkbook,
  fx,
  refOf,
  sheetRef,
  sheetRowOf,
  type SheetCell,
  type SheetSpec,
} from "@/lib/reports/xlsx";

/**
 * The three statements and the budget pack, as workbooks.
 *
 * On screen a statement collapses to quarters and expands on click. A sheet
 * cannot do that, so it carries every month *and* every quarter side by side -
 * the reader can hide what they do not want, which is the one thing a
 * spreadsheet is better at than a web page.
 */

export type StatementKind = "pnl" | "balance-sheet" | "budget-vs-actual";

const TITLES: Record<StatementKind, string> = {
  pnl: "Profit and Loss",
  "balance-sheet": "Balance Sheet",
  "budget-vs-actual": "Budget vs Actual",
};

export function statementTitle(kind: StatementKind): string {
  return TITLES[kind];
}

export function isStatementKind(value: string): value is StatementKind {
  return value in TITLES;
}

/**
 * Turn a statement into rows.
 *
 * `aggregate` is what a quarter or year column means. A P&L and a cash flow
 * add their months up; a balance sheet does not - three month-end positions do
 * not make a quarter, so those columns take the closing month instead. It is
 * the same rule the on-screen table follows, for the same reason.
 */
function statementSheet(
  statement: StatementResult,
  opts: {
    name: string;
    title: string;
    context: string[];
    aggregate: "sum" | "closing";
    /** lines whose own aggregation differs, e.g. opening and closing cash */
    perLine?: boolean;
    /** the heading of the closing column, where "FY Total" is not what it is */
    totalLabel?: string;
  },
): SheetSpec {
  const { months } = statement;
  const quarters = groupByQuarter(months);

  const columns: SheetSpec["columns"] = [
    { header: "Particulars", type: "text" },
    ...months.map((m) => ({ header: m.label, type: "money" as const })),
    ...quarters.map((q) => ({
      header: quarterLabel(q.quarter, months),
      type: "money" as const,
    })),
    {
      header: opts.totalLabel ?? (opts.aggregate === "closing" ? "Year end" : "FY Total"),
      type: "money",
      strong: true,
    },
  ];

  const combine = (
    line: (typeof statement.lines)[number],
    keys: string[],
  ): number => {
    const how = (opts.perLine && line.columnAggregate) || (opts.aggregate === "closing" ? "last" : "sum");
    if (how === "last") return line.values[keys[keys.length - 1]] ?? 0;
    if (how === "first") return line.values[keys[0]] ?? 0;
    return keys.reduce((sum, k) => sum + (line.values[k] ?? 0), 0);
  };

  /*
    Every figure that is arithmetic on other figures of the sheet is a formula, so the sheet can be
    followed and kept in step by hand:
      - a group (level 0) is the sum of the account lines under it, month by month;
      - a subtotal is the groups it adds up, a cost line subtracting;
      - a quarter or year column is the sum of its month cells, or - for a position such as a
        balance sheet or opening cash - the closing (or opening) month's cell.
    Only the account lines' months, which come from the ledger, are typed-in figures.
  */
  const rowOf = (index: number) => sheetRowOf(opts.context, index);
  const monthCol = (i: number) => 1 + i;
  const emphasise: number[] = [];
  const rows = statement.lines.map((line, index) => {
    if (line.isSubtotal || line.level === 0) emphasise.push(index);
    const label = line.level === 1 ? `    ${line.name}` : line.name;
    const at = (col: number) => `${colLetter(col)}${rowOf(index)}`;

    // The account lines under a group: the run of level-1 lines that follow it in the same group.
    let childFrom = -1;
    let childTo = -1;
    if (line.level === 0 && !line.isSubtotal) {
      for (let j = index + 1; j < statement.lines.length; j++) {
        const next = statement.lines[j];
        if (next.level !== 1 || next.groupCode !== line.groupCode) break;
        if (childFrom < 0) childFrom = j;
        childTo = j;
      }
    }
    // A subtotal's sources: the group lines it names, each as plus or minus.
    const sources = line.isSubtotal && line.subtotalOf
      ? line.subtotalOf
          .map((code) => statement.lines.findIndex((l) => l.level === 0 && l.groupCode === code))
          .filter((j) => j >= 0)
      : [];

    const monthCell = (m: FyMonth, i: number): SheetCell => {
      // Sign is applied here, so the sheet reads the way the screen does: a
      // cost as a positive number on a line that subtracts.
      const value = combine(line, [m.key]) * line.sign;
      const col = monthCol(i);
      if (childFrom >= 0) {
        return fx(`SUM(${colLetter(col)}${rowOf(childFrom)}:${colLetter(col)}${rowOf(childTo)})`, value);
      }
      if (sources.length > 0) {
        const terms = sources.map((j, k) => {
          const coef = line.sign * statement.lines[j].sign;
          const ref = `${colLetter(col)}${rowOf(j)}`;
          return k === 0 ? (coef < 0 ? `-${ref}` : ref) : `${coef < 0 ? "-" : "+"}${ref}`;
        });
        return fx(terms.join(""), value);
      }
      return value;
    };

    // A quarter or year column, from the month cells it covers.
    const aggregate = (keys: string[]): SheetCell => {
      const how = (opts.perLine && line.columnAggregate) || (opts.aggregate === "closing" ? "last" : "sum");
      const value = combine(line, keys) * line.sign;
      const idx = keys.map((k) => months.findIndex((m) => m.key === k)).filter((i) => i >= 0);
      if (idx.length === 0) return value;
      const first = at(monthCol(Math.min(...idx)));
      const last = at(monthCol(Math.max(...idx)));
      if (how === "last") return fx(last, value);
      if (how === "first") return fx(first, value);
      return idx.length === 1 ? fx(first, value) : fx(`SUM(${first}:${last})`, value);
    };

    return [
      label,
      ...months.map((m, i) => monthCell(m, i)),
      ...quarters.map((q) => aggregate(q.months.map((m) => m.key))),
      aggregate(months.map((m) => m.key)),
    ];
  });

  return {
    name: opts.name,
    title: opts.title,
    context: opts.context,
    columns,
    rows,
    emphasise,
    freezeColumns: 1,
  };
}

export async function buildStatementWorkbook(opts: {
  kind: StatementKind;
  entity: Entity;
  fyStartYear: number;
  verticalId?: number | null;
  verticalName?: string | null;
  /** the reporting-period window, when it is a sub-year range */
  window?: { start: string; end: string };
  /** balance-sheet "as of" date */
  asOf?: string;
  /** the whole months the period touches - the columns of the BvA sheet */
  periodMonths?: FyMonth[];
  /** the period's human label, for the sheet's context line */
  periodLabel?: string;
  /** the months from 1 April to the ledger's latest month, for the Other-expenses YTD columns */
  ytdMonths?: FyMonth[];
}) {
  const {
    kind,
    entity,
    fyStartYear,
    verticalId = null,
    verticalName = null,
    window,
    asOf,
    periodLabel,
  } = opts;
  const workbook = createWorkbook();
  const context = [entity.name, periodLabel ?? fyLabel(fyStartYear)];
  if (verticalName) context.push(verticalName);

  if (kind === "pnl") {
    /*
      A pack: the company's consolidated P&L on the first sheet, then one sheet for
      each vertical - every month in its own column, then each quarter's total, then
      the year-to-date total, in rupees as the ledger has them. It is the same
      statement the page shows, struck once for the company and once per vertical,
      so the vertical sheets add up to the consolidated one (less any cost not
      tagged to a vertical, which sits in the consolidated figure only).

      The pack does not depend on the page's vertical picker: whichever vertical is
      on screen, the file carries all of them. A group has no verticals of its own
      to list, so it gets the one consolidated sheet; a team lead's slice gets its
      own verticals.
    */
    const verticals = await getVerticals(entity);
    const partial = (statement: StatementResult) => statement.months.length < 12;
    const totalLabel = (statement: StatementResult) => (partial(statement) ? "YTD total" : "FY total");
    const short = entity.name.split(/[\s&]/)[0] || entity.name;

    // A vertical head's login holds one vertical: its consolidated figure is that
    // vertical's own sheet, so it is not written twice.
    const single = entity.verticalIds !== null && verticals.length === 1;
    if (!single) {
      const consolidated = await buildProfitAndLoss({ entity, fyStartYear, verticalId: null, window });
      addSheet(workbook, {
        ...statementSheet(consolidated, {
          name: `${short} consolidated`,
          title: `Profit and Loss - ${short} consolidated`,
          context: [entity.name, periodLabel ?? fyLabel(fyStartYear), "all verticals", "in rupees"],
          aggregate: "sum",
          totalLabel: totalLabel(consolidated),
        }),
      });
    }

    for (const v of verticals) {
      const statement = await buildProfitAndLoss({ entity, fyStartYear, verticalId: v.id, window });
      // A vertical with nothing in the period has no P&L to read - left out rather
      // than adding an empty sheet.
      const active = statement.lines.some((l) =>
        statement.months.some((m) => Math.abs(l.values[m.key] ?? 0) >= 0.5),
      );
      if (!active && !single) continue;
      addSheet(workbook, {
        ...statementSheet(statement, {
          name: `${v.code} ${v.name}`,
          title: `Profit and Loss - ${v.name}`,
          context: [entity.name, periodLabel ?? fyLabel(fyStartYear), v.name, "in rupees"],
          aggregate: "sum",
          totalLabel: totalLabel(statement),
        }),
      });
    }
    return workbook;
  }

  if (kind === "balance-sheet") {
    const statement = await buildBalanceSheet({ entity, fyStartYear, asOf });
    addSheet(workbook, {
      ...statementSheet(statement, {
        name: "Balance Sheet",
        title: "Balance Sheet",
        context: [...context, "position at each period end"],
        aggregate: "closing",
      }),
    });
    return workbook;
  }

  // ---------- budget vs actual ----------

  // A slice - a team lead's own single-vertical book, or Raja's GIFT+AIF cut -
  // has no budgeted P&L of its own, the same reason the page holds the
  // statement, common-size and apportionment cards back for one. Team cost
  // still applies: its budget is hard-coded per vertical, so it works for any
  // cut of the verticals, slice included.
  const isSlice = entity.verticalIds !== null;
  const months = opts.periodMonths ?? fyMonths(fyStartYear);
  const allMonths = fyMonths(fyStartYear);
  const ytdMonths = opts.ytdMonths ?? months;

  let teamCostBudget = { period: 0, ytd: 0, annual: 0 };

  if (!isSlice) {
    const statement = await buildBudgetVsActualPnl({ entity, fyStartYear, verticalId, window });
    // Every other company's budget never carries this group code, so the row
    // would only ever read nil - left off their sheet the same way the page
    // leaves it off their statement card.
    const statementLines =
      entity.slug === "akshayam"
        ? statement.lines
        : statement.lines.filter((l) => l.code !== "common_cost_apportionment");

    /*
      Budget vs Actual, with every derived figure a formula: a subtotal is the lines it adds up (a cost
      line subtracting), the FY columns add the months' cells, the variance is the FY cells' difference and
      the achievement their ratio. Only the ledger's and the budget's own monthly figures are typed in.
    */
    const bvaName = "Budget vs Actual";
    const bvaContext = [...context, "budget and actual are the same definition on both sides"];
    const bvaRow = (index: number) => sheetRowOf(bvaContext, index);
    const budgetCol = (i: number) => 1 + 2 * i;
    const actualCol = (i: number) => 2 + 2 * i;
    const fyBudgetCol = 1 + 2 * months.length;
    const fyActualCol = fyBudgetCol + 1;
    const rowAt = (index: number, col: number) => `${colLetter(col)}${bvaRow(index)}`;

    const bvaRows: SheetCell[][] = statementLines.map((line, index) => {
      const budget = months.reduce((s, m) => s + line.budget[m.key], 0);
      const actual = months.reduce((s, m) => s + line.actual[m.key], 0);
      // A subtotal's sources: the lines it names that are on this sheet, each added or taken off.
      const sources = line.isSubtotal && line.subtotalOf
        ? line.subtotalOf
            .map((code) => statementLines.findIndex((l) => l.code === code))
            .filter((j) => j >= 0)
        : [];
      const subtotal = (col: number, value: number): SheetCell => {
        if (sources.length === 0) return value;
        const terms = sources.map((j, k) => {
          const ref = rowAt(j, col);
          const minus = statementLines[j].sign === -1;
          return k === 0 ? (minus ? `-${ref}` : ref) : `${minus ? "-" : "+"}${ref}`;
        });
        return fx(terms.join(""), value);
      };
      const fy = (cols: number[], value: number): SheetCell =>
        cols.length === 1 ? fx(rowAt(index, cols[0]), value) : fx(`SUM(${cols.map((c) => rowAt(index, c)).join(",")})`, value);
      // Favourable means more revenue or less cost, so the sign follows the
      // line rather than a blind subtraction.
      const variance = line.sign === -1 ? budget - actual : actual - budget;
      const variancePos = line.sign === -1
        ? `${rowAt(index, fyBudgetCol)}-${rowAt(index, fyActualCol)}`
        : `${rowAt(index, fyActualCol)}-${rowAt(index, fyBudgetCol)}`;
      return [
        line.sign === -1 && !line.isSubtotal ? `Less: ${line.name}` : line.name,
        ...months.flatMap((m, i) => [subtotal(budgetCol(i), line.budget[m.key]), subtotal(actualCol(i), line.actual[m.key])]),
        months.length > 0 ? fy(months.map((_, i) => budgetCol(i)), budget) : budget,
        months.length > 0 ? fy(months.map((_, i) => actualCol(i)), actual) : actual,
        fx(variancePos, variance),
        fx(
          `IF(${rowAt(index, fyBudgetCol)}=0,"",${rowAt(index, fyActualCol)}/${rowAt(index, fyBudgetCol)}*100)`,
          budget === 0 ? "" : (actual / budget) * 100,
        ),
      ];
    });

    addSheet(workbook, {
      name: bvaName,
      title: "Budget vs Actual",
      context: bvaContext,
      columns: [
        { header: "Particulars", type: "text" },
        ...months.flatMap((m) => [
          { header: `${m.label} Budget`, type: "money" as const },
          { header: `${m.label} Actual`, type: "money" as const },
        ]),
        { header: "FY Budget", type: "money", strong: true },
        { header: "FY Actual", type: "money", strong: true },
        { header: "Variance", type: "money" },
        { header: "% Achievement", type: "percent" },
      ],
      rows: bvaRows,
      emphasise: statementLines.map((l, i) => (l.isSubtotal ? i : -1)).filter((i) => i >= 0),
      freezeColumns: 1,
    });

    const revenue = statement.lines.find((l) => l.code === "revenue")!;
    const revenueIndex = statementLines.findIndex((l) => l.code === "revenue");
    const shown = months.filter((m) => Math.abs(revenue.actual[m.key]) > 0.5);
    const share = (value: number, base: number) => (Math.abs(base) < 0.5 ? "" : (value / base) * 100);
    // Each cell is the line's cell on the Budget vs Actual sheet over that sheet's revenue cell.
    const ratio = (index: number, col: number, value: number | string): SheetCell => {
      const num = sheetRef(bvaName, rowAt(index, col));
      const base = sheetRef(bvaName, rowAt(revenueIndex, col));
      return fx(`IF(ABS(${base})<0.5,"",${num}/${base}*100)`, value);
    };

    addSheet(workbook, {
      name: "Common size",
      title: "Common-size P&L by month",
      context: [...context, "each line as a percentage of the same month's revenue"],
      columns: [
        { header: "Particulars", type: "text" },
        ...shown.map((m) => ({ header: m.label, type: "percent" as const })),
        { header: "Year to date", type: "percent", strong: true },
        { header: "Budget FY", type: "percent" },
      ],
      rows: statementLines.map((line, index): SheetCell[] => {
        const ytd = share(
          months.reduce((s, m) => s + line.actual[m.key], 0),
          months.reduce((s, m) => s + revenue.actual[m.key], 0),
        );
        const budgetFy = share(
          months.reduce((s, m) => s + line.budget[m.key], 0),
          months.reduce((s, m) => s + revenue.budget[m.key], 0),
        );
        if (revenueIndex < 0 || months.length === 0) return [line.name, ...shown.map((m) => share(line.actual[m.key], revenue.actual[m.key])), ytd, budgetFy];
        return [
          line.name,
          ...shown.map((m) => ratio(index, actualCol(months.indexOf(m)), share(line.actual[m.key], revenue.actual[m.key]))),
          ratio(index, fyActualCol, ytd),
          ratio(index, fyBudgetCol, budgetFy),
        ];
      }),
      emphasise: statementLines.map((l, i) => (l.isSubtotal ? i : -1)).filter((i) => i >= 0),
      freezeColumns: 1,
    });

    // One sheet per quarter that has something to apportion.
    for (const quarter of [1, 2, 3, 4] as const) {
      const a = await buildVerticalCostApportionment({ entity, fyStartYear, quarter });
      if (!a.applicable) continue;

      const apportionContext = [
        ...context,
        `${a.start} to ${a.end}`,
        "Common's cost (with DSC's and HRCM's) spread on head count and ACC's cost equally over every vertical but DLR, across the verticals · contribution is the VPP line",
      ];
      // The Total column adds the verticals' cells of its row; a head's cell adds the lines under it; total
      // cost and contribution are worked from the rows above. Only the head count, the revenue and each
      // cost account's own amounts are typed in.
      const verticalCount = a.verticals.length;
      const cellAt = (index: number, col: number) => refOf(apportionContext, index, col);
      const rowTotal = (index: number, value: number): SheetCell =>
        verticalCount > 0 ? fx(`SUM(${cellAt(index, 1)}:${cellAt(index, verticalCount)})`, value) : value;
      const lineRows = (lines: typeof a.directTeamCostLines, from: number): SheetCell[][] =>
        lines.map((line, i) => [
          `    ${line.account}`,
          ...a.verticals.map((v) => line.amountByKey[v.key] ?? null),
          rowTotal(from + i, line.total),
        ]);
      /** A head row: each vertical's cell adds the head's own lines, which follow it. */
      const headRow = (
        label: string,
        index: number,
        lineCount: number,
        pick: (v: (typeof a.verticals)[number]) => number,
      ): SheetCell[] => [
        label,
        ...a.verticals.map((v, k) =>
          lineCount > 0
            ? fx(`SUM(${cellAt(index + 1, 1 + k)}:${cellAt(index + lineCount, 1 + k)})`, pick(v))
            : pick(v),
        ),
        rowTotal(index, a.verticals.reduce((s, v) => s + pick(v), 0)),
      ];

      const rows: SheetCell[][] = [
        ["Head count", ...a.verticals.map((v) => v.heads), rowTotal(0, a.verticals.reduce((s, v) => s + v.heads, 0))],
        ["Revenue", ...a.verticals.map((v) => v.revenue), rowTotal(1, a.verticals.reduce((s, v) => s + v.revenue, 0))],
      ];
      const emphasise = [0];
      const rule = [2];

      const heads: number[] = [];
      const addHead = (
        label: string,
        lines: typeof a.directTeamCostLines,
        pick: (v: (typeof a.verticals)[number]) => number,
      ) => {
        const index = rows.length;
        emphasise.push(index);
        heads.push(index);
        rows.push(headRow(label, index, lines.length, pick));
        rows.push(...lineRows(lines, index + 1));
      };
      addHead("Direct team cost", a.directTeamCostLines, (v) => v.directTeamCost);
      addHead("Direct overheads", a.directOverheadLines, (v) => v.directOverheads);
      // Other income booked to a vertical is a negative cost inside Total cost; it gets its own row so the
      // total can be followed from the rows above it.
      if (a.verticals.some((v) => v.otherIncome !== 0) || a.otherIncomeLines.length > 0) {
        addHead("Other income (a negative cost)", a.otherIncomeLines, (v) => v.otherIncome);
      }
      addHead("Common cost (incl DSC and HRCM cost) — apportioned", a.commonCostLines, (v) => v.commonApportioned);
      addHead("ACC cost — apportioned equally", a.accCostLines, (v) => v.accApportioned);

      rule.push(rows.length);
      emphasise.push(rows.length);
      const totalCostIndex = rows.length;
      rows.push([
        "Total cost",
        ...a.verticals.map((v, k) => fx(heads.map((h) => cellAt(h, 1 + k)).join("+"), v.totalCost)),
        rowTotal(totalCostIndex, a.verticals.reduce((s, v) => s + v.totalCost, 0)),
      ]);
      emphasise.push(rows.length);
      const contributionIndex = rows.length;
      rows.push([
        "Contribution",
        ...a.verticals.map((v, k) => fx(`${cellAt(1, 1 + k)}-${cellAt(totalCostIndex, 1 + k)}`, v.contribution)),
        rowTotal(contributionIndex, a.verticals.reduce((s, v) => s + v.contribution, 0)),
      ]);

      addSheet(workbook, {
        name: `Apportionment ${a.label.slice(0, 2)}`,
        title: `Cost apportionment — ${a.label}`,
        context: apportionContext,
        columns: [
          { header: "Particulars", type: "text" },
          ...a.verticals.map((v) => ({ header: v.label, type: "money" as const })),
          { header: "Total", type: "money", strong: true },
        ],
        // Head count is a count, not money; it is the only row that differs and
        // Excel takes the format from the column, so it is left unformatted
        // rather than given a column type the other rows would inherit.
        rows,
        emphasise,
        rule,
        freezeColumns: 1,
      });
    }

    // The statement's own Team cost budget, for the sheet's period and for the
    // whole year - proration follows the same curve the statement uses, the
    // same rule the on-screen card applies, so the two never disagree.
    const teamCostLine = statement.lines.find((l) => l.code === "direct_cost");
    const budgetOver = (ms: FyMonth[]) => ms.reduce((s, m) => s + (teamCostLine?.budget[m.key] ?? 0), 0);
    teamCostBudget = {
      period: budgetOver(months),
      ytd: budgetOver(ytdMonths),
      annual: budgetOver(allMonths),
    };
  }

  const teamCost = await buildTeamCost({
    entity,
    fyStartYear,
    periodMonths: months,
    ytdMonths,
    statementBudget: teamCostBudget,
  });
  if (teamCost.hasData) {
    // The sheet keeps the period-only shape it always had - the on-screen
    // card's YTD split is a separate change, not asked for in the export.
    const teamContext = [...context, "whole company · budget hard-coded from the plan"];
    const periodVariance = (budget: number, actual: number) => budget - actual;
    const periodPct = (budget: number, actual: number) =>
      budget ? (periodVariance(budget, actual) / budget) * 100 : "";
    // Variance and % are worked from the row's own budget and actual cells; the company row adds the roles.
    const at = (row: number, col: number) => refOf(teamContext, row, col);
    const derived = (row: number, budget: number, actual: number): SheetCell[] => [
      fx(`${at(row, 2)}-${at(row, 3)}`, periodVariance(budget, actual)),
      fx(`IF(${at(row, 2)}=0,"",${at(row, 4)}/${at(row, 2)}*100)`, periodPct(budget, actual)),
    ];
    const roleRows: SheetCell[][] = teamCost.company.roles.map((r, i) => [
      r.label,
      r.annualBudget,
      r.periodBudget,
      r.periodActual,
      ...derived(i, r.periodBudget, r.periodActual),
    ]);
    const roleCount = roleRows.length;
    const sumOfRoles = (col: number, value: number): SheetCell =>
      roleCount > 0 ? fx(`SUM(${at(0, col)}:${at(roleCount - 1, col)})`, value) : value;
    const totalRow: SheetCell[] = [
      `Team cost — ${teamCost.company.name}`,
      sumOfRoles(1, teamCost.company.annualBudget),
      sumOfRoles(2, teamCost.company.periodBudget),
      sumOfRoles(3, teamCost.company.periodActual),
      ...derived(roleCount, teamCost.company.periodBudget, teamCost.company.periodActual),
    ];
    addSheet(workbook, {
      name: "Team cost",
      title: "Team cost — budget vs actual",
      context: teamContext,
      columns: [
        { header: "Particulars", type: "text" },
        { header: "Annual budget", type: "money" },
        { header: "Period budget", type: "money" },
        { header: "Actual", type: "money" },
        { header: "Variance", type: "money" },
        { header: "% Variance", type: "percent" },
      ],
      rows: [...roleRows, totalRow],
      emphasise: [roleRows.length],
      rule: [roleRows.length],
      freezeColumns: 1,
    });
  }

  if (!isSlice) {
    const [establishment, expenseDetail] = await Promise.all([
      buildEstablishmentDetail({
        entity,
        fyStartYear,
        periodMonths: months,
        ytdMonths,
      }),
      buildExpenseDetail({ entity, fyStartYear, periodMonths: months, ytdMonths }),
    ]);

    if (establishment.hasData) {
      // The sheet keeps the period-only shape it always had - the on-screen
      // card's YTD split is a separate change, not asked for in the export.
      const establishmentContext = [...context, "budget is the office schedule, spread evenly"];
      const periodVariance = (budget: number, actual: number) => budget - actual;
      const periodPct = (budget: number, actual: number) =>
        budget ? (periodVariance(budget, actual) / budget) * 100 : "";
      // Variance and % are worked from the row's own cells; the total adds the lines above it.
      const at = (row: number, col: number) => refOf(establishmentContext, row, col);
      const derived = (row: number, budget: number, actual: number): SheetCell[] => [
        fx(`${at(row, 2)}-${at(row, 3)}`, periodVariance(budget, actual)),
        fx(`IF(${at(row, 2)}=0,"",${at(row, 4)}/${at(row, 2)}*100)`, periodPct(budget, actual)),
      ];
      const rows: SheetCell[][] = establishment.lines.map((l, i) => [
        l.label,
        l.isActualOnly ? null : l.annualBudget,
        l.isActualOnly ? null : l.periodBudget,
        l.periodActual,
        ...(l.isActualOnly ? [null, null] : derived(i, l.periodBudget, l.periodActual)),
      ]);
      const count = rows.length;
      const addUp = (col: number, value: number): SheetCell =>
        count > 0 ? fx(`SUM(${at(0, col)}:${at(count - 1, col)})`, value) : value;
      addSheet(workbook, {
        name: "Establishment cost",
        title: "Establishment cost — budget vs actual",
        context: establishmentContext,
        columns: [
          { header: "Particulars", type: "text" },
          { header: "Annual budget", type: "money" },
          { header: "Period budget", type: "money" },
          { header: "Actual", type: "money" },
          { header: "Variance", type: "money" },
          { header: "% Variance", type: "percent" },
        ],
        rows: [
          ...rows,
          [
            "Establishment cost",
            null,
            addUp(2, establishment.totals.periodBudget),
            addUp(3, establishment.totals.periodActual),
            ...derived(count, establishment.totals.periodBudget, establishment.totals.periodActual),
          ],
        ],
        emphasise: [rows.length],
        rule: [rows.length],
        freezeColumns: 1,
      });
    }

    if (expenseDetail.hasDetail) {
      addSheet(workbook, otherExpensesSheet(expenseDetail.lines, expenseDetail.totals, context));
    }
  }

  // A slice with no hard-coded Team cost budget of its own (e.g. a vertical
  // the plan carries at nil) would otherwise leave the workbook with no sheet
  // at all - a file Excel refuses to open.
  if (workbook.worksheets.length === 0) {
    addSheet(workbook, {
      name: "Budget vs Actual",
      title: "Budget vs Actual",
      context: [...context, "nothing budgeted for this company or vertical"],
      columns: [{ header: "Particulars", type: "text" }],
      rows: [],
    });
  }

  return workbook;
}

/**
 * The Other-expenses breakdown, grouped the way the on-screen card is: one
 * bold row per head (its Period and YTD figures summed across its lines),
 * the lines themselves indented beneath. A single-line head - the sheet's
 * heads that carry no breakdown - is just the one row, same as the screen.
 */
function otherExpensesSheet(
  lines: ExpenseDetailLine[],
  totals: {
    periodBudget: number;
    periodActual: number;
    ytdBudget: number;
    ytdActual: number;
    ytdVariance: number;
    ytdVariancePct: number | null;
  },
  context: string[],
): SheetSpec {
  const groups: { head: string; lines: ExpenseDetailLine[] }[] = [];
  const indexOf = new Map<string, number>();
  for (const line of lines) {
    if (!indexOf.has(line.head)) {
      indexOf.set(line.head, groups.length);
      groups.push({ head: line.head, lines: [] });
    }
    groups[indexOf.get(line.head)!].lines.push(line);
  }

  const signed = (l: ExpenseDetailLine, actual: number) => (l.isDeduction ? -actual : actual);
  const overheadsContext = [...context, "grouped by head; YTD is always 1 April to the ledger's latest month"];
  const rows: SheetCell[][] = [];
  const emphasise: number[] = [];
  const rule: number[] = [];
  const at = (row: number, col: number) => refOf(overheadsContext, row, col);

  // Columns: 1 period budget, 2 period actual, 3 YTD budget, 4 YTD actual, 5 YTD variance, 6 YTD %.
  // A line's variance and % are worked from its own cells; a deduction (income taken off the head) adds
  // to the variance because it is held as a positive amount and counts negative.
  const derived = (row: number, ytdBudget: number, ytdActual: number, deduction: boolean): SheetCell[] => {
    const variance = deduction ? ytdBudget + ytdActual : ytdBudget - ytdActual;
    return [
      fx(`${at(row, 3)}${deduction ? "+" : "-"}${at(row, 4)}`, variance),
      fx(`IF(${at(row, 3)}=0,"",${at(row, 5)}/${at(row, 3)}*100)`, ytdBudget ? (variance / ytdBudget) * 100 : ""),
    ];
  };
  const asLine = (l: ExpenseDetailLine, label: string, row: number): SheetCell[] => [
    label,
    l.isActualOnly ? null : l.periodBudget,
    l.periodActual,
    l.isActualOnly ? null : l.ytdBudget,
    l.ytdActual,
    ...(l.isActualOnly ? [null, null] : derived(row, l.ytdBudget, l.ytdActual, !!l.isDeduction)),
  ];

  const topLevel: number[] = [];
  for (const g of groups) {
    if (g.lines.length === 1 && g.lines[0].isHeadOnly) {
      topLevel.push(rows.length);
      rows.push(asLine(g.lines[0], g.lines[0].label, rows.length));
      continue;
    }

    const sums = g.lines.reduce(
      (acc, l) => {
        const periodActual = signed(l, l.periodActual);
        const ytdActual = signed(l, l.ytdActual);
        return {
          periodBudget: acc.periodBudget + l.periodBudget,
          periodActual: acc.periodActual + periodActual,
          ytdBudget: acc.ytdBudget + l.ytdBudget,
          ytdActual: acc.ytdActual + ytdActual,
        };
      },
      { periodBudget: 0, periodActual: 0, ytdBudget: 0, ytdActual: 0 },
    );
    const head = rows.length;
    topLevel.push(head);
    emphasise.push(head);
    rule.push(head);
    // The head adds its lines (a deduction taking off), which follow it.
    const first = head + 1;
    const last = head + g.lines.length;
    const addLines = (col: number, value: number, withDeduction: boolean): SheetCell => {
      if (!withDeduction) return fx(`SUM(${at(first, col)}:${at(last, col)})`, value);
      const terms = g.lines.map((l, k) => {
        const ref = at(first + k, col);
        return k === 0 ? (l.isDeduction ? `-${ref}` : ref) : `${l.isDeduction ? "-" : "+"}${ref}`;
      });
      return fx(terms.join(""), value);
    };
    const hasDeduction = g.lines.some((l) => l.isDeduction);
    rows.push([
      g.head,
      addLines(1, sums.periodBudget, false),
      addLines(2, sums.periodActual, hasDeduction),
      addLines(3, sums.ytdBudget, false),
      addLines(4, sums.ytdActual, hasDeduction),
      ...derived(head, sums.ytdBudget, sums.ytdActual, false),
    ]);
    for (const l of g.lines) rows.push(asLine(l, `    ${l.label}`, rows.length));
  }

  emphasise.push(rows.length);
  rule.push(rows.length);
  const overheadsRow = rows.length;
  // The total adds the heads - a head's own row, not the lines under it.
  const addHeads = (col: number, value: number): SheetCell =>
    topLevel.length > 0 ? fx(`SUM(${topLevel.map((r) => at(r, col)).join(",")})`, value) : value;
  rows.push([
    "Overheads",
    addHeads(1, totals.periodBudget),
    addHeads(2, totals.periodActual),
    addHeads(3, totals.ytdBudget),
    addHeads(4, totals.ytdActual),
    ...derived(overheadsRow, totals.ytdBudget, totals.ytdActual, false),
  ]);

  return {
    name: "Overheads",
    title: "Overheads — what it is made of",
    context: overheadsContext,
    columns: [
      { header: "Particulars", type: "text" },
      { header: "Period budget", type: "money" },
      { header: "Period actuals", type: "money" },
      { header: "YTD budget", type: "money" },
      { header: "YTD actuals", type: "money" },
      { header: "Variance (YTD)", type: "money" },
      { header: "% (YTD)", type: "percent" },
    ],
    rows,
    emphasise,
    rule,
    freezeColumns: 1,
  };
}
