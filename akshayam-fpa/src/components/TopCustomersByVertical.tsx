import clsx from "clsx";
import Link from "next/link";
import { withParams } from "@/lib/href";
import { money, percent } from "@/lib/format";
import type { TopCustomersReport } from "@/lib/reports/top-customers";

const th = "border-y border-line px-2 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-faint";
const td = "border-b border-line px-2 py-1.5 align-top";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The ten biggest customers of each vertical, one table to a vertical. */
export function TopCustomersByVertical({
  report,
  params,
}: {
  report: TopCustomersReport;
  /** the page's own query string, so a click keeps the period and filters and only adds the customer */
  params: Record<string, string | string[] | undefined>;
}) {
  if (report.verticals.length === 0) {
    return <p className="text-[12.5px] text-ink-muted">Nothing was invoiced in this period.</p>;
  }
  // A customer's amount opens that customer's invoices for the year, in the vertical it sits under.
  const drill = (verticalId: number | null, customer: string) =>
    withParams("/revenue", params, { customer, ...(verticalId ? { vertical: verticalId } : {}), drill: null });
  const labels = report.months.map((m) => `${MONTHS[Number(m.slice(5, 7)) - 1]}${m.slice(5, 7) === "01" || m === report.months[0] ? ` ${m.slice(2, 4)}` : ""}`);
  const cell = (n: number) => (Math.abs(n) < 0.5 ? "—" : money(n));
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
          <div className="table-frame overflow-x-auto">
            <table className="w-full border-collapse text-[12.5px]">
              <thead>
                <tr>
                  <th className={clsx(th, "w-8 text-left")}>#</th>
                  <th className={clsx(th, "text-left")}>Customer</th>
                  {labels.map((l, i) => (
                    <th key={report.months[i]} className={clsx(th, "whitespace-nowrap text-right")}>
                      {l}
                    </th>
                  ))}
                  <th className={clsx(th, "text-right")}>Total</th>
                  <th className={clsx(th, "text-right")}>Share</th>
                </tr>
              </thead>
              <tbody>
                {v.top.map((r) => (
                  <tr key={r.customer} className="hover:bg-surface-sunk/40">
                    <td className={clsx(td, "num text-ink-faint")}>{r.rank}</td>
                    <td className={clsx(td, "min-w-[12rem] text-ink")}>
                      <Link href={drill(v.id, r.customer)} className="underline-offset-2 hover:underline">
                        {r.customer}
                      </Link>
                    </td>
                    {r.byMonth.map((n, i) => (
                      <td
                        key={report.months[i]}
                        className={clsx(td, "num whitespace-nowrap text-right", n < -0.5 ? "text-caution" : "text-ink-muted")}
                      >
                        {cell(n)}
                      </td>
                    ))}
                    <td className={clsx(td, "num whitespace-nowrap text-right font-medium text-ink")}>
                      <Link
                        href={drill(v.id, r.customer)}
                        title="See this customer's invoices"
                        className="underline decoration-dotted underline-offset-2 hover:decoration-solid"
                      >
                        {money(r.net)}
                      </Link>
                    </td>
                    <td className={clsx(td, "num text-right text-ink-muted")}>{percent(r.share * 100)}</td>
                  </tr>
                ))}
                {v.others.count > 0 && (
                  <tr>
                    <td className={td} />
                    <td className={clsx(td, "text-ink-muted")}>
                      {v.others.count} other customer{v.others.count === 1 ? "" : "s"}
                    </td>
                    {v.others.byMonth.map((n, i) => (
                      <td key={report.months[i]} className={clsx(td, "num whitespace-nowrap text-right text-ink-muted")}>
                        {cell(n)}
                      </td>
                    ))}
                    <td className={clsx(td, "num whitespace-nowrap text-right text-ink-muted")}>{money(v.others.net)}</td>
                    <td className={clsx(td, "num text-right text-ink-muted")}>
                      {percent(v.net ? (v.others.net / v.net) * 100 : 0)}
                    </td>
                  </tr>
                )}
              </tbody>
              <tfoot>
                <tr className="font-semibold text-ink">
                  <td className="border-t border-line-strong px-2 py-2" colSpan={2}>
                    Total {v.name}
                  </td>
                  {v.byMonth.map((n, i) => (
                    <td key={report.months[i]} className="num whitespace-nowrap border-t border-line-strong px-2 py-2 text-right">
                      {cell(n)}
                    </td>
                  ))}
                  <td className="num whitespace-nowrap border-t border-line-strong px-2 py-2 text-right">{money(v.net)}</td>
                  <td className="num border-t border-line-strong px-2 py-2 text-right">{v.net ? "100.0%" : "—"}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}
