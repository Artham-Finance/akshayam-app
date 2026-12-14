import clsx from "clsx";
import { Card, CardTitle } from "@/components/ui";
import { RULE_STATUS_LABEL, type RuleStatus } from "@/lib/ledger-review-rules";
import type { Finding, LedgerReview, MonthResult, ReviewMonth, RuleResult } from "@/lib/reports/ledger-review";
import { money } from "@/lib/format";

/**
 * The Ledger review tab: the checklist's rules, run against the ledger.
 *
 * Two readings of the same results. The summary is the checklist's one-line-per-head sheet with a result per
 * month; the detail is the rule-by-rule grid, where a rule that failed opens to the entries or amounts that
 * failed. Server-rendered - `<details>` does the opening, so no script rides along with a page this long.
 */

const TONE: Record<RuleStatus, string> = {
  pass: "bg-positive-tint text-positive",
  exception: "bg-negative-tint text-negative",
  manual: "bg-caution-tint text-caution",
  pending: "bg-surface-sunk text-ink-muted",
  na: "bg-transparent text-ink-faint",
};

const GLYPH: Record<RuleStatus, string> = { pass: "✓", exception: "✗", manual: "M", pending: "…", na: "–" };

function Badge({ status, count }: { status: RuleStatus; count?: number }) {
  return (
    <span className={clsx("inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium", TONE[status])}>
      {RULE_STATUS_LABEL[status]}
      {status === "exception" && count ? ` · ${count}` : ""}
    </span>
  );
}

function MonthCell({ status, count, title }: { status: RuleStatus; count?: number; title?: string }) {
  return (
    <span
      title={title}
      className={clsx(
        "inline-flex min-w-[26px] items-center justify-center rounded px-1 py-0.5 text-[11px] font-semibold tabular-nums",
        TONE[status],
      )}
    >
      {GLYPH[status]}
      {status === "exception" && count && count > 1 ? ` ${count}` : ""}
    </span>
  );
}

