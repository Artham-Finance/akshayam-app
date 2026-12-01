import clsx from "clsx";
import { money } from "@/lib/format";

interface Month {
  key: string;
  label: string;
  /** inside the window the table above is struck on */
  inWindow: boolean;
}

export interface MonthlyRow {
  name: string;
  /** a vertical nobody budgeted, or no vertical at all */
  note?: string;
  byMonth: Record<string, number>;
}

/**
 * Collections by vertical, month by month. Every row and every column ends in a total, and the corner
 * is both: the sum of the row totals and the sum of the month totals are the one figure, which is the
 * Actual of the Budget vs actual table above it.
 */
export function CollectionByMonthTable({ months, rows }: { months: Month[]; rows: MonthlyRow[] }) {
  const shown = months.filter((m) => m.inWindow);
  // Each figure is a whole rupee first - the same rounding the cash statement's receipts from customers use,
  // so a cell here and its cell there are the same figure - and the totals are sums of those, so what is on
  // the page adds up to the rupee across and down.
  const at = (r: MonthlyRow, key: string) => Math.round(r.byMonth[key] ?? 0);
  const rowTotal = (r: MonthlyRow) => shown.reduce((s, m) => s + at(r, m.key), 0);
  const monthTotal = (key: string) => rows.reduce((s, r) => s + at(r, key), 0);
  const grand = rows.reduce((s, r) => s + rowTotal(r), 0);
  const cell = (n: number) => (Math.abs(n) < 0.5 ? "-" : money(n));

  const head = "border-y border-line px-3 py-2 text-right text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint whitespace-nowrap";
  const num = "border-b border-line px-3 py-2 text-right text-[13px] num whitespace-nowrap";

  return (
    <div className="table-frame overflow-x-auto">
      <table className="w-full min-w-max border-collapse">
        <thead>
          <tr>
            <th className={clsx(head, "sticky left-0 z-10 min-w-[260px] bg-surface text-left")}>Vertical</th>
            {months.map((m) => (
              <th key={m.key} className={clsx(head, !m.inWindow && "text-ink-faint/60")}>
                {m.label}
              </th>
            ))}
            <th className={clsx(head, "border-l border-line-strong")}>Total</th>
          </tr>
        </thead>
        <tbody>
          <tr className="bg-surface-sunk font-semibold">
            <td className="sticky left-0 z-10 border-b border-line bg-surface-sunk px-3 py-2 text-left text-[13px]">Total</td>
            {months.map((m) => (
              <td key={m.key} className={num}>{m.inWindow ? cell(monthTotal(m.key)) : "-"}</td>
            ))}
            <td className={clsx(num, "border-l border-line-strong")}>{cell(grand)}</td>
          </tr>
          {rows.map((r) => (
            <tr key={r.name}>
              <td className="sticky left-0 z-10 border-b border-line bg-surface px-3 py-2 text-left text-[13px] text-ink">
                {r.name}
                {r.note && <span className="ml-1.5 text-[11px] text-caution">{r.note}</span>}
              </td>
              {months.map((m) => (
                <td key={m.key} className={num}>{m.inWindow ? cell(at(r, m.key)) : "-"}</td>
              ))}
              <td className={clsx(num, "border-l border-line-strong font-medium")}>{cell(rowTotal(r))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
