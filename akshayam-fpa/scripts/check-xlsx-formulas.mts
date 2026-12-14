/**
 * Recalculates every formula of a workbook and compares it with the figure the workbook carries for it.
 *
 * An export writes each formula with the value it should come to (the cached result, which is what a
 * previewer shows). This reads the workbook back, works every formula out from the other cells itself, and
 * reports the ones that disagree - a total pointing at the wrong rows, a quarter summing the wrong months -
 * and the cells that are still typed-in figures where a formula was meant.
 *
 * It understands what the exports write: + - * /, brackets, SUM over cells and ranges (also on another
 * sheet), IF with a comparison, and text "".
 */
import ExcelJS from "exceljs";

type Val = number | string | null;

function addr(ref: string): { col: number; row: number } {
  const m = /^([A-Z]+)(\d+)$/.exec(ref.replace(/\$/g, ""));
  if (!m) throw new Error(`bad reference ${ref}`);
  let col = 0;
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col, row: Number(m[2]) };
}

export interface FormulaReport {
  sheets: number;
  formulas: number;
  mismatches: { sheet: string; cell: string; formula: string; cached: Val; computed: Val }[];
}

export async function checkWorkbook(buffer: ArrayBuffer | Buffer | Uint8Array): Promise<FormulaReport> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as ArrayBuffer);
  const report: FormulaReport = { sheets: wb.worksheets.length, formulas: 0, mismatches: [] };
  const memo = new Map<string, Val>();

  const cellOf = (sheet: ExcelJS.Worksheet, ref: string): Val => {
    const { col, row } = addr(ref);
    const key = `${sheet.name}!${col},${row}`;
    if (memo.has(key)) return memo.get(key)!;
    const cell = sheet.getCell(row, col);
    const v = cell.value as unknown;
    let out: Val;
    if (v && typeof v === "object" && "formula" in (v as object)) {
      memo.set(key, null); // guards a cycle
      out = evaluate(sheet, (v as { formula: string }).formula);
    } else if (v === null || v === undefined) out = null;
    else if (typeof v === "number" || typeof v === "string") out = v;
    else if (v instanceof Date) out = v.getTime();
    else out = null;
    memo.set(key, out);
    return out;
  };

  const rangeOf = (sheet: ExcelJS.Worksheet, a: string, b: string): Val[] => {
    const x = addr(a);
    const y = addr(b);
    const out: Val[] = [];
    for (let r = Math.min(x.row, y.row); r <= Math.max(x.row, y.row); r++)
      for (let c = Math.min(x.col, y.col); c <= Math.max(x.col, y.col); c++) {
        let letters = "";
        for (let n = c; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
        out.push(cellOf(sheet, `${letters}${r}`));
      }
    return out;
  };

  const evaluate = (sheet: ExcelJS.Worksheet, formula: string): Val => {
    let i = 0;
    const src = formula;
    const peek = () => src[i];
    const skip = () => { while (src[i] === " ") i++; };
    const num = (v: Val): number => (typeof v === "number" ? v : 0);

    // an operand that may be a reference, a range, a sheet-qualified one, a number, a string or a call
    function primary(): Val | Val[] {
      skip();
      const c = peek();
      if (c === "(") {
        i++;
        const v = comparison();
        skip();
        i++; // )
        return v;
      }
      if (c === "{") {
        const close = src.indexOf("}", i);
        const items = src.slice(i + 1, close).split(",").map((x) => Number(x.trim()));
        i = close + 1;
        return items;
      }
      if (c === '"') {
        let j = i + 1;
        let s = "";
        while (j < src.length && !(src[j] === '"' && src[j + 1] !== '"')) {
          if (src[j] === '"' && src[j + 1] === '"') { s += '"'; j += 2; } else { s += src[j]; j++; }
        }
        i = j + 1;
        return s;
      }
      if (c === "-") { i++; return -num(unwrap(primary())); }
      if (c === "+") { i++; return num(unwrap(primary())); }
      let m = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i));
      if (m) { i += m[0].length; return Number(m[0]); }
      // function call
      m = /^([A-Z]+)\(/.exec(src.slice(i));
      if (m) {
        const name = m[1];
        i += m[0].length;
        const args: (Val | Val[])[] = [];
        skip();
        if (peek() === ")") i++;
        else {
          for (;;) {
            args.push(comparison());
            skip();
            if (peek() === ",") { i++; continue; }
            i++; // )
            break;
          }
        }
        const flat = (xs: (Val | Val[])[]) => xs.flatMap((x) => (Array.isArray(x) ? x : [x]));
        if (name === "SUM") return flat(args).reduce<number>((s, v) => s + num(v), 0);
        if (name === "IF") return unwrap(args[0]) ? unwrap(args[1]) : args[2] === undefined ? 0 : unwrap(args[2]);
        if (name === "ABS") return Math.abs(num(unwrap(args[0])));
        if (name === "N") return num(unwrap(args[0]));
        if (name === "AVERAGE") {
          const xs = flat(args).filter((v) => typeof v === "number") as number[];
          return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
        }
        if (name === "ROUND") { const d = Math.pow(10, num(unwrap(args[1]))); return Math.round(num(unwrap(args[0])) * d) / d; }
        if (name === "AND") return flat(args).every((v) => (typeof v === "number" ? v !== 0 : !!v)) ? 1 : 0;
        if (name === "OR") return flat(args).some((v) => (typeof v === "number" ? v !== 0 : !!v)) ? 1 : 0;
        if (name === "SUMPRODUCT") {
          const arrs = args.map((a) => (Array.isArray(a) ? a : [a]));
          const n = Math.max(...arrs.map((a) => a.length));
          let t = 0;
          for (let k = 0; k < n; k++) t += arrs.reduce((p, a) => p * num(a[k] ?? 0), 1);
          return t;
        }
        if (name === "SUMIF") {
          const range = (Array.isArray(args[0]) ? args[0] : [args[0]]) as Val[];
          const crit = String(unwrap(args[1]) ?? "");
          const m = /^(>=|<=|<>|>|<|=)?(.*)$/.exec(crit)!;
          const rhs = Number(m[2]);
          const test = (v: Val) => {
            if (typeof v !== "number") return false;
            switch (m[1]) { case ">": return v > rhs; case "<": return v < rhs; case ">=": return v >= rhs; case "<=": return v <= rhs; case "<>": return v !== rhs; default: return v === rhs; }
          };
          const sumRange = (args[2] ? (Array.isArray(args[2]) ? args[2] : [args[2]]) : range) as Val[];
          return range.reduce<number>((t, v, k) => (test(v) ? t + num(sumRange[k] ?? 0) : t), 0);
        }
        if (name === "MAX") return Math.max(...flat(args).map(num));
        if (name === "MIN") return Math.min(...flat(args).map(num));
        throw new Error(`unsupported function ${name}`);
      }
      // reference, range, or sheet-qualified
      m = /^(?:'((?:[^']|'')+)'!|([A-Za-z_][A-Za-z0-9_ ]*)!)?(\$?[A-Z]+\$?\d+)(?::(\$?[A-Z]+\$?\d+))?/.exec(src.slice(i));
      if (m) {
        i += m[0].length;
        const sheetName = m[1] ? m[1].replace(/''/g, "'") : m[2];
        const target = sheetName ? wb.getWorksheet(sheetName) : sheet;
        if (!target) throw new Error(`no sheet ${sheetName}`);
        return m[4] ? rangeOf(target, m[3], m[4]) : cellOf(target, m[3]);
      }
      throw new Error(`cannot read "${src.slice(i, i + 20)}" in ${formula}`);
    }
    function unwrap(v: Val | Val[] | undefined): Val {
      if (Array.isArray(v)) return v.reduce<number>((s, x) => s + num(x), 0);
      return v ?? null;
    }
    function product(): Val | Val[] {
      let v = primary();
      for (;;) {
        skip();
        const op = peek();
        if (op !== "*" && op !== "/") return v;
        i++;
        const r = num(unwrap(primary()));
        const l = num(unwrap(v));
        v = op === "*" ? l * r : r === 0 ? 0 : l / r;
      }
    }
    function sum(): Val | Val[] {
      let v = product();
      for (;;) {
        skip();
        const op = peek();
        if (op !== "+" && op !== "-") return v;
        i++;
        const r = num(unwrap(product()));
        const l = num(unwrap(v));
        v = op === "+" ? l + r : l - r;
      }
    }
    function comparison(): Val | Val[] {
      const l = sum();
      skip();
      const m = /^(<=|>=|<>|=|<|>)/.exec(src.slice(i));
      if (!m) return l;
      i += m[0].length;
      const r = sum();
      const a = unwrap(l);
      const b = unwrap(r);
      const x = typeof a === "number" || a === null ? num(a) : a;
      const y = typeof b === "number" || b === null ? num(b) : b;
      switch (m[0]) {
        case "=": return x === y ? 1 : 0;
        case "<>": return x !== y ? 1 : 0;
        case "<": return x < y ? 1 : 0;
        case ">": return x > y ? 1 : 0;
        case "<=": return x <= y ? 1 : 0;
        default: return x >= y ? 1 : 0;
      }
    }
    return unwrap(comparison());
  };

  for (const sheet of wb.worksheets) {
    sheet.eachRow((row) =>
      row.eachCell((cell) => {
        const v = cell.value as unknown;
        if (!v || typeof v !== "object" || !("formula" in (v as object))) return;
        report.formulas++;
        const f = v as { formula: string; result?: Val };
        const computed = cellOf(sheet, cell.address);
        // ExcelJS reads a cached zero (or an empty string) back as no result at all, though the file holds it.
        const cached = f.result ?? (typeof computed === "number" && computed === 0 ? 0 : null);
        const same =
          typeof computed === "number" && typeof cached === "number"
            ? Math.abs(computed - cached) <= 0.01 + Math.abs(cached) * 1e-9
            : (computed ?? "") === (cached ?? "");
        if (!same) report.mismatches.push({ sheet: sheet.name, cell: cell.address, formula: f.formula, cached, computed });
      }),
    );
  }
  return report;
}

/** How many figures of a sheet are plain numbers (not formulas), by sheet - to see what is still typed in. */
export async function countTyped(buffer: ArrayBuffer | Buffer | Uint8Array): Promise<Record<string, { typed: number; formulas: number }>> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as ArrayBuffer);
  const out: Record<string, { typed: number; formulas: number }> = {};
  for (const sheet of wb.worksheets) {
    const e = { typed: 0, formulas: 0 };
    sheet.eachRow((row, r) =>
      row.eachCell((cell) => {
        const v = cell.value as unknown;
        if (r <= 4) return; // title block
        if (v && typeof v === "object" && "formula" in (v as object)) e.formulas++;
        else if (typeof v === "number") e.typed++;
      }),
    );
    out[sheet.name] = e;
  }
  return out;
}
