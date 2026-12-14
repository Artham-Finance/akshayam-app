import type ExcelJS from "exceljs";
import { GRID_HEADERS, RULE_STATUS_LABEL, SUMMARY_HEADERS, type RuleStatus } from "@/lib/ledger-review-rules";
import type { LedgerReview } from "@/lib/reports/ledger-review";
import { addSheet, createWorkbook } from "@/lib/reports/xlsx";

/**
 * The review, laid out like the checklist it came from.
 *
 * "Ledger Checklist" is the workbook's grid: head of expense, vendor, rule, and a column for each month of
 * the year, with the result of the rule in the month's cell (a tick, a cross with the number of exceptions,
 * "M" where it is a manual check). "Checklist Summary" is its one-line-per-head sheet with a result added.
 * "Exceptions" lists every entry or amount that failed, since a cell can only say that something did.
 *
 * The look is the checklist's own: plain cells with thin borders, the title merged across the top, months
 * as real dates formatted mmm-yy. The only additions are a light fill on a result so it can be read at a
 * glance.
 */

const BORDER = { style: "thin" as const, color: { argb: "FF000000" } };
const BOX = { left: BORDER, right: BORDER, top: BORDER, bottom: BORDER };
const FONT = { name: "Aptos Narrow", size: 11 };

const FILL: Record<RuleStatus, string | null> = {
  pass: "FFE3F4E8",
  exception: "FFFBD9D5",
  manual: "FFFFF1C2",
  pending: "FFEDEDED",
  na: null,
};

const GLYPH: Record<RuleStatus, string> = {
  pass: "✓",
  exception: "✗",
  manual: "M",
  pending: "…",
  na: "–",
};

const monthDate = (key: string) => {
  const [y, m] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1));
};

function style(cell: ExcelJS.Cell, opts: { align?: "left" | "center"; wrap?: boolean; fill?: string | null } = {}) {
  cell.font = FONT;
  cell.border = BOX;
  cell.alignment = { horizontal: opts.align ?? "left", vertical: "top", wrapText: opts.wrap ?? false };
  if (opts.fill) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: opts.fill } };
}

function titleRow(sheet: ExcelJS.Worksheet, text: string, width: number) {
  const row = sheet.addRow([text]);
  sheet.mergeCells(row.number, 1, row.number, width);
  const cell = row.getCell(1);
  cell.font = FONT;
  cell.alignment = { horizontal: "center" };
}

