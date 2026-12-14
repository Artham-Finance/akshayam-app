import ExcelJS from "exceljs";

/**
 * Writing a report into a workbook.
 *
 * Every export in the app goes through here so a downloaded sheet looks the
 * same whichever page produced it, and - more to the point - so the *rules*
 * are the same: figures land as real numbers and dates as real dates, a header
 * block records what the sheet is and where it came from, and the header row
 * freezes. A file that has to be cleaned up before it can be sorted is not
 * really an export.
 */

export type CellType = "text" | "money" | "percent" | "date" | "days" | "int";

export interface SheetColumn {
  header: string;
  type: CellType;
  /** the column the reader came for */
  strong?: boolean;
}

/**
 * A cell that is a formula: Excel works it out, and `result` is the figure it comes to, kept as the cached
 * value so a viewer that does not recalculate (a preview pane, a phone) still shows it.
 */
export interface FormulaCell {
  formula: string;
  result: number | string | null;
}
export type SheetCell = string | number | null | FormulaCell;

/** A formula cell. `formula` is written without the leading "=". */
export const fx = (formula: string, result: number | string | null): FormulaCell => ({ formula, result });

const isFormula = (v: SheetCell): v is FormulaCell => typeof v === "object" && v !== null && "formula" in v;
/** The figure a cell holds, or comes to. */
export const cellValue = (v: SheetCell | undefined): number | string | null =>
  v === undefined ? null : isFormula(v) ? v.result : v;

/** Column letter of a zero-based column index: 0 = A, 26 = AA. */
export function colLetter(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** The sheet row of the header, given the sheet's context lines: title, context line (if any), blank, header. */
export const headerRowOf = (context: string[]) => (context.length > 0 ? 4 : 3);
/** The sheet row a spec's row index lands on. */
export const sheetRowOf = (context: string[], index: number) => headerRowOf(context) + 1 + index;
/** A cell address from a zero-based row index of the spec and a zero-based column index. */
export const refOf = (context: string[], row: number, col: number) => `${colLetter(col)}${sheetRowOf(context, row)}`;
/** The same, on another sheet of the workbook. */
export const sheetRef = (sheet: string, ref: string) => `'${sheetName(sheet).replace(/'/g, "''")}'!${ref}`;

export interface SheetSpec {
  /** tab name; Excel caps it at 31 characters and forbids some punctuation */
  name: string;
  title: string;
  /** the context line under the title: company, period, filters */
  context: string[];
  columns: SheetColumn[];
  rows: SheetCell[][];
  /** row indexes to set in bold - subtotals, and the total row */
  emphasise?: number[];
  /** draw a rule above these rows, where a section ends */
  rule?: number[];
  /** add a totals row summing every money column */
  totals?: boolean;
  /** freeze this many leading columns as well as the header */
  freezeColumns?: number;
}

const NAVY = "FF16263C";
const RULE = "FFD9DEE5";
const MONEY = "##,##,##0.00;(##,##,##0.00)";

/** Excel forbids these in a tab name, and caps the length at 31. */
export const sheetName = (name: string) => name.replace(/[*?:\\/[\]]/g, "").slice(0, 31);

export function createWorkbook(): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Group Management Reporting";
  workbook.created = new Date();
  return workbook;
}

