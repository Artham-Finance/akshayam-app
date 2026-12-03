import { NextResponse } from "next/server";
import { apiGuard } from "@/lib/auth/dal";
import { getEntity } from "@/lib/entity";
import { dateLabel } from "@/lib/format";
import { fyLabel } from "@/lib/period";
import { cashBalances, computeTotals } from "@/lib/cash-statement-calc";
import { buildCashStatement } from "@/lib/reports/cash-statement";
import { addSheet, createWorkbook, exportFilename, type SheetColumn } from "@/lib/reports/xlsx";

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
     */
    const grid = (mode: "actual" | "forecast") => {
      const forecast = mode === "forecast";
      const months = forecast ? forecastMonths : s.months;
      const worked = forecast ? forecastMonths.map((m) => m.key) : actualKeys;
      const { resolved, totals } = computeTotals(s.layout, s.values, worked);
      const actualClosing = actualKeys.length
        ? cashBalances(s.openingCash, computeTotals(s.layout, s.values, actualKeys).totals.net_change, actualKeys).closing[actualKeys[actualKeys.length - 1]]
        : s.openingCash;
      const bal = cashBalances(forecast ? actualClosing : s.openingCash, totals.net_change, worked);
      const sum = (series: Record<string, number>) => worked.reduce((n, k) => n + (series[k] ?? 0), 0);
      const shown = (series: Record<string, number>) => months.map((m) => (worked.includes(m.key) ? series[m.key] : null));

      const columns: SheetColumn[] = [
        { header: "Particulars", type: "text", strong: true },
        ...months.map((m) => ({
          header: `${m.label}\n${forecast ? "Forecast" : worked.includes(m.key) ? "Actual" : "Not yet posted"}`,
          type: "money" as const,
        })),
        { header: forecast ? "Forecast\ntotal" : "Actual\nto date", type: "money", strong: true },
      ];
      const rows: (string | number | null)[][] = [];
      const emphasise: number[] = [];
      const push = (label: string, series: Record<string, number>, summary: number, bold = false) => {
        if (bold) emphasise.push(rows.length);
        rows.push([label, ...shown(series), summary]);
      };

      push("Opening cash", bal.opening, worked.length ? bal.opening[worked[0]] : s.openingCash, true);
      for (const row of s.layout) {
        if (row.kind === "heading" || row.kind === "subheading") {
          emphasise.push(rows.length);
          rows.push([row.label, ...new Array(columns.length - 1).fill(null)]);
        } else if (row.kind === "line") {
          // A part of another line is set in from it.
          push(row.parent ? `    ${row.label}` : row.label, resolved[row.code], sum(resolved[row.code]));
        } else {
          push(row.label, totals[row.code], sum(totals[row.code]), true);
        }
      }
      push("Closing cash", bal.closing, worked.length ? bal.closing[worked[worked.length - 1]] : s.openingCash, true);
      return { columns, rows, emphasise };
    };

    const workbook = createWorkbook();
    const actual = grid("actual");
    addSheet(workbook, {
      name: "Actual",
      title: "Cash flow statement — actual, direct method",
      context: [
        entity.name,
        fyLabel(fy),
        s.writtenTo ? `Ledger posted through ${dateLabel(s.writtenTo)}` : "No actual month",
      ],
      ...actual,
      freezeColumns: 1,
    });
    if (forecastMonths.length > 0) {
      addSheet(workbook, {
        name: "Cash forecast",
        title: "Cash forecast — direct method",
        context: [
          entity.name,
          fyLabel(fy),
          `${forecastMonths[0].label} to ${forecastMonths[forecastMonths.length - 1].label}, opening on the last actual month's closing cash`,
          "Budget, with the figures keyed on the statement",
        ],
        ...grid("forecast"),
        freezeColumns: 1,
      });
    }

    // Under each head, the parties paid: what opens under a line on the page.
    const partyRows: (string | number | null)[][] = [];
    for (const row of s.layout) {
      if (row.kind !== "line" || row.hasChildren) continue;
      const parties = s.parties[row.code] ?? [];
      for (const p of parties) {
        const cells = actualKeys.map((k) => p.values[k] ?? 0);
        if (cells.every((v) => Math.abs(v) < 0.5)) continue;
        partyRows.push([row.label, p.name, p.listed === null ? "" : p.listed ? "Yes" : "No", ...cells, cells.reduce((a, b) => a + b, 0)]);
      }
    }
    if (partyRows.length > 0) {
      addSheet(workbook, {
        name: "Payments by party",
        title: "Payments by head of expense and the parties paid",
        context: [
          entity.name,
          fyLabel(fy),
          "Each head of the statement and the parties its payments went to, in the actual months; “In vendor list” says whether the party is in the uploaded vendor list",
        ],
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
    // The customer receipts the bank ledger and the payments upload disagree on: the "Advances and other receipts" line.
    addSheet(workbook, {
      name: "Receipts to reconcile",
      title: "Customer receipts: the bank ledger against the payments upload",
      context: [
        entity.name,
        fyLabel(fy),
        "These explain the Receipts at the bank not in Collections line (an advance paid back to the customer later is on the payments side); correct the side that is wrong",
      ],
      columns: [
        { header: "Company", type: "text" },
        { header: "Date", type: "date" },
        { header: "Customer or account", type: "text", strong: true },
        { header: "At the bank", type: "money" },
        { header: "In the payments upload", type: "money" },
        { header: "Difference (bank less upload)", type: "money", strong: true },
      ],
      rows: s.receiptDifferences.map((r) => [r.company, r.date, r.customer, r.bank, r.upload, r.difference]),
      totals: true,
    });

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