export function buildLedgerReviewWorkbook(review: LedgerReview): ExcelJS.Workbook {
  const workbook = createWorkbook();
  const context = [review.entityName, review.periodLabel, `ledger written to ${review.asOf}`];

  /* ---------------- the grid ---------------- */

  const grid = workbook.addWorksheet("Ledger Checklist");
  const gridWidth = 3 + review.months.length;
  titleRow(grid, context.join("  ·  "), gridWidth);

  const header = grid.addRow([...GRID_HEADERS, ...review.months.map((m) => monthDate(m.key))]);
  header.eachCell((cell, i) => {
    style(cell, { align: "center" });
    if (i > 3) cell.numFmt = "mmm-yy";
  });

  for (const block of review.blocks.filter((b) => b.inGrid)) {
    block.rules.forEach((rule, i) => {
      const row = grid.addRow([
        i === 0 ? block.head : null,
        block.vendor !== null && !rule.omitVendor ? block.vendor : null,
        rule.text,
        ...review.months.map(() => null),
      ]);
      row.eachCell({ includeEmpty: true }, (cell, col) => {
        if (col <= 3) style(cell, { wrap: col === 3 });
      });
      review.months.forEach((m, mi) => {
        const cell = row.getCell(4 + mi);
        const found = rule.months[m.key];
        if (m.inPeriod && !found && rule.note) {
          // a rule with nothing to test (the head is not in this company's books) says why on its first month
          cell.value = GLYPH.na;
          if (m.key === review.months.find((x) => x.inPeriod)?.key) cell.note = rule.note;
        }
        if (!m.inPeriod || !found) {
          style(cell, { align: "center" });
          return;
        }
        const count = found.status === "exception" ? Math.max(1, found.findings.length) : 0;
        cell.value = count > 1 ? `${GLYPH.exception} ${count}` : GLYPH[found.status];
        style(cell, { align: "center", fill: FILL[found.status] });
        const lines = [found.summary, ...found.findings.slice(0, 8).map((f) => `${f.date ?? ""} ${f.reference} ${f.party}: ${f.detail}`.trim())];
        if (found.findings.length > 8) lines.push(`… and ${found.findings.length - 8} more (see the Exceptions sheet)`);
        if (found.status !== "pass" && found.status !== "na") cell.note = lines.join("\n");
      });
    });
  }

  // the heads the checklist lists with no rule yet, as its own tail does
  for (const head of review.unruledHeads) {
    const row = grid.addRow([head]);
    row.eachCell({ includeEmpty: true }, (cell) => style(cell));
    for (let c = 2; c <= gridWidth; c++) style(row.getCell(c));
  }

  grid.addRow([]);
  const legend = [
    "✓  passed      ✗ n  exception (n entries or amounts failed; the cell note and the Exceptions sheet list them)",
    "M  manual check: needs a document or a figure from outside the ledger      …  not yet due (month open)      –  not applicable / nothing to test",
  ];
  for (const text of legend) {
    const row = grid.addRow([text]);
    row.getCell(1).font = { ...FONT, italic: true };
  }

  grid.getColumn(1).width = 36;
  grid.getColumn(2).width = 38.9;
  grid.getColumn(3).width = 52;
  for (let c = 4; c <= gridWidth; c++) grid.getColumn(c).width = 8.5;
  grid.views = [{ state: "frozen", xSplit: 3, ySplit: 2 }];

  /* ---------------- the one-line summary ---------------- */

  const summary = workbook.addWorksheet("Checklist Summary");
  titleRow(summary, context.join("  ·  "), 4);
  const sHeader = summary.addRow([...SUMMARY_HEADERS, "Result ", "Where it failed / notes "]);
  sHeader.eachCell((cell) => style(cell, { align: "center" }));
  const monthLabel = new Map(review.months.map((m) => [m.key, m.label]));
  for (const item of review.summary) {
    const failed = Object.entries(item.months)
      .filter(([, v]) => v.status === "exception")
      .map(([key, v]) => `${monthLabel.get(key) ?? key}${v.count > 1 ? ` (${v.count})` : ""}`);
    const detail = [failed.length ? `Exceptions: ${failed.join(", ")}` : null, ...item.notes].filter(Boolean).join(" | ");
    const label =
      item.status === "exception" ? `${RULE_STATUS_LABEL.exception} (${item.exceptionCount})` : RULE_STATUS_LABEL[item.status];
    const row = summary.addRow([item.head, item.checklist, label, detail]);
    row.eachCell({ includeEmpty: true }, (cell, col) => style(cell, { wrap: col >= 2, fill: col === 3 ? FILL[item.status] : null }));
  }
  summary.getColumn(1).width = 36;
  summary.getColumn(2).width = 60.6;
  summary.getColumn(3).width = 18;
  summary.getColumn(4).width = 70;
  summary.views = [{ state: "frozen", ySplit: 2 }];

  /* ---------------- the entries that failed ---------------- */

  const rows: (string | number | null)[][] = [];
  for (const block of review.blocks) {
    for (const rule of block.rules) {
      for (const m of review.months) {
        const found = rule.months[m.key];
        if (!found || found.status !== "exception") continue;
        for (const f of found.findings) {
          rows.push([
            block.head.trim(),
            block.vendor?.trim() ?? "",
            rule.text.trim(),
            m.label,
            f.date,
            f.reference || "—",
            f.party || "—",
            f.amount,
            f.detail,
          ]);
        }
      }
    }
  }
  addSheet(workbook, {
    name: "Exceptions",
    title: "Ledger review — exceptions",
    context: [...context, `${rows.length} finding(s)`],
    columns: [
      { header: "Head", type: "text" },
      { header: "Vendor", type: "text" },
      { header: "Rule", type: "text" },
      { header: "Month", type: "text" },
      { header: "Date", type: "date" },
      { header: "Reference", type: "text" },
      { header: "Party", type: "text" },
      { header: "Amount", type: "money", strong: true },
      { header: "What failed", type: "text" },
    ],
    rows,
    totals: true,
  });

  /* ---------------- the bank payment dates ---------------- */

  // The checklist's "Bank payment made on ___": each bill of a head and the date(s) it was paid from the bank,
  // a row to a payment (a bill paid in parts has a row for each; one not paid has a row that says so).
  const paid: (string | number | null)[][] = [];
  for (const block of review.blocks) {
    for (const rule of block.rules) {
      if (rule.kind !== "payment") continue;
      for (const m of review.months) {
        for (const bill of rule.months[m.key]?.payments ?? []) {
          const base = [block.head.trim(), block.vendor?.trim() ?? "", m.label, bill.billDate, bill.reference || "—", bill.party || "—"];
          if (bill.paid.length === 0) paid.push([...base, bill.amount, null, null]);
          else bill.paid.forEach((p, i) => paid.push([...base, i === 0 ? bill.amount : null, p.amount, p.date]));
        }
      }
    }
  }
  addSheet(workbook, {
    name: "Bank payments",
    title: "Ledger review — bank payment dates",
    context: [...context, `${paid.length} payment(s)`],
    columns: [
      { header: "Head", type: "text" },
      { header: "Vendor", type: "text" },
      { header: "Month", type: "text" },
      { header: "Bill date", type: "date" },
      { header: "Bill", type: "text" },
      { header: "Party", type: "text" },
      { header: "Bill amount", type: "money" },
      { header: "Paid", type: "money" },
      { header: "Paid from the bank on", type: "date", strong: true },
    ],
    rows: paid,
    totals: true,
  });

  return workbook;
}