export function addSheet(workbook: ExcelJS.Workbook, spec: SheetSpec): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet(sheetName(spec.name));
  const width = Math.max(spec.columns.length, 1);

  const title = sheet.addRow([spec.title]);
  title.font = { bold: true, size: 14, color: { argb: NAVY } };
  sheet.mergeCells(title.number, 1, title.number, width);

  if (spec.context.length > 0) {
    const sub = sheet.addRow([spec.context.join("  ·  ")]);
    sub.font = { size: 10, color: { argb: "FF6B7684" } };
    sheet.mergeCells(sub.number, 1, sub.number, width);
  }
  sheet.addRow([]);

  const header = sheet.addRow(spec.columns.map((c) => c.header));
  header.font = { bold: true, size: 10, color: { argb: "FFFFFFFF" } };
  header.alignment = { vertical: "middle", wrapText: true };
  header.eachCell((cell, i) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: NAVY } };
    cell.alignment = {
      vertical: "middle",
      wrapText: true,
      horizontal: spec.columns[i - 1]?.type === "text" ? "left" : "right",
    };
  });
  header.height = 26;

  const emphasise = new Set(spec.emphasise ?? []);
  const rules = new Set(spec.rule ?? []);

  spec.rows.forEach((row, index) => {
    const added = sheet.addRow(
      row.map((value, i) => {
        // A date arrives as YYYY-MM-DD and must be built at UTC midnight:
        // ExcelJS converts using the UTC parts, so a local-midnight date lands
        // hours early and Excel shows the day before.
        if (spec.columns[i]?.type === "date" && typeof value === "string") {
          const [y, m, d] = value.split("-").map(Number);
          return y ? new Date(Date.UTC(y, m - 1, d)) : null;
        }
        return value;
      }),
    );

    const bold = emphasise.has(index);
    added.eachCell({ includeEmpty: true }, (cell, i) => {
      const column = spec.columns[i - 1];
      if (!column) return;
      cell.border = {
        bottom: { style: "hair", color: { argb: RULE } },
        ...(rules.has(index) ? { top: { style: "thin", color: { argb: NAVY } } } : {}),
      };
      if (bold) cell.font = { bold: true };
      switch (column.type) {
        case "money":
          cell.numFmt = MONEY;
          break;
        case "percent":
          cell.numFmt = '0.00"%"';
          break;
        case "date":
          cell.numFmt = "dd-mmm-yyyy";
          break;
        case "days":
          cell.numFmt = '0" d"';
          break;
        case "int":
          cell.numFmt = "0";
          break;
      }
    });
  });

  if (spec.totals && spec.rows.length > 0) {
    // The total is a live SUM over the column's rows, not a number typed in: change a figure above and the
    // total follows. The computed value rides along as the cached result so a viewer that does not
    // recalculate (a preview pane, a phone) still shows the right figure.
    const first = header.number + 1;
    const last = header.number + spec.rows.length;
    const cells: (string | number | { formula: string; result: number } | null)[] = new Array(width).fill(null);
    cells[0] = "Total";
    spec.columns.forEach((column, i) => {
      if (column.type !== "money") return;
      const letter = sheet.getColumn(i + 1).letter;
      cells[i] = {
        formula: `SUM(${letter}${first}:${letter}${last})`,
        result: spec.rows.reduce((sum, r) => sum + (Number(cellValue(r[i])) || 0), 0),
      };
    });
    const totals = sheet.addRow(cells);
    totals.font = { bold: true };
    totals.eachCell({ includeEmpty: true }, (cell, i) => {
      cell.border = { top: { style: "thin", color: { argb: NAVY } } };
      if (spec.columns[i - 1]?.type === "money") cell.numFmt = MONEY;
    });
  }

  spec.columns.forEach((column, i) => {
    const longest = spec.rows.reduce(
      (max, r) => Math.max(max, String(cellValue(r[i]) ?? "").length),
      Math.min(column.header.length, 18),
    );
    sheet.getColumn(i + 1).width = Math.min(Math.max(longest + 3, 11), 52);
  });

  sheet.views = [
    { state: "frozen", ySplit: header.number, xSplit: spec.freezeColumns ?? 0 },
  ];
  return sheet;
}

/**
 * Turn the totals of a table that arrives as plain figures back into sums, where the figures bear it out.
 *
 * A page hands over its table as typed numbers, its subtotals and totals included. A subtotal row that equals
 * the rows above it (back to the previous subtotal), a total that equals the subtotals above it, a total at
 * the top that equals the rows below it, and a "Total" column that equals the money columns before it, are
 * written as SUM formulas over those cells. Each is checked against the figures first, so a formula is only
 * written where it gives the same number the page showed; anything that does not add up stays as it came.
 */
