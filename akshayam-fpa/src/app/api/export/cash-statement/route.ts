import { NextResponse } from "next/server";
import { apiGuard } from "@/lib/auth/dal";
import { getEntity } from "@/lib/entity";
import { dateLabel } from "@/lib/format";
import { fyLabel } from "@/lib/period";
import { cashBalances, computeTotals, type CashLineRow, type CashRow } from "@/lib/cash-statement-calc";
import { buildCashStatement } from "@/lib/reports/cash-statement";
import {
  addSheet,
  colLetter,
  createWorkbook,
  exportFilename,
  fx,
  sheetRef,
  sheetRowOf,
  type SheetCell,
  type SheetColumn,
} from "@/lib/reports/xlsx";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { denied } = await apiGuard("reports.export");
  if (denied) return denied;

  try {
    const entity = await getEntity();
    if (entity.verticalIds) {
      return NextResponse.json({ error: "The cash flow statement is for a company or the group." }, { status: 400 });
    }
    const fy = Number(new URL(request.url).searchParams.get("fy"));
    if (!Number.isInteger(fy) || fy < 2000) {
      return NextResponse.json({ error: "A financial year is required." }, { status: 400 });
    }

    const s = await buildCashStatement({ entity, fyStartYear: fy });
    const actualKeys = s.months.filter((m) => !m.forecast).map((m) => m.key);
    const forecastMonths = s.months.filter((m) => m.forecast);

    /**
     * The two tables of the page. "actual": all twelve months, the ledger's, a month not yet posted
     * empty. "forecast": the months after the last posted one, opening on its closing cash.
     *
     * Everything that is arithmetic is a formula. A line made of parts is the sum of them; every total
     * is worked from the lines above it; the closing cash is the opening plus the net change, and the
     * next month opens on it; the right-hand column adds the months. What the ledger gives, and what
     * is keyed on a forecast, are the only typed-in figures. The collapsed sheet's lines are links to
     * the expanded sheet's cells, so the two cannot disagree.
     */
    type Plan =
      | { type: "opening" }
      | { type: "heading"; label: string }
      | { type: "subheading"; label: string }
      | { type: "line"; row: CashLineRow }
      | { type: "party"; head: CashLineRow; name: string; series: Record<string, number> }
      | { type: "total"; row: Extract<CashRow, { kind: "total" }> }
      | { type: "closing" };
    interface Grid {
      columns: SheetColumn[];
      rows: SheetCell[][];
      emphasise: number[];
      /** the row index of each line and total, by code */
      at: Map<string, number>;
      closing: number;
      /** the column index of each month key */
      colOf: (key: string) => number;
    }
    const NAMES = {
      "actual:false": "Actual (collapsed)",
      "actual:true": "Actual (expanded)",
      "forecast:false": "Forecast (collapsed)",
      "forecast:true": "Forecast (expanded)",
    } as const;
    const nameOf = (mode: "actual" | "forecast", expanded: boolean) => NAMES[`${mode}:${expanded}` as keyof typeof NAMES];
    // Row numbers on a sheet: the title block is the same for every sheet here, so any context will do.
    const rowNo = (index: number) => sheetRowOf(["."], index);

    // The collections against invoices billed outside the books: a sheet of their own, a column for each actual month,
    // and the statement's OSB line links to that sheet's total for the month.
    const osbSheet = "OSB collections";
    const osbContext = [
      entity.name,
      fyLabel(fy),
      "Collections against invoices billed outside the books (OSB). They are in the verticals' collections but no money reached the bank, so the statement takes them off on their own line, not netted into Receipts at the bank not in Collections",
    ];
    const osbItems = s.osbReceipts.slice().sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
    const osbTotalRow = sheetRowOf(osbContext, osbItems.length);

    // The customer advances: a sheet of their own the same way, and the statement's line links to its total.
    const advanceSheet = "Customer advances";
    const advanceContext = [
      entity.name,
      fyLabel(fy),
      "Money customers paid in advance of an invoice (booked to an Unadjusted credit account) and the advances paid back to them. Not a vertical's fee collection until the customer is billed, so the statement shows them on their own line, apart from Receipts at the bank not in Collections",
    ];
    const advanceItems = s.customerAdvances.slice().sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
    const advanceTotalRow = sheetRowOf(advanceContext, advanceItems.length);

    const grid = (
      mode: "actual" | "forecast",
      expanded: boolean,
      links?: { to: { name: string; grid: Grid } },
      opening?: string,
    ): Grid => {
      const forecast = mode === "forecast";
      const months = forecast ? forecastMonths : s.months;
      const worked = forecast ? forecastMonths.map((m) => m.key) : actualKeys;
      const { resolved, totals } = computeTotals(s.layout, s.values, worked);
      const actualClosing = actualKeys.length
        ? cashBalances(s.openingCash, computeTotals(s.layout, s.values, actualKeys).totals.net_change, actualKeys).closing[actualKeys[actualKeys.length - 1]]
        : s.openingCash;
      const bal = cashBalances(forecast ? actualClosing : s.openingCash, totals.net_change, worked);
      const colOf = (key: string) => 1 + months.findIndex((m) => m.key === key);
      const firstWorked = worked.length ? colOf(worked[0]) : -1;
      const lastWorked = worked.length ? colOf(worked[worked.length - 1]) : -1;

      const columns: SheetColumn[] = [
        { header: "Particulars", type: "text", strong: true },
        ...months.map((m) => ({
          header: `${m.label}\n${forecast ? "Forecast" : worked.includes(m.key) ? "Actual" : "Not yet posted"}`,
          type: "money" as const,
        })),
        { header: forecast ? "Forecast\ntotal" : "Actual\nto date", type: "money", strong: true },
      ];

      // First the order of the rows, so a formula can name a row that comes later.
      const plan: Plan[] = [{ type: "opening" }];
      for (const row of s.layout) {
        if (row.kind === "heading") plan.push({ type: "heading", label: row.label });
        else if (row.kind === "subheading") plan.push({ type: "subheading", label: row.label });
        else if (row.kind === "line") {
          // Collapsed: the lines that are parts of another line (a vertical, a head under all other expenses) are left out.
          if (row.parent && !expanded) continue;
          plan.push({ type: "line", row });
          // Expanded: under a head of the actual months, the parties paid.
          if (expanded && !forecast && !row.hasChildren) {
            for (const p of s.parties[row.code] ?? []) {
              const series: Record<string, number> = {};
              for (const k of actualKeys) series[k] = p.values[k] ?? 0;
              if (Object.values(series).every((v) => Math.abs(v) < 0.5)) continue;
              plan.push({ type: "party", head: row, name: p.name, series });
            }
          }
        } else plan.push({ type: "total", row });
      }
      plan.push({ type: "closing" });

      const at = new Map<string, number>();
      plan.forEach((item, i) => {
        if (item.type === "opening") at.set("opening", i);
        else if (item.type === "line" || item.type === "total") at.set(item.row.code, i);
        else if (item.type === "closing") at.set("closing", i);
      });
      const cell = (row: number, col: number) => `${colLetter(col)}${rowNo(row)}`;
      const rowOfCode = (code: string) => at.get(code)!;
      const sumAcross = (row: number, value: number): SheetCell =>
        worked.length ? fx(`SUM(${cell(row, firstWorked)}:${cell(row, lastWorked)})`, value) : value;

      const rows: SheetCell[][] = [];
      const emphasise: number[] = [];
      const labelOf = (item: Plan): string => {
        if (item.type === "opening") return "Opening cash";
        if (item.type === "closing") return "Closing cash";
        if (item.type === "heading" || item.type === "subheading") return item.label;
        if (item.type === "total") return item.row.label;
        if (item.type === "party") return `${item.head.parent ? "        " : "    "}${item.name}`;
        // A part of another line is set in from it.
        return item.row.parent ? `    ${item.row.label}` : item.row.label;
      };
      const lines = plan.flatMap((item) => (item.type === "line" ? [item.row] : []));
      // A section's own lines, not the parts of a line: what a total adds up.
      const topOf = (section: string) => lines.filter((l) => l.section === section && !l.parent);
      const refs = (codes: string[], col: number) => codes.map((c) => cell(rowOfCode(c), col));

      plan.forEach((item, i) => {
        if (item.type === "opening" || item.type === "closing" || item.type === "total") emphasise.push(i);
        const out: SheetCell[] = [labelOf(item)];
        for (const m of months) {
          const c = colOf(m.key);
          if (item.type === "heading" || item.type === "subheading" || !worked.includes(m.key)) {
            out.push(null);
          } else if (item.type === "opening") {
            const value = bal.opening[m.key];
            if (m.key === worked[0]) out.push(opening ? fx(opening, value) : value);
            else out.push(fx(cell(rowOfCode("closing"), c - 1), value));
          } else if (item.type === "closing") {
            out.push(fx(`${cell(rowOfCode("opening"), c)}+${cell(rowOfCode("net_change"), c)}`, bal.closing[m.key]));
          } else if (item.type === "party") {
            out.push(item.series[m.key] ?? 0);
          } else if (item.type === "line") {
            const value = resolved[item.row.code][m.key];
            const theirs = links?.to.grid.at.get(item.row.code);
            if (links && theirs !== undefined) {
              out.push(fx(sheetRef(links.to.name, `${colLetter(c)}${rowNo(theirs)}`), value));
            } else if (item.row.hasChildren) {
              const parts = lines.filter((l) => l.parent === item.row.code).map((l) => l.code);
              out.push(parts.length ? fx(`SUM(${refs(parts, c).join(",")})`, value) : value);
            } else if (item.row.code === "customers:advance" && mode === "actual" && advanceItems.length > 0) {
              out.push(fx(sheetRef(advanceSheet, `${colLetter(4 + actualKeys.indexOf(m.key))}${advanceTotalRow}`), value));
            } else if (item.row.code === "customers:osb" && mode === "actual" && osbItems.length > 0) {
              // taken off: minus the sheet's total for the month
              out.push(fx(`-${sheetRef(osbSheet, `${colLetter(3 + actualKeys.indexOf(m.key))}${osbTotalRow}`)}`, value));
            } else out.push(value);
          } else {
            // A total, worked from the lines of its own sheet.
            const value = totals[item.row.code][m.key];
            const list = (section: string) => refs(topOf(section).map((l) => l.code), c);
            const total = (code: string) => cell(rowOfCode(code), c);
            let f: string | null = null;
            switch (item.row.code) {
              case "total_receipts":
                if (list("receipts").length) f = `SUM(${list("receipts").join(",")})`;
                break;
              case "total_payments":
                if (list("payments").length) f = `SUM(${list("payments").join(",")})`;
                break;
              case "total_statutory":
                if (list("statutory").length) f = `SUM(${list("statutory").join(",")})`;
                break;
              case "cfo":
                f = `${total("total_receipts")}-${total("total_payments")}-${total("total_statutory")}`;
                break;
              case "cfi":
                if (list("investing").length) f = `-SUM(${list("investing").join(",")})`;
                break;
              case "cff": {
                const parts = topOf("financing");
                if (parts.length) {
                  f = parts
                    .map((l, k) => {
                      const ref = cell(rowOfCode(l.code), c);
                      return k === 0 ? (l.sign < 0 ? `-${ref}` : ref) : `${l.sign < 0 ? "-" : "+"}${ref}`;
                    })
                    .join("");
                }
                break;
              }
              case "net_change":
                f = `${total("cfo")}+${total("cfi")}+${total("cff")}`;
                break;
            }
            out.push(f ? fx(f, value) : value);
          }
        }
        // The right-hand column.
        if (item.type === "heading" || item.type === "subheading") out.push(null);
        else if (item.type === "opening") {
          out.push(worked.length ? fx(cell(i, firstWorked), bal.opening[worked[0]]) : s.openingCash);
        } else if (item.type === "closing") {
          out.push(worked.length ? fx(cell(i, lastWorked), bal.closing[worked[worked.length - 1]]) : s.openingCash);
        } else if (item.type === "party") {
          out.push(sumAcross(i, worked.reduce((n, k) => n + (item.series[k] ?? 0), 0)));
        } else if (item.type === "line") {
          out.push(sumAcross(i, worked.reduce((n, k) => n + (resolved[item.row.code][k] ?? 0), 0)));
        } else {
          out.push(sumAcross(i, worked.reduce((n, k) => n + (totals[item.row.code][k] ?? 0), 0)));
        }
        rows.push(out);
      });
      return { columns, rows, emphasise, at, closing: rowOfCode("closing"), colOf };
    };

    const workbook = createWorkbook();
    // Each table twice: collapsed (the lines as they first show on the page) and expanded (every part of a line,
    // and for the actual months the parties paid under each head). The collapsed sheet is built on the expanded one.
    const sheetContext = (mode: "actual" | "forecast", expanded: boolean): string[] =>
      mode === "actual"
        ? [
            entity.name,
            fyLabel(fy),
            s.writtenTo ? `Ledger posted through ${dateLabel(s.writtenTo)}` : "No actual month",
            expanded ? "Every part of a line, and the parties paid under each head" : "Summary lines only; the expanded sheet has the parts and the parties",
          ]
        : [
            entity.name,
            fyLabel(fy),
            `${forecastMonths[0]?.label} to ${forecastMonths[forecastMonths.length - 1]?.label}, opening on the last actual month's closing cash`,
            expanded ? "Budget, with the figures keyed on the statement; every part of a line" : "Budget, with the figures keyed on the statement",
          ];
    const addGrid = (mode: "actual" | "forecast", expanded: boolean, g: Grid) =>
      addSheet(workbook, {
        name: nameOf(mode, expanded),
        title: `${mode === "actual" ? "Cash flow statement — actual, direct method" : "Cash forecast — direct method"} (${expanded ? "expanded" : "collapsed"})`,
        context: sheetContext(mode, expanded),
        columns: g.columns,
        rows: g.rows,
        emphasise: g.emphasise,
        freezeColumns: 1,
      });

    const actualExpanded = grid("actual", true);
    const actualCollapsed = grid("actual", false, { to: { name: nameOf("actual", true), grid: actualExpanded } });
    addGrid("actual", false, actualCollapsed);
    addGrid("actual", true, actualExpanded);
    if (forecastMonths.length > 0) {
      // The first forecast month opens on the last actual month's closing cash, on the collapsed actual sheet.
      const opening = actualKeys.length
        ? sheetRef(
            nameOf("actual", false),
            `${colLetter(actualCollapsed.colOf(actualKeys[actualKeys.length - 1]))}${rowNo(actualCollapsed.closing)}`,
          )
        : undefined;
      const forecastExpanded = grid("forecast", true, undefined, opening);
      const forecastCollapsed = grid("forecast", false, { to: { name: nameOf("forecast", true), grid: forecastExpanded } }, opening);
      addGrid("forecast", false, forecastCollapsed);
      addGrid("forecast", true, forecastExpanded);
    }

    // Under each head, the parties paid: what opens under a line on the page.
    const partyContext = [
      entity.name,
      fyLabel(fy),
      "Each head of the statement and the parties its payments went to, in the actual months; “In vendor list” says whether the party is in the uploaded vendor list",
    ];
    const partyRows: SheetCell[][] = [];
    for (const row of s.layout) {
      if (row.kind !== "line" || row.hasChildren) continue;
      const parties = s.parties[row.code] ?? [];
      for (const p of parties) {
        const cells = actualKeys.map((k) => p.values[k] ?? 0);
        if (cells.every((v) => Math.abs(v) < 0.5)) continue;
        // The right-hand column adds the months of its own row.
        const r = sheetRowOf(partyContext, partyRows.length);
        const total = fx(`SUM(D${r}:${colLetter(2 + actualKeys.length)}${r})`, cells.reduce((a, b) => a + b, 0));
        partyRows.push([row.label, p.name, p.listed === null ? "" : p.listed ? "Yes" : "No", ...cells, total]);
      }
    }
    if (partyRows.length > 0) {
      addSheet(workbook, {
        name: "Payments by party",
        title: "Payments by head of expense and the parties paid",
        context: partyContext,
        columns: [
          { header: "Head", type: "text", strong: true },
          { header: "Party", type: "text", strong: true },
          { header: "In vendor list", type: "text" },
          ...actualKeys.map((k) => ({ header: s.months.find((m) => m.key === k)!.label, type: "money" as const })),
          { header: "Actual\nto date", type: "money", strong: true },
        ],
        rows: partyRows,
        freezeColumns: 2,
      });
    }

    // Each vendor payment of the actual months and the bills it was applied to, to check a head of expense.
    const paymentRows: (string | number | null)[][] = [];
    for (const b of s.billPayments) {
      const parts = [
        ...b.matches.map((m) => [m.bill, m.billDate, m.amount, m.heads] as const),
        ...(b.unmatched > 0.004 ? [["(no bill found for this part)", null, b.unmatched, "the payee’s usual heads, else other payments"] as const] : []),
      ];
      parts.forEach((m, i) => {
        paymentRows.push([i === 0 ? b.company : null, i === 0 ? b.date : null, i === 0 ? b.payee : null, i === 0 ? b.number : null, i === 0 ? b.paid : null, m[0], m[1], m[2], m[3]]);
      });
    }
    addSheet(workbook, {
      name: "Bill payments",
      title: "Vendor payments and the bills they were applied to",
      context: [entity.name, fyLabel(fy), "Each payment goes to its own bill, then the payee’s oldest bills still open; the head of expense is the bill’s"],
      columns: [
        { header: "Company", type: "text" },
        { header: "Payment date", type: "date" },
        { header: "Payee", type: "text", strong: true },
        { header: "Payment no.", type: "text" },
        { header: "Paid", type: "money", strong: true },
        { header: "Bill", type: "text" },
        { header: "Bill date", type: "date" },
        { header: "Applied to the bill", type: "money" },
        { header: "Head of expense", type: "text" },
      ],
      rows: paymentRows,
      totals: true,
    });
    // What is on the Other payments line, item by item: the payments no head of expense could be found for.
    addSheet(workbook, {
      name: "Other payments",
      title: "Payments on the Other payments line",
      context: [
        entity.name,
        fyLabel(fy),
        "Each is a payment from the bank with no head of expense to take it to: the payee has no bill in the ledger (a loan instalment, an advance, a deposit), or it was posted against a liability or a transfer",
      ],
      columns: [
        { header: "Company", type: "text" },
        { header: "Date", type: "date" },
        { header: "Payee or narration", type: "text", strong: true },
        { header: "Ledger entry type", type: "text" },
        { header: "Account on the other side", type: "text" },
        { header: "Paid", type: "money", strong: true },
        { header: "Why it has no head", type: "text" },
      ],
      rows: s.otherPayments
        .slice()
        .sort((x, y) => x.date.localeCompare(y.date) || Math.abs(y.amount) - Math.abs(x.amount))
        .map((o) => [o.company, o.date, o.payee || null, o.txnType, o.account, o.amount, o.reason]),
      totals: true,
    });
    if (osbItems.length > 0) {
      addSheet(workbook, {
        name: osbSheet,
        title: "Collections against invoices billed outside the books (OSB)",
        context: osbContext,
        columns: [
          { header: "Company", type: "text" },
          { header: "Payment date", type: "date" },
          { header: "Customer", type: "text", strong: true },
          ...actualKeys.map((k) => ({ header: s.months.find((m) => m.key === k)!.label, type: "money" as const })),
          { header: "Collected", type: "money", strong: true },
        ],
        rows: osbItems.map((o, i): SheetCell[] => {
          const r = sheetRowOf(osbContext, i);
          return [
            o.company,
            o.date,
            o.customer,
            ...actualKeys.map((k) => (k === o.month ? o.amount : null)),
            fx(`SUM(D${r}:${colLetter(2 + actualKeys.length)}${r})`, o.amount),
          ];
        }),
        totals: true,
        freezeColumns: 3,
      });
    }
    if (advanceItems.length > 0) {
      addSheet(workbook, {
        name: advanceSheet,
        title: "Customer advances: received, and paid back",
        context: advanceContext,
        columns: [
          { header: "Company", type: "text" },
          { header: "Date", type: "date" },
          { header: "Customer", type: "text", strong: true },
          { header: "What", type: "text" },
          ...actualKeys.map((k) => ({ header: s.months.find((m) => m.key === k)!.label, type: "money" as const })),
          { header: "Advance", type: "money", strong: true },
        ],
        rows: advanceItems.map((a, i): SheetCell[] => {
          const r = sheetRowOf(advanceContext, i);
          return [
            a.company,
            a.date,
            a.customer,
            a.kind === "received" ? "Advance received" : "Advance paid back",
            ...actualKeys.map((k) => (k === a.month ? a.amount : null)),
            fx(`SUM(E${r}:${colLetter(3 + actualKeys.length)}${r})`, a.amount),
          ];
        }),
        totals: true,
        freezeColumns: 4,
      });
    }
    // The customer receipts the bank ledger and the payments upload disagree on: the "Advances and other receipts" line.
    // an advance is on its own line and sheet; what is listed here is what the balancing line is left with
    const reconcileItems = s.receiptDifferences.filter((r) => !(r.advance && r.difference > 0.5));
    const reconcileContext = [
      entity.name,
      fyLabel(fy),
      "These explain the Receipts at the bank not in Collections line (an advance paid back to the customer later is on the payments side); correct the side that is wrong",
    ];
    addSheet(workbook, {
      name: "Receipts to reconcile",
      title: "Customer receipts: the bank ledger against the payments upload",
      context: reconcileContext,
      columns: [
        { header: "Company", type: "text" },
        { header: "Date", type: "date" },
        { header: "Customer or account", type: "text", strong: true },
        { header: "At the bank", type: "money" },
        { header: "In the payments upload", type: "money" },
        { header: "Difference (bank less upload)", type: "money", strong: true },
      ],
      // The difference is the bank's figure less the upload's, worked in the sheet from the two beside it.
      rows: reconcileItems.map((r, i): SheetCell[] => {
        const row = sheetRowOf(reconcileContext, i);
        return [r.company, r.date, r.customer, r.bank, r.upload, fx(`D${row}-E${row}`, r.difference)];
      }),
      totals: true,
    });

    /*
     * What the "Receipts at the bank not in Collections" line is made of, month by month: customer refunds not
     * netted against a vertical, payments of the upload Collections does not count in full, and the rest (bank
     * entries and the payments upload that do not match: the Receipts to reconcile sheet).
     */
    if (actualKeys.length > 0) {
      const monthSum = (items: { month: string; amount: number }[], k: string) =>
        items.filter((i) => i.month === k).reduce((n, i) => n + i.amount, 0);
      const refundsLeft = s.customerRefunds.filter((r) => !r.vertical && !r.note).map((r) => ({ month: r.month, amount: r.amount }));
      const refundsNetted = s.customerRefunds.filter((r) => r.vertical).map((r) => ({ month: r.month, amount: r.amount }));
      const left = s.uncountedReceipts.map((u) => ({ month: u.month, amount: u.left }));
      const line = (k: string) => s.values["customers:other"]?.[k] ?? 0;
      const summary: { label: string; of: (k: string) => number }[] = [
        { label: "Receipts at the bank not in Collections (the line on the statement)", of: line },
        { label: "  Customer refunds not netted against a vertical", of: (k) => monthSum(refundsLeft, k) },
        { label: "  Payments Collections does not count in full (see Receipts breakdown)", of: (k) => monthSum(left, k) },
        {
          label: "  Bank entries and the payments upload that do not match, and the rest (see Receipts to reconcile)",
          of: (k) => line(k) - monthSum(refundsLeft, k) - monthSum(left, k),
        },
        { label: "Memo: customer refunds netted against the vertical's collection", of: (k) => monthSum(refundsNetted, k) },
      ];
      const summaryContext = [entity.name, fyLabel(fy), "The three parts add up to the line. Refunds netted against a vertical are not on the line: they are taken off that vertical's collection"];
      const summaryAt = (row: number, col: number) => `${colLetter(col)}${sheetRowOf(summaryContext, row)}`;
      const lineRow = actualExpanded.at.get("customers:other");
      const summaryRows: SheetCell[][] = summary.map((r, i): SheetCell[] => {
        const months = actualKeys.map((k, c): SheetCell => {
          const value = r.of(k);
          // The line itself is the statement's own cell; the third part is what is left of the line once the
          // first two (the month's figures from the breakdown sheet) are taken out.
          if (i === 0 && lineRow !== undefined) {
            return fx(sheetRef(nameOf("actual", true), `${colLetter(actualExpanded.colOf(k))}${rowNo(lineRow)}`), value);
          }
          if (i === 3) return fx(`${summaryAt(0, 1 + c)}-${summaryAt(1, 1 + c)}-${summaryAt(2, 1 + c)}`, value);
          return value;
        });
        const toDate = fx(`SUM(${summaryAt(i, 1)}:${summaryAt(i, actualKeys.length)})`, actualKeys.reduce((n, k) => n + r.of(k), 0));
        return [r.label, ...months, toDate];
      });
      addSheet(workbook, {
        name: "Receipts summary",
        title: "What the Receipts at the bank not in Collections line is made of",
        context: summaryContext,
        columns: [
          { header: "Particulars", type: "text", strong: true },
          ...actualKeys.map((k) => ({ header: s.months.find((m) => m.key === k)!.label, type: "money" as const })),
          { header: "Actual\nto date", type: "money", strong: true },
        ],
        rows: summaryRows,
        emphasise: [0],
        freezeColumns: 1,
      });

      const breakdownContext = [
        entity.name,
        fyLabel(fy),
        "A payment: what the upload has less the part counted as fee and as reimbursement recovery is left out of Collections. A refund: money paid back to the customer, taken off the collection of the vertical shown",
      ];
      // What the upload has, less the part counted as fee and as reimbursement, is what is left out: worked in
      // the sheet from the three figures beside it. A refund's amount is its own figure.
      const breakdownItems: { date: string; cells: (row: number) => SheetCell[] }[] = [
        ...s.uncountedReceipts.map((u) => ({
          date: u.date,
          cells: (row: number): SheetCell[] => [
            "Payment not counted in full",
            u.company,
            u.date,
            u.customer,
            u.number || null,
            u.upload,
            u.fee,
            u.reimbursement,
            fx(`F${row}-G${row}-H${row}`, u.left),
            null,
          ],
        })),
        ...s.customerRefunds.map((r) => ({
          date: r.date,
          cells: (): SheetCell[] => [
            "Refund to a customer",
            r.company,
            r.date,
            r.customer,
            null,
            null,
            null,
            null,
            r.amount,
            r.vertical ?? r.note ?? "(none found: stays on the line)",
          ],
        })),
      ].sort((x, y) => String(x.date).localeCompare(String(y.date)));
      const breakdown: SheetCell[][] = breakdownItems.map((item, i) => item.cells(sheetRowOf(breakdownContext, i)));
      addSheet(workbook, {
        name: "Receipts breakdown",
        title: "Payments Collections does not count in full, and refunds to customers",
        context: breakdownContext,
        columns: [
          { header: "What", type: "text" },
          { header: "Company", type: "text" },
          { header: "Date", type: "date" },
          { header: "Customer", type: "text", strong: true },
          { header: "Payment no.", type: "text" },
          { header: "In the payments upload", type: "money" },
          { header: "Counted as fee", type: "money" },
          { header: "Counted as reimbursement", type: "money" },
          { header: "Left out of Collections / refund", type: "money", strong: true },
          { header: "Netted against vertical", type: "text" },
        ],
        rows: breakdown,
      });
    }

    const buffer = await workbook.xlsx.writeBuffer();
    return new NextResponse(buffer as ArrayBuffer, {
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="${exportFilename(entity.name, `Cash flow statement ${fyLabel(fy)}`)}"`,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not build the spreadsheet.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
