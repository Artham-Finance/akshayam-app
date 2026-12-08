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
    const grid = (mode: "actual" | "forecast", expanded: boolean) => {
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
          // Collapsed: the lines that are parts of another line (a vertical, a head under all other expenses) are left out.
          if (row.parent && !expanded) continue;
          // A part of another line is set in from it.
          push(row.parent ? `    ${row.label}` : row.label, resolved[row.code], sum(resolved[row.code]));
          // Expanded: under a head of the actual months, the parties paid.
          if (expanded && !forecast && !row.hasChildren) {
            for (const p of s.parties[row.code] ?? []) {
              const series: Record<string, number> = {};
              for (const k of actualKeys) series[k] = p.values[k] ?? 0;
              if (Object.values(series).every((v) => Math.abs(v) < 0.5)) continue;
              push(`${row.parent ? "        " : "    "}${p.name}`, series, sum(series));
            }
          }
        } else {
          push(row.label, totals[row.code], sum(totals[row.code]), true);
        }
      }
      push("Closing cash", bal.closing, worked.length ? bal.closing[worked[worked.length - 1]] : s.openingCash, true);
      return { columns, rows, emphasise };
    };

    const workbook = createWorkbook();
    // Each table twice: collapsed (the lines as they first show on the page) and expanded (every part of a line,
    // and for the actual months the parties paid under each head).
    for (const expanded of [false, true]) {
      const view = expanded ? "expanded" : "collapsed";
      addSheet(workbook, {
        name: `Actual (${view})`,
        title: `Cash flow statement — actual, direct method (${view})`,
        context: [
          entity.name,
          fyLabel(fy),
          s.writtenTo ? `Ledger posted through ${dateLabel(s.writtenTo)}` : "No actual month",
          expanded ? "Every part of a line, and the parties paid under each head" : "Summary lines only; the expanded sheet has the parts and the parties",
        ],
        ...grid("actual", expanded),
        freezeColumns: 1,
      });
    }
    if (forecastMonths.length > 0) {
      for (const expanded of [false, true]) {
        const view = expanded ? "expanded" : "collapsed";
        addSheet(workbook, {
          name: `Forecast (${view})`,
          title: `Cash forecast — direct method (${view})`,
          context: [
            entity.name,
            fyLabel(fy),
            `${forecastMonths[0].label} to ${forecastMonths[forecastMonths.length - 1].label}, opening on the last actual month's closing cash`,
            "Budget, with the figures keyed on the statement",
          ],
          ...grid("forecast", expanded),
          freezeColumns: 1,
        });
      }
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

    /*
     * What the "Receipts at the bank not in Collections" line is made of, month by month: customer refunds not
     * netted against a vertical, payments of the upload Collections does not count in full, and the rest (bank
     * entries and the payments upload that do not match: the Receipts to reconcile sheet).
     */
    if (actualKeys.length > 0) {
      const monthSum = (items: { month: string; amount: number }[], k: string) =>
        items.filter((i) => i.month === k).reduce((n, i) => n + i.amount, 0);
      const refundsLeft = s.customerRefunds.filter((r) => !r.vertical).map((r) => ({ month: r.month, amount: r.amount }));
      const refundsNetted = s.customerRefunds.filter((r) => r.vertical).map((r) => ({ month: r.month, amount: r.amount }));
      const left = s.uncountedReceipts.map((u) => ({ month: u.month, amount: u.left }));
      const line = (k: string) => s.values["customers:other"]?.[k] ?? 0;
      const summary: { label: string; of: (k: string) => number; bold?: boolean }[] = [
        { label: "Receipts at the bank not in Collections (the line on the statement)", of: line, bold: true },
        { label: "  Customer refunds not netted against a vertical", of: (k) => monthSum(refundsLeft, k) },
        { label: "  Payments Collections does not count in full (see Receipts breakdown)", of: (k) => monthSum(left, k) },
        {
          label: "  Bank entries and the payments upload that do not match, and the rest (see Receipts to reconcile)",
          of: (k) => line(k) - monthSum(refundsLeft, k) - monthSum(left, k),
        },
        { label: "Memo: customer refunds netted against the vertical's collection", of: (k) => monthSum(refundsNetted, k) },
      ];
      addSheet(workbook, {
        name: "Receipts summary",
        title: "What the Receipts at the bank not in Collections line is made of",
        context: [entity.name, fyLabel(fy), "The three parts add up to the line. Refunds netted against a vertical are not on the line: they are taken off that vertical's collection"],
        columns: [
          { header: "Particulars", type: "text", strong: true },
          ...actualKeys.map((k) => ({ header: s.months.find((m) => m.key === k)!.label, type: "money" as const })),
          { header: "Actual\nto date", type: "money", strong: true },
        ],
        rows: summary.map((r) => [r.label, ...actualKeys.map((k) => r.of(k)), actualKeys.reduce((n, k) => n + r.of(k), 0)]),
        emphasise: [0],
        freezeColumns: 1,
      });

      const breakdown: (string | number | null)[][] = [
        ...s.uncountedReceipts.map((u) => [
          "Payment not counted in full",
          u.company,
          u.date,
          u.customer,
          u.number || null,
          u.upload,
          u.fee,
          u.reimbursement,
          u.left,
          null,
        ]),
        ...s.customerRefunds.map((r) => [
          "Refund to a customer",
          r.company,
          r.date,
          r.customer,
          null,
          null,
          null,
          null,
          r.amount,
          r.vertical ?? "(none found: stays on the line)",
        ]),
      ].sort((a, b) => String(a[2]).localeCompare(String(b[2])));
      addSheet(workbook, {
        name: "Receipts breakdown",
        title: "Payments Collections does not count in full, and refunds to customers",
        context: [
          entity.name,
          fyLabel(fy),
          "A payment: what the upload has less the part counted as fee and as reimbursement recovery is left out of Collections. A refund: money paid back to the customer, taken off the collection of the vertical shown",
        ],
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