export function inferSums(
  columns: { type: CellType; header?: string }[],
  rows: (string | number | null)[][],
  context: string[],
  bold: number[] = [],
): SheetCell[][] {
  const out: SheetCell[][] = rows.map((r) => [...r]);
  const boldSet = new Set(bold);
  const moneyCols = columns.map((c, i) => (c.type === "money" ? i : -1)).filter((i) => i >= 0);
  const num = (v: string | number | null | undefined) => (typeof v === "number" ? v : 0);
  const close = (a: number, b: number) => Math.abs(a - b) <= 0.01 + Math.abs(b) * 1e-9;
  const at = (row: number, col: number) => `${colLetter(col)}${sheetRowOf(context, row)}`;

  for (const col of moneyCols) {
    bold.slice().sort((a, b) => a - b).forEach((r) => {
      const value = rows[r]?.[col];
      if (typeof value !== "number" || r >= rows.length) return;
      // 1. the rows above, back to the previous bold row
      let from = r - 1;
      while (from >= 0 && !boldSet.has(from)) from--;
      from++;
      if (from < r) {
        const above = rows.slice(from, r).reduce((s, x) => s + num(x[col]), 0);
        if (rows.slice(from, r).some((x) => typeof x[col] === "number") && close(above, value)) {
          out[r][col] = fx(`SUM(${at(from, col)}:${at(r - 1, col)})`, value);
          return;
        }
      }
      // 2. the bold rows above it (subtotals into a total)
      const subtotals = bold.filter((b) => b < r && typeof rows[b]?.[col] === "number");
      if (subtotals.length > 1 && close(subtotals.reduce((s, b) => s + num(rows[b][col]), 0), value)) {
        out[r][col] = fx(`SUM(${subtotals.map((b) => at(b, col)).join(",")})`, value);
        return;
      }
      // 3. a total at the top, over the rows below it that are not bold
      if (r === 0 && rows.length > 1) {
        const below = rows.map((x, i) => (i > 0 && !boldSet.has(i) ? num(x[col]) : 0)).reduce((s, v) => s + v, 0);
        if (close(below, value)) {
          const parts = rows.map((_, i) => i).filter((i) => i > 0 && !boldSet.has(i) && typeof rows[i][col] === "number");
          out[r][col] = fx(`SUM(${parts.map((i) => at(i, col)).join(",")})`, value);
        }
      }
    });
  }

  // A "Total" money column that is the sum of the money columns before it, on each row where it is so.
  columns.forEach((column, col) => {
    if (column.type !== "money" || !/^total\b/i.test(column.header ?? "")) return;
    const before = moneyCols.filter((c) => c < col);
    if (before.length < 2) return;
    // the money columns must run side by side, so the formula can be a plain range
    const contiguous = before.every((c, i) => i === 0 || c === before[i - 1] + 1) && before[before.length - 1] === col - 1;
    if (!contiguous) return;
    rows.forEach((row, r) => {
      const value = row[col];
      if (typeof value !== "number") return;
      if (!close(before.reduce((sum, c) => sum + num(row[c]), 0), value)) return;
      // a row already worked out as a sum down its column is left as it is
      if (typeof out[r][col] === "object" && out[r][col] !== null) return;
      out[r][col] = fx(`SUM(${at(r, before[0])}:${at(r, col - 1)})`, value);
    });
  });

  return out;
}

/** A filename Windows will accept, stamped with the day it was produced. */
export function exportFilename(entityName: string, title: string): string {
  const stamp = new Date().toISOString().slice(0, 10);
  return `${entityName} - ${title} - ${stamp}.xlsx`.replace(/[\\/:*?"<>|]/g, "-");
}
