"use client";

import { useMemo, useState } from "react";
import clsx from "clsx";
import { moneySigned } from "@/lib/format";
import { cashBalances, computeTotals, type CashRow, type LineValues } from "@/lib/cash-statement-calc";

interface Month {
  key: string;
  label: string;
  forecast: boolean;
}

/**
 * The direct-method cash statement. Actual months are the ledger's and read only; every forecast
 * cell of a company's statement is an input - it starts from the budget (or nil) and can be keyed
 * over, and is saved as soon as it is left. Emptying a cell puts the budget figure back. Receipts
 * from customers are a sum of their verticals; open the line to key each one.
 */
export function CashStatementTable({
  fy,
  months,
  layout,
  values: initialValues,
  defaults,
  edited: initialEdited,
  openingCash,
  editable,
}: {
  fy: number;
  months: Month[];
  layout: CashRow[];
  values: LineValues;
  defaults: LineValues;
  edited: Record<string, string[]>;
  openingCash: number;
  editable: boolean;
}) {
  const [values, setValues] = useState<LineValues>(initialValues);
  const [edited, setEdited] = useState<Record<string, Set<string>>>(
    Object.fromEntries(Object.entries(initialEdited).map(([k, v]) => [k, new Set(v)])),
  );
  const [open, setOpen] = useState<Record<string, boolean>>({ customers: true, other_expenses: true });
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const keys = useMemo(() => months.map((m) => m.key), [months]);
  const actualKeys = months.filter((m) => !m.forecast).map((m) => m.key);
  const forecastKeys = months.filter((m) => m.forecast).map((m) => m.key);
  const { resolved, totals } = useMemo(() => computeTotals(layout, values, keys), [layout, values, keys]);
  const balances = useMemo(() => cashBalances(openingCash, totals.net_change, keys), [openingCash, totals, keys]);

  const sum = (series: Record<string, number>, over: string[]) => over.reduce((s, k) => s + (series[k] ?? 0), 0);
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

  const colSpan = months.length + 4;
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
                <th key={m.key} className={clsx(head, m.forecast && "bg-navy-tint text-navy")}>
                  {m.label}
                  <div className="text-[9.5px] font-medium normal-case tracking-normal">{m.forecast ? "Forecast" : "Actual"}</div>
                </th>
              ))}
              <th className={clsx(head, "border-l border-line-strong")}>
                Actual
                <div className="text-[9.5px] font-medium normal-case tracking-normal">to date</div>
              </th>
              <th className={clsx(head, "bg-navy-tint text-navy")}>
                Forecast
                <div className="text-[9.5px] font-medium normal-case tracking-normal">balance of year</div>
              </th>
              <th className={head}>
                Full year
                <div className="text-[9.5px] font-medium normal-case tracking-normal">actual + forecast</div>
              </th>
            </tr>
          </thead>
          <tbody>
            <BalanceRow
              label="Opening cash"
              series={balances.opening}
              months={months}
              fmt={fmt}
              actual={balances.opening[keys[0]]}
              forecast={forecastKeys.length ? balances.opening[forecastKeys[0]] : null}
              full={balances.opening[keys[0]]}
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
                      <td key={m.key} className={clsx(cellBase, m.forecast && "bg-navy-tint/40")}>{fmt(series[m.key])}</td>
                    ))}
                    <td className={clsx(cellBase, "border-l border-line-strong")}>{fmt(sum(series, actualKeys))}</td>
                    <td className={clsx(cellBase, "bg-navy-tint/40")}>{fmt(sum(series, forecastKeys))}</td>
                    <td className={cellBase}>{fmt(sum(series, keys))}</td>
                  </tr>
                );
              }

              // A line. A child of a closed parent is not drawn.
              if (row.parent && !open[row.parent]) return null;
              const series = resolved[row.code];
              const isChild = !!row.parent;
              return (
                <tr key={i} className={clsx(row.hasChildren && "font-medium")}>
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
                    ) : null}
                    {row.label}
                  </td>
                  {months.map((m) => {
                    const isEdited = !!edited[row.code]?.has(m.key);
                    if (!m.forecast || !editable || row.hasChildren) {
                      return (
                        <td key={m.key} className={clsx(cellBase, m.forecast && "bg-navy-tint/40", isChild && "text-ink-muted")}>
                          {fmt(series[m.key])}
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
                  <td className={clsx(cellBase, "border-l border-line-strong", isChild && "text-ink-muted")}>{fmt(sum(series, actualKeys))}</td>
                  <td className={clsx(cellBase, "bg-navy-tint/40", isChild && "text-ink-muted")}>{fmt(sum(series, forecastKeys))}</td>
                  <td className={clsx(cellBase, isChild && "text-ink-muted")}>{fmt(sum(series, keys))}</td>
                </tr>
              );
            })}
            <BalanceRow
              label="Closing cash"
              series={balances.closing}
              months={months}
              fmt={fmt}
              strong
              actual={actualKeys.length ? balances.closing[actualKeys[actualKeys.length - 1]] : balances.opening[keys[0]]}
              forecast={forecastKeys.length ? balances.closing[forecastKeys[forecastKeys.length - 1]] : null}
              full={balances.closing[keys[keys.length - 1]]}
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
  fmt,
  actual,
  forecast,
  full,
  cellBase,
  strong,
}: {
  label: string;
  series: Record<string, number>;
  months: Month[];
  fmt: (n: number) => string;
  actual: number;
  forecast: number | null;
  full: number;
  cellBase: string;
  strong?: boolean;
}) {
  return (
    <tr className={strong ? "bg-surface-sunk font-semibold" : "font-medium"}>
      <td className={clsx("sticky left-0 z-10 border-b border-line px-2 py-1.5 text-left text-[12.5px]", strong ? "bg-surface-sunk" : "bg-surface")}>
        {label}
      </td>
      {months.map((m) => (
        <td key={m.key} className={clsx(cellBase, m.forecast && "bg-navy-tint/40")}>{fmt(series[m.key])}</td>
      ))}
      <td className={clsx(cellBase, "border-l border-line-strong")}>{fmt(actual)}</td>
      <td className={clsx(cellBase, "bg-navy-tint/40")}>{forecast === null ? "-" : fmt(forecast)}</td>
      <td className={cellBase}>{fmt(full)}</td>
    </tr>
  );
}
