"use client";

import clsx from "clsx";
import Link from "next/link";
import { Fragment, useState } from "react";
import { money, percent } from "@/lib/format";
import { withParams } from "@/lib/href";
import type { TopCustomersReport } from "@/lib/reports/top-customers";

const th = "border-y border-line px-2 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-faint";
const td = "border-b border-line px-2 py-1.5 align-top";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The ten biggest customers of each vertical: value and share of the vertical and of all fee revenue.
 * A click on a customer opens that customer's months in the vertical, with a link to the invoices.
 */
export function TopCustomersByVertical({
  report,
  params,
}: {
  report: TopCustomersReport;
  /** the page's own query string, so a link keeps the period and filters and only adds the customer */
  params: Record<string, string | string[] | undefined>;
}) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  if (report.verticals.length === 0) {
    return <p className="text-[12.5px] text-ink-muted">Nothing was invoiced in this period.</p>;
  }
  const totalNet = report.verticals.reduce((s, v) => s + v.net, 0);
  const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`;
  const invoices = (verticalId: number | null, customer: string) =>
    withParams("/revenue", params, { customer, ...(verticalId ? { vertical: verticalId } : {}), drill: null });

  return (
    <div className="space-y-6">
      {report.verticals.map((v) => (
        <section key={v.code}>
          <h3 className="mb-1.5 flex items-baseline justify-between gap-3 text-[12.5px] font-semibold text-ink">
            <span>{v.name}</span>
            <span className="text-[11px] font-normal text-ink-faint">
              {v.customers} customer{v.customers === 1 ? "" : "s"} · {money(v.net)}
            </span>
          </h3>
          <div className="table-frame">
            <table className="w-full border-collapse text-[12.5px]">
              <thead>
                <tr>
                  <th className={clsx(th, "w-8 text-left")}>#</th>
                  <th className={clsx(th, "text-left")}>Customer</th>
                  <th className={clsx(th, "text-right")}>Value</th>
                  <th className={clsx(th, "text-right")}>% of vertical</th>
                  <th className={clsx(th, "text-right")}>% of total revenue</th>
                </tr>
              </thead>
              <tbody>
                {v.top.map((r) => {
                  const key = `${v.code}|${r.customer}`;
                  const isOpen = open.has(key);
                  return (
                    <Fragment key={key}>
                      <tr className="cursor-pointer hover:bg-surface-sunk/40" onClick={() => toggle(key)}>
                        <td className={clsx(td, "num text-ink-faint")}>{r.rank}</td>
                        <td className={clsx(td, "min-w-[12rem] text-ink")}>
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            className="text-left underline decoration-dotted underline-offset-2 hover:decoration-solid"
                          >
                            {r.customer}
                          </button>
                        </td>
                        <td className={clsx(td, "num whitespace-nowrap text-right font-medium text-ink")}>{money(r.net)}</td>
                        <td className={clsx(td, "num text-right text-ink-muted")}>{percent(r.share * 100)}</td>
                        <td className={clsx(td, "num text-right text-ink-muted")}>
                          {percent(totalNet ? (r.net / totalNet) * 100 : 0)}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr>
                          <td className="border-b border-line bg-surface-sunk/40 px-2 py-2" />
                          <td className="border-b border-line bg-surface-sunk/40 px-2 py-2" colSpan={4}>
                            <div className="flex flex-wrap gap-x-5 gap-y-1.5">
                              {report.months.map((m, i) => (
                                <div key={m} className="min-w-[4.5rem]">
                                  <div className="text-[10.5px] uppercase tracking-[0.06em] text-ink-faint">{monthLabel(m)}</div>
                                  <div className={clsx("num text-[12.5px]", r.byMonth[i] < -0.5 ? "text-caution" : "text-ink")}>
                                    {Math.abs(r.byMonth[i]) < 0.5 ? "—" : money(r.byMonth[i])}
                                  </div>
                                </div>
                              ))}
                              <div className="min-w-[5.5rem] border-l border-line pl-4">
                                <div className="text-[10.5px] uppercase tracking-[0.06em] text-ink-faint">Total</div>
                                <div className="num text-[12.5px] font-semibold text-ink">{money(r.net)}</div>
                              </div>
                            </div>
                            <Link
                              href={invoices(v.id, r.customer)}
                              className="mt-2 inline-block text-[12px] font-medium text-navy underline underline-offset-2"
                            >
                              See this customer&rsquo;s invoices
                            </Link>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                {v.others.count > 0 && (
                  <tr>
                    <td className={td} />
                    <td className={clsx(td, "text-ink-muted")}>
                      {v.others.count} other customer{v.others.count === 1 ? "" : "s"}
                    </td>
                    <td className={clsx(td, "num whitespace-nowrap text-right text-ink-muted")}>{money(v.others.net)}</td>
                    <td className={clsx(td, "num text-right text-ink-muted")}>
                      {percent(v.net ? (v.others.net / v.net) * 100 : 0)}
                    </td>
                    <td className={clsx(td, "num text-right text-ink-muted")}>
                      {percent(totalNet ? (v.others.net / totalNet) * 100 : 0)}
                    </td>
                  </tr>
                )}
              </tbody>
              <tfoot>
                <tr className="font-semibold text-ink">
                  <td className="border-t border-line-strong px-2 py-2" colSpan={2}>
                    Total {v.name}
                  </td>
                  <td className="num whitespace-nowrap border-t border-line-strong px-2 py-2 text-right">{money(v.net)}</td>
                  <td className="num border-t border-line-strong px-2 py-2 text-right">{v.net ? "100.0%" : "—"}</td>
                  <td className="num border-t border-line-strong px-2 py-2 text-right">
                    {percent(totalNet ? (v.net / totalNet) * 100 : 0)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}
