"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

/**
 * A Download Excel button on every table that has no download of its own.
 *
 * Most figures in the app have an export built for them (a statement, a drill-down, the cash
 * statement). A table that has none gets one here, from what is on screen: the headings and rows are
 * read off the page, typed (a figure as a number, a date as a date, a percentage as a number) and sent
 * to /api/export/table, which writes the same kind of workbook as every other export. A table that is
 * already covered says so with `data-export-covered`, or sits in a card that carries its own link.
 *
 * Like FrozenHeaders, it works on the page's tables as they arrive and as rows are opened, so no table
 * needs to remember to ask. The button is a small bar placed above the table, outside React's own
 * output, and is put back, not duplicated, when the page changes under it.
 */

const BAR = "data-table-export";
/*
  Settings and Upload are for keeping the books, not for analysing them. The reconciliation page's one
  Download Excel already carries every table on it.
*/
const SKIP_PATHS = ["/settings", "/upload", "/login", "/no-access", "/no-companies", "/reimbursements"];

type Cell = string | number | null;
type ColType = "text" | "money" | "percent" | "date" | "int";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function clean(text: string): string {
  return text
    .replace(/[▸▾▴►›»⌄↗→▶]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A heading's words, each part of it (a name and its note) kept apart by a space. */
function spaced(cell: Element): string {
  const words: string[] = [];
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) words.push(n.textContent ?? "");
  return clean(words.join(" "));
}

/** "40,07,926 ▼ 3.6%": a figure with its change from the year before, in one cell. */
const WITH_CHANGE = /^(.*?)\s*([▲▼])\s*(\d+(?:\.\d+)?)%$/;

function cellText(cell: Element): string {
  const field = cell.querySelector("input, select, textarea") as HTMLInputElement | null;
  if (field && field.type !== "checkbox" && field.type !== "hidden") return clean(field.value ?? "");
  return clean((cell as HTMLElement).innerText ?? cell.textContent ?? "");
}

/** The cells of a row, one per column: a cell that spans columns is followed by empty ones. */
function rowCells(row: HTMLTableRowElement, heading = false): string[] {
  const out: string[] = [];
  for (const cell of Array.from(row.cells)) {
    // a heading is read as written: the screen may set it in capitals, the sheet should not
    out.push(heading ? spaced(cell) : cellText(cell));
    for (let i = 1; i < Math.max(cell.colSpan, 1); i++) out.push("");
  }
  return out;
}

const EMPTY = /^(-|–|—|n\/a|nil)?$/i;
const DASH = /^(-|–|—)?$/;

/** "₹ 1,23,456", "(1,234)", "-12.5%", "1.24 Cr" -> the number and whether it was a percentage. */
function parseNumber(raw: string): { value: number; percent: boolean; plain: boolean } | null {
  let t = raw.replace(/[₹$€£]/g, "").replace(/−/g, "-").replace(/\s+/g, " ").trim();
  if (!t) return null;
  let negative = false;
  if (/^\(.*\)%?$/.test(t)) {
    negative = true;
    t = t.replace(/^\(/, "").replace(/\)(%?)$/, "$1");
  }
  if (t.startsWith("-")) {
    negative = true;
    t = t.slice(1).trim();
  }
  if (t.startsWith("+")) t = t.slice(1).trim();
  const m = t.match(/^([\d,]+(?:\.\d+)?|\.\d+)\s*(Cr|L|K)?\s*(%)?$/i);
  if (!m) return null;
  let value = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(value)) return null;
  const unit = m[2]?.toLowerCase();
  if (unit === "cr") value *= 10_000_000;
  else if (unit === "l") value *= 100_000;
  else if (unit === "k") value *= 1_000;
  if (negative) value = -value;
  return { value, percent: Boolean(m[3]), plain: !m[1].includes(",") && !m[1].includes(".") && !unit && !m[3] };
}

