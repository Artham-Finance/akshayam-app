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
      return NextResponse.json({ error: "The cash statement is for a company or the group." }, { status: 400 });
    }
    const fy = Number(new URL(request.url).searchParams.get("fy"));
    if (!Number.isInteger(fy) || fy < 2000) {
      return NextResponse.json({ error: "A financial year is required." }, { status: 400 });
    }

    const s = await buildCashStatement({ entity, fyStartYear: fy });
    const keys = s.months.map((m) => m.key);
    const actualKeys = s.months.filter((m) => !m.forecast).map((m) => m.key);
    const forecastKeys = s.months.filter((m) => m.forecast).map((m) => m.key);
    const { resolved, totals } = computeTotals(s.layout, s.values, keys);
    const bal = cashBalances(s.openingCash, totals.net_change, keys);
    const sum = (series: Record<string, number>, over: string[]) => over.reduce((n, k) => n + (series[k] ?? 0), 0);

    const columns: SheetColumn[] = [
      { header: "Particulars", type: "text", strong: true },
      ...s.months.map((m) => ({ header: `${m.label}\n${m.forecast ? "Forecast" : "Actual"}`, type: "money" as const })),
      { header: "Actual\nto date", type: "money" },
      { header: "Forecast\nbalance of year", type: "money" },
      { header: "Full year", type: "money", strong: true },
    ];

    const rows: (string | number | null)[][] = [];
    const emphasise: number[] = [];
    const blank = () => new Array(columns.length - 1).fill(null);
    const push = (label: string, series: Record<string, number> | null, parts: [number | null, number | null, number | null], bold = false) => {
      if (bold) emphasise.push(rows.length);
      rows.push([label, ...(series ? s.months.map((m) => series[m.key]) : blank().slice(0, s.months.length)), ...parts]);
    };

    push("Opening cash", bal.opening, [bal.opening[keys[0]], forecastKeys.length ? bal.opening[forecastKeys[0]] : null, bal.opening[keys[0]]], true);
    for (const row of s.layout) {
      if (row.kind === "heading" || row.kind === "subheading") {
        emphasise.push(rows.length);
        rows.push([row.label, ...blank()]);
      } else if (row.kind === "line") {
        const series = resolved[row.code];
        // A part of another line is set in from it.
        push(row.parent ? `    ${row.label}` : row.label, series, [sum(series, actualKeys), sum(series, forecastKeys), sum(series, keys)]);
      } else {
        const series = totals[row.code];
        push(row.label, series, [sum(series, actualKeys), sum(series, forecastKeys), sum(series, keys)], true);
      }
    }
    push(
      "Closing cash",
      bal.closing,
      [
        actualKeys.length ? bal.closing[actualKeys[actualKeys.length - 1]] : s.openingCash,
        forecastKeys.length ? bal.closing[forecastKeys[forecastKeys.length - 1]] : null,
        bal.closing[keys[keys.length - 1]],
      ],
      true,
    );

    const workbook = createWorkbook();
    addSheet(workbook, {
      name: "Cash statement",
      title: "Cash statement — direct method",
      context: [
        entity.name,
        fyLabel(fy),
        s.writtenTo ? `Actual: ledger posted through ${dateLabel(s.writtenTo)}` : "No actual month",
        "Forecast: budget, with the figures keyed on the statement",
      ],
      columns,
      rows,
      emphasise,
      freezeColumns: 1,
    });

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
        "content-disposition": `attachment; filename="${exportFilename(entity.name, `Cash statement ${fyLabel(fy)}`)}"`,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not build the spreadsheet.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