const dateShort = (iso: string | null) => {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}-${m}-${y}`;
};

function FindingsTable({ month, result }: { month: ReviewMonth; result: MonthResult }) {
  return (
    <div className="mt-2">
      <p className="mb-1 text-[11.5px] font-medium text-ink">
        {month.label} — {result.summary}
      </p>
      <table className="w-full text-[12px]">
        <thead>
          <tr className="text-left text-ink-faint">
            <th className="py-1 pr-3 font-medium">Date</th>
            <th className="py-1 pr-3 font-medium">Reference</th>
            <th className="py-1 pr-3 font-medium">Party / account</th>
            <th className="py-1 pr-3 text-right font-medium">Amount</th>
            <th className="py-1 font-medium">What failed</th>
          </tr>
        </thead>
        <tbody>
          {result.findings.map((f: Finding, i) => (
            <tr key={i} className="border-t border-line align-top">
              <td className="whitespace-nowrap py-1 pr-3">{dateShort(f.date)}</td>
              <td className="py-1 pr-3">{f.reference || "—"}</td>
              <td className="py-1 pr-3">{f.party || "—"}</td>
              <td className="whitespace-nowrap py-1 pr-3 text-right tabular-nums">{f.amount === null ? "—" : money(f.amount)}</td>
              <td className="py-1">{f.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The checklist's "Bank payment made on ___", filled in: every bill of the head and the date(s) it was paid from the bank. */
function BankPayments({ rule, months }: { rule: RuleResult; months: ReviewMonth[] }) {
  const rows = months
    .filter((m) => m.inPeriod)
    .flatMap((m) => (rule.months[m.key]?.payments ?? []).map((b) => ({ month: m, bill: b })));
  if (rows.length === 0) return null;
  return (
    <details className="mt-1">
      <summary className="cursor-pointer text-[12px] font-medium text-ink-muted">
        Bank payment dates · {rows.length} bill{rows.length === 1 ? "" : "s"}
      </summary>
      <table className="mt-1 w-full text-[12px]">
        <thead>
          <tr className="text-left text-ink-faint">
            <th className="py-1 pr-3 font-medium">Month</th>
            <th className="py-1 pr-3 font-medium">Bill date</th>
            <th className="py-1 pr-3 font-medium">Bill</th>
            <th className="py-1 pr-3 font-medium">Party</th>
            <th className="py-1 pr-3 text-right font-medium">Bill amount</th>
            <th className="py-1 font-medium">Paid from the bank on</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ month, bill }, i) => (
            <tr key={i} className="border-t border-line align-top">
              <td className="whitespace-nowrap py-1 pr-3">{month.label}</td>
              <td className="whitespace-nowrap py-1 pr-3">{dateShort(bill.billDate)}</td>
              <td className="py-1 pr-3">{bill.reference || "—"}</td>
              <td className="py-1 pr-3">{bill.party || "—"}</td>
              <td className="whitespace-nowrap py-1 pr-3 text-right tabular-nums">{money(bill.amount)}</td>
              <td className="py-1">
                {bill.paid.length === 0 ? (
                  <span className="text-negative">Not paid</span>
                ) : (
                  bill.paid.map((x, k) => (
                    <span key={k} className="mr-3 whitespace-nowrap">
                      {dateShort(x.date)}
                      {bill.paid.length > 1 && <span className="text-ink-faint"> ({money(x.amount)})</span>}
                    </span>
                  ))
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

function RuleRow({ rule, months }: { rule: RuleResult; months: ReviewMonth[] }) {
  const failing = months.filter((m) => rule.months[m.key]?.status === "exception");
  return (
    <div className="border-t border-line px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 text-[12.5px] text-ink">{rule.text.trim()}</div>
        <div className="flex flex-wrap items-center gap-1">
          {months
            .filter((m) => m.inPeriod)
            .map((m) => {
              const found = rule.months[m.key];
              if (!found) return <MonthCell key={m.key} status="na" title={`${m.label}: nothing to test`} />;
              return (
                <MonthCell
                  key={m.key}
                  status={found.status}
                  count={found.findings.length}
                  title={`${m.label}: ${found.summary}`}
                />
              );
            })}
          <Badge status={rule.status} count={rule.exceptionCount} />
        </div>
      </div>
      {rule.note && <p className="mt-1 text-[11.5px] text-ink-muted">{rule.note}</p>}
      {rule.kind === "payment" && <BankPayments rule={rule} months={months} />}
      {failing.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer text-[12px] font-medium text-negative">
            Show the {rule.exceptionCount} failed item{rule.exceptionCount === 1 ? "" : "s"}
          </summary>
          {failing.map((m) => (
            <FindingsTable key={m.key} month={m} result={rule.months[m.key]} />
          ))}
        </details>
      )}
    </div>
  );
}

export function LedgerReviewPanel({ review }: { review: LedgerReview }) {
  const shown = review.months.filter((m) => m.inPeriod);
  const gridBlocks = review.blocks;
  const exceptionBlocks = gridBlocks.filter((b) => b.status === "exception");
  const t = review.totals;

  return (
    <div className="space-y-4" data-export-covered>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {(["exception", "pass", "manual", "pending", "na"] as RuleStatus[]).map((s) => (
          <div key={s} className="rounded-card border border-line bg-surface px-4 py-3">
            <p className="text-[11px] uppercase tracking-[0.08em] text-ink-faint">{RULE_STATUS_LABEL[s]}</p>
            <p className={clsx("mt-1 text-[22px] font-semibold tabular-nums", s === "exception" && t[s] > 0 ? "text-negative" : "text-ink")}>
              {t[s]}
            </p>
            <p className="text-[11px] text-ink-faint">rule{t[s] === 1 ? "" : "s"}</p>
          </div>
        ))}
      </div>

      <Card padded={false}>
        <div className="px-4 pt-4 sm:px-5">
          <CardTitle hint={`${review.periodLabel} · ledger written to ${dateShort(review.asOf)}`}>
            Ledger review — checklist summary
          </CardTitle>
          <p className="-mt-1 mb-3 text-[11.5px] text-ink-muted">
            Each line of the Ledger Scrutiny Checklist, run against the ledger. ✓ passed · ✗ exception (the number is
            how many entries or amounts failed) · M manual check, needs a document or a figure from outside the ledger
            · … not yet due · – nothing to test. Hover a month for the reason; open a head below for the entries.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr className="border-y border-line bg-surface-sunk text-left text-[11px] uppercase tracking-[0.06em] text-ink-faint">
                <th className="px-4 py-2 font-medium sm:px-5">Head</th>
                <th className="px-3 py-2 font-medium">Checklist</th>
                {shown.map((m) => (
                  <th key={m.key} className="px-1 py-2 text-center font-medium">
                    {m.label}
                  </th>
                ))}
                <th className="px-3 py-2 font-medium">Result</th>
              </tr>
            </thead>
            <tbody>
              {review.summary.map((s) => (
                <tr key={s.head + s.checklist} className="border-b border-line align-top">
                  <td className="px-4 py-2 font-medium text-ink sm:px-5">{s.head.trim()}</td>
                  <td className="px-3 py-2 text-ink-muted">
                    {s.checklist.trim()}
                    {s.notes.length > 0 && <span className="mt-0.5 block text-[11px] text-ink-faint">{s.notes.join(" · ")}</span>}
                  </td>
                  {shown.map((m) => (
                    <td key={m.key} className="px-1 py-2 text-center">
                      <MonthCell status={s.months[m.key]?.status ?? "na"} count={s.months[m.key]?.count} title={m.label} />
                    </td>
                  ))}
                  <td className="whitespace-nowrap px-3 py-2">
                    <Badge status={s.status} count={s.exceptionCount} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card padded={false}>
        <div className="px-4 pt-4 sm:px-5">
          <CardTitle hint={`${exceptionBlocks.length} of ${gridBlocks.length} heads with an exception`}>
            Rule by rule
          </CardTitle>
          <p className="-mt-1 mb-3 text-[11.5px] text-ink-muted">
            The checklist&apos;s detailed grid: head, vendor, and each numbered rule with its result by month. Heads with an
            exception are open.
          </p>
        </div>
        <div className="space-y-2 px-3 pb-4 sm:px-4">
          {gridBlocks.map((b) => (
            <details key={b.key} open={b.status === "exception"} className="rounded-md border border-line">
              <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 bg-surface-sunk px-3 py-2">
                <span className="text-[13px] font-medium text-ink">
                  {b.head.trim()}
                  {b.vendor ? <span className="font-normal text-ink-muted"> · {b.vendor.trim()}</span> : null}
                </span>
                <Badge status={b.status} count={b.exceptionCount} />
              </summary>
              {b.rules.map((r) => (
                <RuleRow key={r.id} rule={r} months={review.months} />
              ))}
            </details>
          ))}
        </div>
        {review.unruledHeads.length > 0 && (
          <div className="border-t border-line px-4 py-3 text-[11.5px] text-ink-muted sm:px-5">
            <span className="font-medium text-ink">No rule written yet in the checklist: </span>
            {review.unruledHeads.map((h) => h.trim()).join(" · ")}
          </div>
        )}
      </Card>
    </div>
  );
}
