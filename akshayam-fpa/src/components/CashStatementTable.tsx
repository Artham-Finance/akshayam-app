"use client";

import { Fragment, useMemo, useState } from "react";
import clsx from "clsx";
import { moneySigned } from "@/lib/format";
import { cashBalances, computeTotals, type CashRow, type LineValues } from "@/lib/cash-statement-calc";

/** A party paid under a line, month by month. */
export interface PartyLine {
  name: string;
  listed: boolean | null;
  values: Record<string, number>;
}

/** Parties shown under a line before "Show all". */
const PARTIES_SHOWN = 12;

interface Month {
  key: string;
  label: string;
  forecast: boolean;
}

/**
 * The direct-method cash flow statement, in two tables. "actual" has every month of the year and is
 * the ledger's, read only: a month not yet posted is empty. "forecast" has only the months after the
 * last posted one, opening on that month's closing cash; every cell of a company's forecast is an
 * input - it starts from the budget (or nil) and can be keyed over, and is saved as soon as it is
 * left. Emptying a cell puts the budget figure back. Receipts from customers are a sum of their
 * verticals; open the line to key each one.
 */
export function CashStatementTable({
  mode,
  fy,
  months: allMonths,
  layout,
  values: initialValues,
  defaults,
  edited: initialEdited,
  openingCash,
  editable,
  parties,
}: {
  mode: "actual" | "forecast";
  fy: number;
  months: Month[];
  layout: CashRow[];
  values: LineValues;
  defaults: LineValues;
  edited: Record<string, string[]>;
  /** the cash the first month shown opens on */
  openingCash: number;
  editable: boolean;
  /** the parties paid under each line (actual months): a line that has them opens on them */
  parties?: Record<string, PartyLine[]>;
}) {
  // The forecast table has the forecast months alone; the actual table keeps all twelve, and a
  // month not yet posted is left empty in it.
  const forecastMode = mode === "forecast";
  const months = useMemo(() => (forecastMode ? allMonths.filter((m) => m.forecast) : allMonths), [allMonths, forecastMode]);
  const live = (m: Month) => (forecastMode ? true : !m.forecast);
  const [values, setValues] = useState<LineValues>(initialValues);
  const [edited, setEdited] = useState<Record<string, Set<string>>>(
    Object.fromEntries(Object.entries(initialEdited).map(([k, v]) => [k, new Set(v)])),
  );
  const [open, setOpen] = useState<Record<string, boolean>>({ customers: true, other_expenses: true });
  // the lines whose list of parties is shown in full (a long list is cut at twelve)
  const [allParties, setAllParties] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // the months the figures are worked out for
  const keys = useMemo(() => months.filter((m) => (forecastMode ? true : !m.forecast)).map((m) => m.key), [months, forecastMode]);
  const { resolved, totals } = useMemo(() => computeTotals(layout, values, keys), [layout, values, keys]);
  const balances = useMemo(() => cashBalances(openingCash, totals.net_change, keys), [openingCash, totals, keys]);

  /** the parties paid under a line in the months shown, largest first */
  const partiesOf = (code: string) =>
    forecastMode || !parties ? [] : (parties[code] ?? []).filter((p) => keys.some((k) => Math.abs(p.values[k] ?? 0) >= 0.5));
  const total = (series: Record<string, number>) => keys.reduce((s, k) => s + (series[k] ?? 0), 0);
  const fmt = (n: number) => (Math.abs(n) < 0.5 ? "-" : moneySigned(n));

  async function save(code: string, key: string, raw: string) {
    const text = raw.replace(/[,\s]/g, "");
    const cell = `${code}|${key}`;
    // An emptied cell goes back to the budget figure.
    const amount = text === "" ? null : Number(text);
    if (amount !== null && !Number.isFinite(amount)) return;
    const next = amount === null ? defaults[code][key] : amount;
    if (Math.abs(next - values[code][key]) < 0.005 && (amount !== null) === !!edited[code]?.has(key)) return;

    const before = values;
    setValues((v) => ({ ...v, [code]: { ...v[code], [key]: next } }));
    setSaving(cell);
    setError(null);
    try {
      const res = await fetch("/api/cash-statement", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fy, month: key, line: code, amount }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Could not save.");
      setEdited((e) => {
        const set = new Set(e[code] ?? []);
        if (amount === null) set.delete(key);
        else set.add(key);
        return { ...e, [code]: set };
      });
    } catch (err) {
      setValues(before);
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setSaving(null);
    }
  }

  const colSpan = months.length + 2;
  const head =
    "border-b border-line bg-surface-sunk px-2 py-2 text-right text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-faint";
  const cellBase = "border-b border-line px-2 py-1.5 text-right text-[12.5px] num whitespace-nowrap";

  return (
    <div>
      {error && (
        <p className="mb-2 rounded-md border border-negative/25 bg-negative-tint px-3 py-2 text-[12.5px] text-negative">{error}</p>
      )}
      <div className="table-frame overflow-x-auto" data-export-covered>
        <table className="w-full min-w-max border-collapse">
          <thead>
            <tr>
              <th className={clsx(head.replace("text-right", "text-left"), "sticky left-0 z-10 min-w-[300px]")}>In rupees</th>
              {months.map((m) => (
                <th key={m.key} className={clsx(head, forecastMode && "bg-navy-tint text-navy")}>
                  {m.label}
                  <div className="text-[9.5px] font-medium normal-case tracking-normal">
                    {forecastMode ? "Forecast" : live(m) ? "Actual" : "Not yet posted"}
                  </div>
                </th>
              ))}
              <th className={clsx(head, "border-l border-line-strong", forecastMode && "bg-navy-tint text-navy")}>
                {forecastMode ? "Forecast" : "Actual"}
                <div className="text-[9.5px] font-medium normal-case tracking-normal">{forecastMode ? "total" : "to date"}</div>
              </th>
            </tr>
          </thead>
          <tbody>
            <BalanceRow
              label="Opening cash"
              series={balances.opening}
              months={months}
              live={live}
              forecastMode={forecastMode}
              fmt={fmt}
              summary={keys.length ? balances.opening[keys[0]] : openingCash}
              cellBase={cellBase}
            />
            {layout.map((row, i) => {
              if (row.kind === "heading") {
                return (
                  <tr key={i}>
                    <td colSpan={colSpan} className="border-b border-line-strong bg-surface-sunk px-2 py-2 text-[12px] font-semibold uppercase tracking-[0.08em] text-navy">
                      {row.label}
                    </td>
                  </tr>
                );
              }
              if (row.kind === "subheading") {
                return (
                  <tr key={i}>
                    <td colSpan={colSpan} className="border-b border-line px-2 pb-1 pt-3 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-ink-muted">
                      {row.label}
                    </td>
                  </tr>
                );
              }
              if (row.kind === "total") {
                const series = totals[row.code];
                return (
                  <tr key={i} className={row.strong ? "bg-surface-sunk font-semibold" : "font-medium"}>
                    <td className={clsx("sticky left-0 z-10 border-b border-line px-2 py-1.5 text-left text-[12.5px]", row.strong ? "bg-surface-sunk" : "bg-surface")}>
                      {row.label}
                    </td>
                    {months.map((m) => (
                      <td key={m.key} className={clsx(cellBase, forecastMode && "bg-navy-tint/40")}>{live(m) ? fmt(series[m.key]) : "-"}</td>
                    ))}
                    <td className={clsx(cellBase, "border-l border-line-strong", forecastMode && "bg-navy-tint/40")}>{fmt(total(series))}</td>
                  </tr>
                );
              }

              // A line. A child of a closed parent is not drawn.
              if (row.parent && !open[row.parent]) return null;
              const series = resolved[row.code];
              const isChild = !!row.parent;
              const partyRows = row.hasChildren ? [] : partiesOf(row.code);
              const partyKey = `p:${row.code}`;
              return (
                <Fragment key={i}>
                <tr className={clsx(row.hasChildren && "font-medium")}>
                  <td
                    className={clsx(
                      "sticky left-0 z-10 border-b border-line bg-surface px-2 py-1.5 text-left text-[12.5px] text-ink",
                      isChild && "pl-7 text-ink-muted",
                    )}
                    title={row.hint}
                  >
                    {row.hasChildren ? (
                      <button
                        type="button"
                        onClick={() => setOpen((o) => ({ ...o, [row.code]: !o[row.code] }))}
                        className="mr-1.5 inline-block w-3 text-[10px] text-ink-faint"
                        aria-label={open[row.code] ? "Hide the breakup" : "Show the breakup"}
                      >
                        {open[row.code] ? "▾" : "▸"}
                      </button>
                    ) : partyRows.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => setOpen((o) => ({ ...o, [partyKey]: !o[partyKey] }))}
                        className="mr-1.5 inline-block w-3 text-[10px] text-ink-faint"
                        aria-label={open[partyKey] ? "Hide the parties" : "Show the parties paid"}
                        aria-expanded={!!open[partyKey]}
                      >
                        {open[partyKey] ? "▾" : "▸"}
                      </button>
                    ) : null}
                    {row.label}
                    {partyRows.length > 0 && (
                      <span className="ml-1.5 text-[10.5px] font-normal text-ink-faint">{partyRows.length} {partyRows.length === 1 ? "party" : "parties"}</span>
                    )}
                  </td>
                  {months.map((m) => {
                    const isEdited = !!edited[row.code]?.has(m.key);
                    if (!forecastMode || !editable || row.hasChildren) {
                      return (
                        <td key={m.key} className={clsx(cellBase, forecastMode && "bg-navy-tint/40", isChild && "text-ink-muted")}>
                          {live(m) ? fmt(series[m.key]) : "-"}
                        </td>
                      );
                    }
                    return (
                      <td key={m.key} className={clsx("border-b border-line bg-navy-tint/40 px-1 py-1", isEdited && "bg-caution-tint")}>
                        <input
                          defaultValue={Math.abs(series[m.key]) < 0.5 ? "" : String(Math.round(series[m.key]))}
                          key={`${row.code}${m.key}${series[m.key]}`}
                          inputMode="decimal"
                          placeholder="-"
                          aria-label={`${row.label}, ${m.label}`}
                          onBlur={(e) => void save(row.code, m.key, e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                          }}
                          className={clsx(
                            "w-[92px] rounded border border-transparent bg-transparent px-1.5 py-1 text-right text-[12.5px] num text-ink hover:border-line focus:border-navy focus:bg-surface focus:outline-none",
                            saving === `${row.code}|${m.key}` && "opacity-60",
                          )}
                        />
                      </td>
                    );
                  })}
                  <td className={clsx(cellBase, "border-l border-line-strong", forecastMode && "bg-navy-tint/40", isChild && "text-ink-muted")}>{fmt(total(series))}</td>
                </tr>
                {open[partyKey] &&
                  partyRows.slice(0, allParties[row.code] ? partyRows.length : PARTIES_SHOWN).map((p) => (
                    <tr key={p.name} data-party-row>
                      <td className="sticky left-0 z-10 border-b border-line bg-surface px-2 py-1 pl-9 text-left text-[12px] text-ink-muted" title={p.listed === false ? "Not in the vendor list" : undefined}>
                        {p.name}
                        {p.listed === false && <span className="ml-1 text-[10px] text-ink-faint">· not in the vendor list</span>}
                      </td>
                      {months.map((m) => (
                        <td key={m.key} className="border-b border-line px-2 py-1 text-right text-[12px] num whitespace-nowrap text-ink-muted">
                          {live(m) ? fmt(p.values[m.key] ?? 0) : "-"}
                        </td>
                      ))}
                      <td className="border-b border-l border-line border-l-line-strong px-2 py-1 text-right text-[12px] num whitespace-nowrap text-ink-muted">
                        {fmt(keys.reduce((s, k) => s + (p.values[k] ?? 0), 0))}
                      </td>
                    </tr>
                  ))}
                {open[partyKey] && partyRows.length > PARTIES_SHOWN && (
                  <tr>
                    <td colSpan={colSpan} className="border-b border-line bg-surface px-2 py-1 pl-9 text-left text-[11.5px]">
                      <button type="button" className="text-navy underline-offset-2 hover:underline" onClick={() => setAllParties((a) => ({ ...a, [row.code]: !a[row.code] }))}>
                        {allParties[row.code] ? "Show fewer" : `Show all ${partyRows.length}`}
                      </button>
                    </td>
                  </tr>
                )}
                </Fragment>
              );
            })}
            <BalanceRow
              label="Closing cash"
              series={balances.closing}
              months={months}
              live={live}
              forecastMode={forecastMode}
              fmt={fmt}
              strong
              summary={keys.length ? balances.closing[keys[keys.length - 1]] : openingCash}
              cellBase={cellBase}
            />
          </tbody>
        </table>
      </div>
    </div>
  );
}

function BalanceRow({
  label,
  series,
  months,
  live,
  forecastMode,
  fmt,
  summary,
  cellBase,
  strong,
}: {
  label: string;
  series: Record<string, number>;
  months: Month[];
  live: (m: Month) => boolean;
  forecastMode: boolean;
  fmt: (n: number) => string;
  summary: number;
  cellBase: string;
  strong?: boolean;
}) {
  return (
    <tr className={strong ? "bg-surface-sunk font-semibold" : "font-medium"}>
      <td className={clsx("sticky left-0 z-10 border-b border-line px-2 py-1.5 text-left text-[12.5px]", strong ? "bg-surface-sunk" : "bg-surface")}>
        {label}
      </td>
      {months.map((m) => (
        <td key={m.key} className={clsx(cellBase, forecastMode && "bg-navy-tint/40")}>{live(m) ? fmt(series[m.key]) : "-"}</td>
      ))}
      <td className={clsx(cellBase, "border-l border-line-strong", forecastMode && "bg-navy-tint/40")}>{fmt(summary)}</td>
    </tr>
  );
}