/** "30 Jun 2025" -> "2025-06-30" */
function parseDate(raw: string): string | null {
  const m = raw.match(/^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/);
  if (!m) return null;
  const month = MONTHS.indexOf(m[2]);
  if (month < 0) return null;
  return `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

interface Extracted {
  columns: { header: string; type: ColType }[];
  rows: Cell[][];
  bold: number[];
}

function extract(table: HTMLTableElement): Extracted | null {
  // the table's own rows; one holding another table is a drill-down, which has its own export
  const own = (section: HTMLTableSectionElement | null) =>
    section ? Array.from(section.rows).filter((r) => !r.querySelector("table")) : [];
  const headRows = own(table.tHead);
  const bodyRows = [...Array.from(table.tBodies).flatMap((b) => own(b)), ...own(table.tFoot)];
  if (bodyRows.length === 0) return null;

  const grid = bodyRows.map((r) => rowCells(r));
  const width = Math.max(...grid.map((r) => r.length), ...headRows.map((r) => rowCells(r, true).length));
  if (width === 0) return null;

  // headings: every heading row stacked, so a "Budget / Actual" band over its columns reads "Budget Actual"
  const headings: string[] = Array.from({ length: width }, () => "");
  for (const row of headRows) {
    const cells = rowCells(row, true);
    // a band that spans columns names each of them; a heading repeated down the rows is said once
    let last = "";
    cells.forEach((c, i) => {
      const text = c || (row.cells.length < width ? last : "");
      if (c) last = c;
      if (text && !headings[i].split(" / ").includes(text)) headings[i] = headings[i] ? `${headings[i]} / ${text}` : text;
    });
  }

  // a column of figures that carry their change beside them is two columns in a sheet
  for (let i = width - 1; i >= 0; i--) {
    if (!grid.some((r) => WITH_CHANGE.test(r[i] ?? ""))) continue;
    for (const r of grid) {
      while (r.length < width) r.push("");
      const m = (r[i] ?? "").match(WITH_CHANGE);
      r.splice(i, 1, m ? m[1] : (r[i] ?? ""), m ? `${m[2] === "▼" ? "-" : ""}${m[3]}%` : "");
    }
    headings.splice(i, 1, headings[i], `${headings[i] || "Column"} change`);
  }
  const columnCount = headings.length;

  const columns = Array.from({ length: columnCount }, (_, i): { header: string; type: ColType } => {
    const values = grid.map((r) => (r[i] ?? "").trim()).filter((v) => !EMPTY.test(v));
    let type: ColType = "text";
    if (values.length > 0) {
      const nums = values.map(parseNumber);
      if (nums.every((n) => n !== null)) {
        const all = nums as NonNullable<(typeof nums)[number]>[];
        if (all.every((n) => n.percent)) type = "percent";
        else if (all.every((n) => !n.percent)) type = i > 0 && all.every((n) => n.plain && Math.abs(n.value) < 100_000) ? "int" : "money";
        // figures with a share or two among them (a "% of revenue" row): the figures lead, the shares stay as text
        else type = "money";
      } else if (values.every((v) => parseDate(v))) {
        type = "date";
      }
    }
    // the first column names the rows; it stays text even when a code happens to be numeric
    return { header: headings[i] || (i === 0 ? "Particulars" : `Column ${i + 1}`), type: i === 0 ? "text" : type };
  });

  const rows: Cell[][] = grid.map((r) =>
    columns.map((c, i) => {
      const raw = (r[i] ?? "").trim();
      if (c.type === "text") return DASH.test(raw) ? null : raw;
      if (EMPTY.test(raw)) return null;
      if (c.type === "date") return parseDate(raw);
      const n = parseNumber(raw);
      if (n?.percent && c.type === "money") return raw;
      return n ? n.value : raw;
    }),
  );

  // a sub-total or total row as the screen draws it: bold text throughout its first cell
  const bold: number[] = [];
  bodyRows.forEach((row, i) => {
    const first = row.cells[0];
    if (!first) return;
    const weight = Number(getComputedStyle(first).fontWeight);
    const isFoot = row.parentElement?.tagName === "TFOOT";
    if (isFoot || weight >= 600) bold.push(i);
  });
  // a table that is bold all the way down has no emphasis to carry over
  return { columns, rows, bold: bold.length > rows.length * 0.8 ? [] : bold };
}

function covered(container: HTMLElement): boolean {
  if (container.closest("[data-export-covered]") || container.querySelector("[data-export-covered]")) return true;
  const card = container.closest("section");
  if (card && card.querySelector('a[href*="/api/export"]')) return true;
  return false;
}

async function download(container: HTMLElement, button: HTMLButtonElement) {
  const table = container.matches("table") ? (container as HTMLTableElement) : container.querySelector("table");
  if (!table) return;
  const data = extract(table);
  if (!data) {
    window.alert("There is nothing in this table to download.");
    return;
  }
  const card = container.closest("section");
  const heading = card?.querySelector("h2, h3");
  const title = clean(heading?.textContent ?? "") || clean(document.querySelector("h1")?.textContent ?? "") || "Table";
  const page = clean(document.querySelector("h1")?.textContent ?? "") || title;
  const hint = heading?.parentElement?.querySelector("p, span")?.textContent;
  // the card's own hint, if it has a short one: a long message beside the table (a warning) is not a note
  const note = hint && hint !== heading?.textContent && clean(hint).length <= 300 ? clean(hint) : undefined;

  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Preparing…";
  try {
    const response = await fetch("/api/export/table", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ page, title, note, ...data }),
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => null);
      throw new Error(problem?.error ?? "Could not build the spreadsheet.");
    }
    const blob = await response.blob();
    const named = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1];
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = named ? decodeURIComponent(named) : `${title}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (err) {
    window.alert(err instanceof Error ? err.message : "Could not build the spreadsheet.");
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

export function TableDownloads() {
  const path = usePathname();

  useEffect(() => {
    if (SKIP_PATHS.some((p) => path === p || path.startsWith(`${p}/`))) return;
    let frame = 0;
    let pending = false;

    const sync = () => {
      frame = 0;
      // the outermost tables only: a table nested in a row is part of its parent
      const tables = Array.from(document.querySelectorAll<HTMLTableElement>("main table")).filter(
        (t) => !t.parentElement?.closest("table"),
      );
      const wanted = new Set<HTMLElement>();
      for (const table of tables) {
        const container = (table.closest(".table-frame") as HTMLElement | null) ?? table;
        if (covered(container)) continue;
        if (table.tBodies.length === 0 || table.rows.length < 2) continue;
        wanted.add(container);
        const before = container.previousElementSibling;
        if (before && before.hasAttribute(BAR)) continue;
        const bar = document.createElement("div");
        bar.setAttribute(BAR, "");
        bar.className = "no-print flex justify-end px-3 pb-1.5 pt-1";
        const button = document.createElement("button");
        button.type = "button";
        button.className =
          "whitespace-nowrap rounded-md border border-line px-2.5 py-1 text-[12px] font-medium text-ink-muted hover:bg-surface-sunk disabled:opacity-60";
        button.textContent = "Download Excel";
        button.addEventListener("click", () => void download(container, button));
        bar.appendChild(button);
        container.parentElement?.insertBefore(bar, container);
      }
      // a bar whose table has gone, or become covered, goes with it
      for (const bar of Array.from(document.querySelectorAll(`[${BAR}]`))) {
        const next = bar.nextElementSibling as HTMLElement | null;
        if (!next || !wanted.has(next)) bar.remove();
      }
      pending = false;
    };

    const schedule = () => {
      if (pending) return;
      pending = true;
      frame = requestAnimationFrame(sync);
    };

    // the page has hydrated by the time this runs; a short wait keeps the bars clear of it
    const start = window.setTimeout(schedule, 250);
    const watcher = new MutationObserver((records) => {
      // the bars themselves are not a reason to look again
      if (records.every((r) => Array.from(r.addedNodes).concat(Array.from(r.removedNodes)).every((n) => n instanceof HTMLElement && n.hasAttribute(BAR)))) return;
      schedule();
    });
    watcher.observe(document.body, { childList: true, subtree: true });

    return () => {
      window.clearTimeout(start);
      watcher.disconnect();
      if (frame) cancelAnimationFrame(frame);
      for (const bar of Array.from(document.querySelectorAll(`[${BAR}]`))) bar.remove();
    };
  }, [path]);

  return null;
}
