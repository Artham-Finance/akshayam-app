import type { ReactNode } from "react";
import clsx from "clsx";
import { SetupRequired } from "@/components/SetupRequired";
import { Card, CardTitle, DownloadExcel, EmptyState, Notice, PageHeader } from "@/components/ui";
import { RatingScaleCard } from "@/components/RatingScaleCard";
import { getAvailableFinancialYears, getEntity } from "@/lib/entity";
import { moneySigned, percent, scaled, scaleLabel, type Scale } from "@/lib/format";
import { fyBounds, fyLabel, fyMonths, fyStartYearOf, type QuarterNo } from "@/lib/period";
import { ledgerAsOfLabel, ledgerWrittenTo } from "@/lib/reporting-period";
import {
  buildScorecard,
  resolveScorecardScope,
  scorecardCompanySlugs,
  scorecardRowsFor,
  WEIGHTS,
  MGMT_APPRAISAL_DEFAULT,
  type ScorecardRow,
} from "@/lib/reports/scorecard";
import { requireEntityAccess, requireReportAccess } from "@/lib/auth/dal";
import { ScorecardControls } from "./ScorecardControls";

export const dynamic = "force-dynamic";

const BUCKET_LABELS = ["< 30d", "31–60d", "61–90d", "91–180d", "181–365d", "> 1yr"];

const SCALES: Scale[] = ["abs", "thousands", "lakhs", "crores"];

/**
 * Vertical Performance Scorecard — the partners' quarterly TL rating, struck
 * from the app's own GL, collections, cost pool and AR snapshot.
 */
export default async function ScorecardPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireEntityAccess();
  await requireReportAccess("scorecard");
  const params = await searchParams;

  // Every money figure on the page reads in the one unit the partners pick -
  // lakhs to two places by default, the way the cost apportionment card does.
  const scale: Scale = SCALES.includes(params.scale as Scale) ? (params.scale as Scale) : "lakhs";
  const decimals = scale === "abs" || scale === "thousands" ? 0 : 2;
  const fig = (value: number): string => {
    const shown = scaled(value, scale);
    // A figure that rounds to nothing must not print as "-0.00".
    const rounded = Number(shown.toFixed(decimals));
    return moneySigned(rounded === 0 ? 0 : shown, decimals);
  };
  const unitHint = `figures ${scaleLabel[scale]}`;

  try {
    const entity = await getEntity();

    // A team lead is granted only their own single-vertical slice. The
    // scorecard is still struck across the whole company (or companies) the
    // slice is cut from, so the contribution shares and the firm totals read
    // the same figure a partner sees; the rows are then narrowed to the
    // vertical(s) the lead owns.
    const { isSlice, benchmark, visibleCodes } = await resolveScorecardScope(entity);

    const availableYears = await getAvailableFinancialYears(benchmark.memberIds);
    if (availableYears.length === 0) {
      return (
        <>
          <PageHeader title="Vertical Performance Scorecard" />
          <EmptyState title="No ledger data yet" href="/upload" cta="Upload the general ledger">
            The scorecard rates each vertical on revenue and collection against budget, their
            share of contribution, and receivables ageing. Upload the ledger, budget and the
            sales reports and it fills in.
          </EmptyState>
        </>
      );
    }

    const fy = availableYears.includes(Number(params.fy))
      ? Number(params.fy)
      : (availableYears[0] ?? fyStartYearOf());

    const writtenTo = await ledgerWrittenTo(benchmark.memberIds, fy);
    const { end: fyEnd } = fyBounds(fy, benchmark.fy_start_month);
    const months = fyMonths(fy, benchmark.fy_start_month);
    const reachedMonths = months.filter((m) => m.start <= (writtenTo ?? fyEnd));
    const latestQuarter = (reachedMonths.at(-1)?.quarter as QuarterNo | undefined) ?? 1;

    const q = ([1, 2, 3, 4].includes(Number(params.q)) ? Number(params.q) : latestQuarter) as QuarterNo;
    const cumulative = params.basis !== "quarter"; // default cumulative

    // A month inside that quarter, when one is picked - "expand to months" on
    // this page. Ignored if it is not actually in the quarter or the ledger
    // has not reached it yet, so a stale link cannot show a period with
    // nothing behind it.
    const requestedMonth = typeof params.m === "string" ? params.m : null;
    const month =
      reachedMonths.find((m) => m.key === requestedMonth && m.quarter === q)?.key ?? null;

    // A partner picking one team lead's row from the picker below, to read it
    // the way that TL would - a slice's own login already narrows to its own
    // row without one, so the picker is not offered there.
    // The rows as this company reads them: Raja's is AIF on RBJV's, GIFT on Akshayam's.
    const rowDefs = scorecardRowsFor(await scorecardCompanySlugs(benchmark));
    const requestedVertical = typeof params.v === "string" ? params.v : null;
    const pickedCode =
      !isSlice && rowDefs.some((r) => r.code === requestedVertical) ? requestedVertical : null;

    const data = await buildScorecard({
      entity: benchmark,
      fyStartYear: fy,
      quarter: q,
      cumulative,
      month,
    });
    // The rows on show: every rated vertical, just the slice's own, or the
    // one a partner picked to read as if they were that team lead.
    const shown = isSlice
      ? visibleCodes
        ? data.rows.filter((r) => visibleCodes!.has(r.code))
        : data.rows
      : pickedCode
        ? data.rows.filter((r) => r.code === pickedCode)
        : data.rows;

    // One vertical on screen - whether because this is a TL's own slice or a
    // partner picked one - reads better with every month a click away than
    // gated behind picking its quarter first.
    const singleVertical = isSlice || pickedCode !== null;

    // The code the whole page is narrowed to, when it is narrowed to one at
    // all - a slice's own code, or the one a partner picked.
    const targetCode = isSlice ? ([...(visibleCodes ?? [])][0] ?? null) : pickedCode;

    /**
     * "This year" or "this quarter" for one vertical reads as a trend, not a
     * single lumped figure - every card below becomes one row per month
     * rather than one row per vertical. A single month already reads as one
     * period on its own, so it keeps the plain single-row shape; so does the
     * all-verticals comparison table, where a trend row per vertical would
     * mean twelve months across eleven verticals - a grid nobody can read.
     */
    // Matches the aggregate's own window exactly - months of the quarter(s),
    // not further cut down to what the ledger has reached - so the footer
    // (still struck from that aggregate) is the sum of the rows above it
    // rather than a number that quietly disagrees with them.
    const monthsInView =
      !month && singleVertical && targetCode
        ? months.filter((m) => (cumulative ? m.quarter <= q : m.quarter === q))
        : [];

    const trend =
      monthsInView.length > 0
        ? await Promise.all(
            monthsInView.map((m) =>
              buildScorecard({
                entity: benchmark,
                fyStartYear: fy,
                quarter: m.quarter,
                cumulative: false,
                month: m.key,
              }),
            ),
          )
        : null;

    const targetLabel = targetCode ? (rowDefs.find((r) => r.code === targetCode)?.label ?? targetCode) : "";
    const zeroRow = (code: string, label: string): ScorecardRow => ({
      code,
      label,
      revenueBudget: 0,
      revenueActual: 0,
      revenueAchievement: null,
      collectionBudget: 0,
      collectionActual: 0,
      collectionAchievement: null,
      directCost: 0,
      apportionedCost: 0,
      financeCost: 0,
      osbRevenue: 0,
      cost: 0,
      contributionRevenue: 0,
      revenueContribution: 0,
      revenueContributionShare: null,
      collectionContribution: 0,
      collectionContributionShare: null,
      ageingBuckets: [0, 0, 0, 0, 0, 0],
      ageingTotal: 0,
      ageingDays: null,
      ratings: {
        revenue: 0,
        collection: 0,
        netRevContrib: 0,
        netCollContrib: 0,
        ageing: null,
        mgmt: MGMT_APPRAISAL_DEFAULT,
      },
      composite: 0,
    });

    // What every card below actually renders as its rows: one per vertical
    // normally, or - when trend is not null - one per month of the single
    // vertical on screen. A month the trend has no data for still gets its
    // own zero row, so a quiet month reads as quiet rather than disappearing
    // from the table.
    const rowSource: { label: string; row: ScorecardRow }[] = trend
      ? monthsInView.map((m, i) => ({
          label: m.label,
          row: trend[i].rows.find((r) => r.code === targetCode) ?? zeroRow(targetCode!, targetLabel),
        }))
      : shown.map((r) => ({ label: r.label, row: r }));
    const firstColHead = trend ? "Month" : "Vertical";

    const weightRow = [
      ["Revenue vs budget", WEIGHTS.revenue],
      ["Collection vs budget", WEIGHTS.collection],
      ["Net revenue contribution", WEIGHTS.netRevContrib],
      ["Net collection contribution", WEIGHTS.netCollContrib],
      ["Receivables ageing", WEIGHTS.ageing],
      ["Management appraisal", WEIGHTS.mgmt],
    ] as const;

    const compositeTone = (v: number) =>
      v >= 3
        ? "bg-positive-tint text-positive"
        : v >= 2
          ? "bg-caution-tint text-caution"
          : "bg-negative-tint text-negative";

    /** Mild per-cell tint for a 0–4 rating. */
    const rateTone = (v: number | null) =>
      v === null
        ? "text-ink-faint"
        : v >= 3
          ? "bg-positive-tint text-positive"
          : v === 2
            ? "bg-caution-tint text-caution"
            : "bg-negative-tint text-negative";

    const Pill = ({ v }: { v: number | null }) => (
      <span
        className={clsx(
          "inline-block min-w-[26px] rounded-md px-1.5 py-0.5 text-center text-[12.5px] font-semibold num",
          rateTone(v),
        )}
      >
        {v ?? "–"}
      </span>
    );

    const th = "px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-muted";
    const td = "px-3 py-2.5 text-[12.5px]";
    const num = "px-3 py-2.5 text-right text-[12.5px] num";

    // ---- card totals ----
    // Always the whole firm, even on a slice's own scorecard: the footer is
    // the benchmark the team lead is read against, not a sum of what is shown.
    const rows = data.rows;
    const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + f(r), 0);

    // What is actually on screen - one row per vertical normally, or one row
    // per month when trended to a single vertical - summed/averaged on its
    // own, for "this vertical's own total", separate from the firm total.
    const ownRows = rowSource.map((r) => r.row);
    const ownSum = (f: (r: ScorecardRow) => number) => ownRows.reduce((s, r) => s + f(r), 0);
    const avg = (f: (r: ScorecardRow) => number) => (ownRows.length ? ownSum(f) / ownRows.length : 0);
    const pctOf = (part: number, total: number) => (total > 0 ? percent((part / total) * 100, 1) : "–");

    const revBudTot = sum((r) => r.revenueBudget);
    // Lines the scorecard does not rate (DSC and support, what is booked to no vertical) are at the
    // foot of the revenue and collection cards on the all-verticals view, so the totals are the Overview's.
    const unratedLines = !trend && !singleVertical && !isSlice ? data.unrated : [];
    const unratedRev = unratedLines.reduce((s, u) => s + u.revenueActual, 0);
    const unratedCol = unratedLines.reduce((s, u) => s + u.collectionActual, 0);
    const revActTot = sum((r) => r.revenueActual) + unratedRev;
    const collBudTot = sum((r) => r.collectionBudget);
    const collActTot = sum((r) => r.collectionActual) + unratedCol;
    const directCostTot = sum((r) => r.directCost);
    const apportCostTot = sum((r) => r.apportionedCost);
    const financeCostTot = sum((r) => r.financeCost);
    // DSC and support is a line of the contribution cards only (its revenue is in the P&L; its
    // cost is in Common's pool) - on the all-verticals view, not a trend, a single vertical or a slice.
    const dscRow = !trend && !singleVertical && !isSlice ? data.dsc : null;
    const cSum = (f: (r: ScorecardRow) => number) => sum(f) + (dscRow ? f(dscRow) : 0);
    const cRevTot = cSum((r) => r.contributionRevenue);
    const cOsbTot = cSum((r) => r.osbRevenue);
    const cDirectTot = cSum((r) => r.directCost);
    const cApportTot = cSum((r) => r.apportionedCost);
    const cFinanceTot = cSum((r) => r.financeCost);
    const cContribTot = cSum((r) => r.revenueContribution);
    const contribRevTot = cRevTot;
    const revContribTot = cContribTot;

    const vertRevBudTot = ownSum((r) => r.revenueBudget);
    const vertRevActTot = ownSum((r) => r.revenueActual);
    const vertCollBudTot = ownSum((r) => r.collectionBudget);
    const vertCollActTot = ownSum((r) => r.collectionActual);
    const vertDirectCostTot = ownSum((r) => r.directCost);
    const vertApportCostTot = ownSum((r) => r.apportionedCost);
    const vertFinanceCostTot = ownSum((r) => r.financeCost);
    // Finance cost and out-of-books billing have a column only where a vertical has some -
    // elsewhere it would be a column of dashes.
    const showFinance = cSum((r) => Math.abs(r.financeCost)) > 0;
    const showOsb = cSum((r) => Math.abs(r.osbRevenue)) > 0;
    /** inserts the finance-cost cell after "Apportioned cost" (the fourth), when the column is shown */
    const withFinance = (cells: string[], finance: string): string[] =>
      showFinance ? [...cells.slice(0, 4), finance, ...cells.slice(4)] : cells;
    const vertContribRevTot = ownSum((r) => r.contributionRevenue);
    const vertOsbTot = ownSum((r) => r.osbRevenue);
    const vertRevContribTot = ownSum((r) => r.revenueContribution);
    /**
     * The Net revenue contribution card's row, in its columns: the vertical, its ledger revenue,
     * its out-of-books billing (when any vertical has some), direct cost, apportioned cost, its
     * finance cost (when any has some), contribution and share. `six` is the label, revenue,
     * direct, apportioned, contribution and share cells.
     */
    const contribCells = (six: string[], osb: string, finance: string): string[] => [
      six[0],
      six[1],
      ...(showOsb ? [osb] : []),
      six[2],
      six[3],
      ...(showFinance ? [finance] : []),
      six[4],
      six[5],
    ];
    const collContribTot =
      sum((r) => r.collectionContribution) + unratedLines.reduce((t, u) => t + u.collectionContribution, 0);
    const vertCollContribTot = ownSum((r) => r.collectionContribution);
    const ageBucketTot = [0, 1, 2, 3, 4, 5].map(
      (i) => sum((r) => r.ageingBuckets[i] ?? 0) + unratedLines.reduce((t, u) => t + (u.ageingBuckets[i] ?? 0), 0),
    );
    const ageGrandTot = ageBucketTot.reduce((s, b) => s + b, 0);
    const ageBlendedDays =
      ageGrandTot > 0
        ? (sum((r) => (r.ageingDays ?? 0) * r.ageingTotal) +
            unratedLines.reduce((t, u) => t + (u.ageingDays ?? 0) * u.ageingTotal, 0)) /
          ageGrandTot
        : null;

    // The ageing snapshot is a single point in time, not a monthly figure -
    // every month of a trend reads it identically, so repeating it per month
    // is just noise. Only the most recently reached month is shown.
    const ageingRowSource = trend ? rowSource.slice(-1) : rowSource;

    return (
      <>
        <PageHeader
          title="Vertical Performance Scorecard"
          subtitle={`${fyLabel(fy)} · ${data.window.label}${!month && cumulative && q > 1 ? " (cumulative)" : ""}${
            ledgerAsOfLabel(writtenTo) ? ` · ${ledgerAsOfLabel(writtenTo)}` : ""
          }`}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <DownloadExcel
                href={`/api/export?${new URLSearchParams({
                  kind: "scorecard",
                  fy: String(fy),
                  q: String(q),
                  basis: cumulative ? "cumulative" : "quarter",
                  ...(month ? { m: month } : {}),
                }).toString()}`}
                label="Download workings (Excel, Rs)"
              />
            <ScorecardControls
              financialYears={availableYears}
              currentFy={fy}
              currentQuarter={q}
              currentMonth={month}
              cumulative={cumulative}
              months={months}
              reachedQuarter={latestQuarter}
              writtenTo={writtenTo}
              params={params}
              verticalOptions={isSlice ? [] : rowDefs.map((r) => ({ code: r.code, label: r.label }))}
              currentVertical={pickedCode}
              currentScale={scale}
              alwaysShowMonths={singleVertical}
            />
            </div>
          }
        />

        <div className="space-y-4">
          {isSlice && (
            <Notice tone="info" title="Your vertical only">
              {shown.length > 0
                ? `Every card below is narrowed to your vertical${trend ? ", one row per month" : ""}; the footer row is the whole group, as a benchmark.`
                : "Your vertical is not rated on the partners’ scorecard this quarter — it carries no budget or activity in the period, or is not a rated line. The footer rows below are the whole group."}
            </Notice>
          )}

          {pickedCode && (
            <Notice tone="info" title={`Reading as ${rowDefs.find((r) => r.code === pickedCode)?.label}`}>
              {shown.length > 0
                ? `Every card below is narrowed to this vertical${trend ? ", one row per month" : ""}, the same view its team lead sees; the footer row is the whole group, as a benchmark.`
                : "This vertical is not rated on the partners’ scorecard this period — it carries no budget or activity, or is not a rated line. The footer rows below are the whole group."}
            </Notice>
          )}

          <Card padded={false}>
            <div className="p-4 sm:p-5">
              <CardTitle hint="composite = weighted average of the six metrics">Weightage</CardTitle>
              <div className="flex flex-wrap gap-2">
                {weightRow.map(([label, w]) => (
                  <span
                    key={label}
                    className="rounded-md border border-line bg-surface-sunk/40 px-2.5 py-1 text-[11.5px] text-ink-muted"
                  >
                    {label} <span className="font-semibold text-ink">{percent(w * 100, 0)}</span>
                  </span>
                ))}
              </div>
            </div>
          </Card>

          <RatingScaleCard />

          {/* ---------- Ratings summary ---------- */}
          <Card padded={false} className="border-t-2 border-navy">
            <div className="p-4 sm:p-5">
              <CardTitle hint="each metric 0–4 · composite 0–4">Ratings summary</CardTitle>
            </div>
            <div className="table-frame" data-export-covered>
              <table className="w-full min-w-[720px] border-t border-line">
                <thead>
                  <tr className="border-b border-line bg-surface-sunk/40">
                    <th className={th}>#</th>
                    <th className={th}>{trend ? "Month" : "Team Lead / Vertical"}</th>
                    <th className={clsx(th, "text-center")}>Revenue</th>
                    <th className={clsx(th, "text-center")}>Collection</th>
                    <th className={clsx(th, "text-center")}>Net rev. contrib.</th>
                    <th className={clsx(th, "text-center")}>Net coll. contrib.</th>
                    <th className={clsx(th, "text-center")}>Ageing</th>
                    <th className={clsx(th, "text-center")}>Mgmt</th>
                    <th className={clsx(th, "text-center")}>Composite</th>
                  </tr>
                </thead>
                <tbody>
                  {rowSource.map(({ label, row }, i) => (
                    <tr key={label} className="border-b border-line/70 odd:bg-surface-sunk/20">
                      <td className={clsx(td, "text-ink-muted")}>{i + 1}</td>
                      <td className={clsx(td, "font-medium text-ink")}>{label}</td>
                      <td className="px-3 py-2 text-center"><Pill v={row.ratings.revenue} /></td>
                      <td className="px-3 py-2 text-center"><Pill v={row.ratings.collection} /></td>
                      <td className="px-3 py-2 text-center"><Pill v={row.ratings.netRevContrib} /></td>
                      <td className="px-3 py-2 text-center"><Pill v={row.ratings.netCollContrib} /></td>
                      <td className="px-3 py-2 text-center"><Pill v={row.ratings.ageing} /></td>
                      <td className="px-3 py-2 text-center"><Pill v={row.ratings.mgmt} /></td>
                      <td className="px-3 py-2.5 text-center">
                        <span
                          className={clsx(
                            "inline-block rounded-md px-2 py-0.5 text-[12.5px] font-semibold num",
                            compositeTone(row.composite),
                          )}
                        >
                          {row.composite.toFixed(2)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-line-strong bg-surface-sunk/50 font-semibold">
                    <td className={td} />
                    <td className={clsx(td, "text-ink")}>Average</td>
                    <td className={clsx(num, "text-center")}>{avg((r) => r.ratings.revenue).toFixed(1)}</td>
                    <td className={clsx(num, "text-center")}>{avg((r) => r.ratings.collection).toFixed(1)}</td>
                    <td className={clsx(num, "text-center")}>{avg((r) => r.ratings.netRevContrib).toFixed(1)}</td>
                    <td className={clsx(num, "text-center")}>{avg((r) => r.ratings.netCollContrib).toFixed(1)}</td>
                    <td className={clsx(num, "text-center")}>{avg((r) => r.ratings.ageing ?? 0).toFixed(1)}</td>
                    <td className={clsx(num, "text-center")}>{avg((r) => r.ratings.mgmt).toFixed(1)}</td>
                    <td className={clsx(num, "text-center")}>{avg((r) => r.composite).toFixed(2)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </Card>

          {/* ---------- Workings ---------- */}
          <WorkingCard
            title="Revenue — budget vs actual"
            hint={unitHint}
            accent="border-navy"
            head={[firstColHead, "Period budget", "Actual", "Achievement", "Rating"]}
            rows={[
              ...rowSource.map(({ label, row }) => ({
                cells: [
                  label,
                  fig(row.revenueBudget),
                  fig(row.revenueActual),
                  row.revenueAchievement === null ? "–" : percent(row.revenueAchievement * 100, 1),
                ],
                rating: row.ratings.revenue as number | null,
              })),
              ...unratedLines
                .filter((u) => Math.abs(u.revenueActual) >= 0.5)
                .map((u) => ({
                  cells: [u.label, "–", fig(u.revenueActual), "–"],
                  rating: null as number | null,
                })),
            ]}
            subFoot={
              singleVertical
                ? [
                    [
                      "Vertical total",
                      fig(vertRevBudTot),
                      fig(vertRevActTot),
                      pctOf(vertRevActTot, vertRevBudTot),
                      "",
                    ],
                    [
                      "% of group total",
                      pctOf(vertRevBudTot, revBudTot),
                      pctOf(vertRevActTot, revActTot),
                      "–",
                      "",
                    ],
                  ]
                : undefined
            }
            foot={[
              singleVertical ? "Group total" : "Total",
              fig(revBudTot),
              fig(revActTot),
              revBudTot > 0 ? percent((revActTot / revBudTot) * 100, 1) : "–",
              "",
            ]}
          />
          <WorkingCard
            title="Collection — budget vs actual"
            hint={unitHint}
            accent="border-navy"
            head={[firstColHead, "Period budget", "Actual", "Achievement", "Rating"]}
            rows={[
              ...rowSource.map(({ label, row }) => ({
                cells: [
                  label,
                  fig(row.collectionBudget),
                  fig(row.collectionActual),
                  row.collectionAchievement === null ? "–" : percent(row.collectionAchievement * 100, 1),
                ],
                rating: row.ratings.collection as number | null,
              })),
              ...unratedLines
                .filter((u) => Math.abs(u.collectionActual) >= 0.5)
                .map((u) => ({
                  cells: [u.label, "–", fig(u.collectionActual), "–"],
                  rating: null as number | null,
                })),
            ]}
            subFoot={
              singleVertical
                ? [
                    [
                      "Vertical total",
                      fig(vertCollBudTot),
                      fig(vertCollActTot),
                      pctOf(vertCollActTot, vertCollBudTot),
                      "",
                    ],
                    [
                      "% of group total",
                      pctOf(vertCollBudTot, collBudTot),
                      pctOf(vertCollActTot, collActTot),
                      "–",
                      "",
                    ],
                  ]
                : undefined
            }
            foot={[
              singleVertical ? "Group total" : "Total",
              fig(collBudTot),
              fig(collActTot),
              collBudTot > 0 ? percent((collActTot / collBudTot) * 100, 1) : "–",
              "",
            ]}
          />
          <WorkingCard
            title="Net revenue contribution"
            hint={unitHint}
            accent="border-positive"
            head={[
              ...contribCells(
                [firstColHead, "Revenue", "Direct cost", "Apportioned cost", "Contribution", "% of total"],
                "OSB revenue",
                "Finance cost",
              ),
              "Rating",
            ]}
            rows={[
              ...rowSource.map(({ label, row }) => ({
                cells: contribCells(
                  [
                    label,
                    fig(row.contributionRevenue),
                    fig(row.directCost),
                    fig(row.apportionedCost),
                    fig(row.revenueContribution),
                    row.revenueContributionShare === null ? "–" : percent(row.revenueContributionShare * 100, 1),
                  ],
                  row.osbRevenue ? fig(row.osbRevenue) : "–",
                  row.financeCost ? fig(row.financeCost) : "–",
                ),
                rating: row.ratings.netRevContrib as number | null,
              })),
              ...(dscRow
                ? [
                    {
                      cells: contribCells(
                        [
                          dscRow.label,
                          fig(dscRow.contributionRevenue),
                          fig(dscRow.directCost),
                          fig(dscRow.apportionedCost),
                          fig(dscRow.revenueContribution),
                          dscRow.revenueContributionShare === null ? "–" : percent(dscRow.revenueContributionShare * 100, 1),
                        ],
                        dscRow.osbRevenue ? fig(dscRow.osbRevenue) : "–",
                        dscRow.financeCost ? fig(dscRow.financeCost) : "–",
                      ),
                      rating: null as number | null,
                    },
                  ]
                : []),
            ]}
            subFoot={
              singleVertical
                ? [
                    [
                      ...contribCells(
                        [
                          "Vertical total",
                          fig(vertContribRevTot),
                          fig(vertDirectCostTot),
                          fig(vertApportCostTot),
                          fig(vertRevContribTot),
                          pctOf(vertRevContribTot, revContribTot),
                        ],
                        fig(vertOsbTot),
                        fig(vertFinanceCostTot),
                      ),
                      "",
                    ],
                    [
                      ...contribCells(
                        [
                          "% of group total",
                          pctOf(vertContribRevTot, cRevTot),
                          pctOf(vertDirectCostTot, cDirectTot),
                          pctOf(vertApportCostTot, cApportTot),
                          pctOf(vertRevContribTot, revContribTot),
                          "–",
                        ],
                        pctOf(vertOsbTot, cOsbTot),
                        pctOf(vertFinanceCostTot, cFinanceTot),
                      ),
                      "",
                    ],
                  ]
                : undefined
            }
            foot={[
              ...contribCells(
                [
                  singleVertical ? "Group total" : "Total",
                  fig(cRevTot),
                  fig(cDirectTot),
                  fig(cApportTot),
                  fig(cContribTot),
                  percent(100, 0),
                ],
                fig(cOsbTot),
                fig(cFinanceTot),
              ),
              "",
            ]}
            note={
              singleVertical || trend ? undefined : (
                <>
                  Contribution = ledger revenue and out-of-books billing, less direct, apportioned and finance
                  cost. DSC and support is a line of its own — its revenue is in the P&amp;L, its cost is in
                  Common&rsquo;s pool. Common&rsquo;s direct cost carries the net reimbursable cost (RE − RI) and
                  anything booked to no vertical, so the total is the P&amp;L&rsquo;s profit before tax.
                  {Math.abs(data.unreconciled) >= 1 && (
                    <>
                      {" "}
                      <span className="font-medium text-negative">
                        {fig(data.unreconciled)} of the P&amp;L is on no row — see Settings → Data checks.
                      </span>
                    </>
                  )}
                </>
              )
            }
          />
          <WorkingCard
            title="Net collection contribution"
            hint={unitHint}
            accent="border-positive"
            head={withFinance(
              [
                firstColHead,
                "Collection",
                "Direct cost",
                "Apportioned cost",
                "Contribution",
                "% of total",
                "Rating",
              ],
              "Finance cost",
            )}
            rows={[
              ...rowSource.map(({ label, row }) => ({
                cells: withFinance(
                  [
                    label,
                    fig(row.collectionActual),
                    fig(row.directCost),
                    fig(row.apportionedCost),
                    fig(row.collectionContribution),
                    row.collectionContributionShare === null ? "–" : percent(row.collectionContributionShare * 100, 1),
                  ],
                  row.financeCost ? fig(row.financeCost) : "–",
                ),
                rating: row.ratings.netCollContrib as number | null,
              })),
              // DSC and support, and what is booked to no vertical: not rated, but in the total
              ...unratedLines.map((u) => ({
                cells: withFinance(
                  [
                    u.label,
                    fig(u.collectionActual),
                    "–",
                    "–",
                    fig(u.collectionContribution),
                    u.collectionContributionShare === null ? "–" : percent(u.collectionContributionShare * 100, 1),
                  ],
                  u.code === "DSC" && dscRow?.financeCost ? fig(dscRow.financeCost) : "–",
                ),
                rating: null as number | null,
              })),
            ]}
            subFoot={
              singleVertical
                ? [
                    withFinance(
                      [
                        "Vertical total",
                        fig(vertCollActTot),
                        fig(vertDirectCostTot),
                        fig(vertApportCostTot),
                        fig(vertCollContribTot),
                        pctOf(vertCollContribTot, collContribTot),
                        "",
                      ],
                      fig(vertFinanceCostTot),
                    ),
                    withFinance(
                      [
                        "% of group total",
                        pctOf(vertCollActTot, collActTot),
                        pctOf(vertDirectCostTot, cDirectTot),
                        pctOf(vertApportCostTot, cApportTot),
                        pctOf(vertCollContribTot, collContribTot),
                        "–",
                        "",
                      ],
                      pctOf(vertFinanceCostTot, cFinanceTot),
                    ),
                  ]
                : undefined
            }
            foot={withFinance(
              [
                singleVertical ? "Group total" : "Total",
                fig(collActTot),
                fig(cDirectTot),
                fig(cApportTot),
                fig(collContribTot),
                percent(100, 0),
                "",
              ],
              fig(cFinanceTot),
            )}
          />
          <WorkingCard
            title={`Receivables ageing${data.arAsOf ? ` — as at ${data.arAsOf}` : ""}`}
            hint={unitHint}
            accent="border-caution"
            head={[firstColHead, ...BUCKET_LABELS, "Total", "Wtd avg days", "Rating"]}
            rows={[
              ...ageingRowSource.map(({ label, row }) => ({
                cells: [
                  label,
                  ...row.ageingBuckets.map((b) => (b ? fig(b) : "–")),
                  fig(row.ageingTotal),
                  row.ageingDays === null ? "–" : row.ageingDays.toFixed(0),
                ],
                rating: row.ratings.ageing as number | null,
              })),
              ...unratedLines
                .filter((u) => Math.abs(u.ageingTotal) >= 0.5)
                .map((u) => ({
                  cells: [
                    u.label,
                    ...u.ageingBuckets.map((b) => (b ? fig(b) : "–")),
                    fig(u.ageingTotal),
                    u.ageingDays === null ? "–" : u.ageingDays.toFixed(0),
                  ],
                  rating: null as number | null,
                })),
            ]}
            subFoot={
              singleVertical && ageingRowSource[0]
                ? [
                    [
                      "% of group total",
                      ...ageingRowSource[0].row.ageingBuckets.map((b, i) => pctOf(b, ageBucketTot[i] ?? 0)),
                      pctOf(ageingRowSource[0].row.ageingTotal, ageGrandTot),
                      "–",
                      "",
                    ],
                  ]
                : undefined
            }
            foot={[
              singleVertical ? "Group total" : "Total",
              ...ageBucketTot.map((b) => (b ? fig(b) : "–")),
              fig(ageGrandTot),
              ageBlendedDays === null ? "–" : ageBlendedDays.toFixed(0),
              "",
            ]}
          />

          <Notice tone="info" title="How to read this">
            <ul className="ml-4 list-disc space-y-1">
              <li>
                Every metric is scored 0–4 on the workbook&rsquo;s bands; the composite is their
                weighted average (weights above).
              </li>
              <li>
                {data.revisedBudgetSource ? (
                  <>
                    Budgets are the {data.revisedBudgetSource}: each vertical&rsquo;s quarterly
                    revenue budget, spread evenly over the quarter&rsquo;s three months, summed over
                    the {data.window.months} month{data.window.months === 1 ? "" : "s"} shown;
                    the collection budget is 108% of it (Akshayam: 104% &ndash; half of its revenue budget at 108%, the other half as it is). This applies to the scorecard only.
                  </>
                ) : (
                  <>Budgets are the annual figure × {data.window.months}/12.</>
                )}{" "}
                Revenue and collection actuals are the ledger&rsquo;s, net of credit notes. DSC and support, and
                what is booked to no vertical (receipts with no invoice, for one), are lines of their own at the
                foot of the revenue, collection, contribution and ageing cards — not rated, but in the totals, so
                every total is the Overview&rsquo;s. Cost is shown in parts —
                the vertical&rsquo;s own directly-tagged cost, and its apportioned share of
                Common&rsquo;s cost (with DSC&rsquo;s and HRCM&rsquo;s), spread on head count, and of
                ACC&rsquo;s cost, spread equally over every vertical but DLR, exactly as in the
                P&amp;L&rsquo;s cost apportionment card, so the two always agree. Raja&rsquo;s AIF takes its
                share like the others, and GIFT carries its own cost only. Each vertical carries its own
                finance cost. Contribution is struck after all
                of them, and out-of-books billing is added to it, so the total is the P&amp;L&rsquo;s profit
                before tax. Common&rsquo;s direct cost carries the net reimbursable cost (RE − RI) and anything
                booked to no vertical.
              </li>
              <li>
                Reimbursement income and expense are not in any vertical&rsquo;s own cost or in the common pool
                — a client cost recovered from the client is a pass-through. Their net (RE − RI) is on Common&rsquo;s
                direct cost, so the cards add up to the P&amp;L.
              </li>
              <li>
                Management appraisal is fixed at {MGMT_APPRAISAL_DEFAULT} for every vertical — it
                is a manual input with no editable store yet.
              </li>
              <li>The VPP payout calculation runs off HR offer-letter data and is not shown here.</li>
            </ul>
          </Notice>
        </div>
      </>
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not reach the database.";
    return <SetupRequired message={message} />;
  }
}

function ratePill(v: number | null) {
  const tone =
    v === null
      ? "text-ink-faint"
      : v >= 3
        ? "bg-positive-tint text-positive"
        : v === 2
          ? "bg-caution-tint text-caution"
          : "bg-negative-tint text-negative";
  return (
    <span
      className={clsx(
        "inline-block min-w-[24px] rounded px-1.5 py-0.5 text-center text-[12px] font-semibold num",
        tone,
      )}
    >
      {v ?? "–"}
    </span>
  );
}

function WorkingCard({
  title,
  hint,
  accent,
  head,
  rows,
  subFoot,
  foot,
  note,
  extra,
}: {
  title: string;
  /** the unit the figures are in, shown beside the title */
  hint?: string;
  /** border-* colour token for the card's top accent */
  accent: string;
  head: string[];
  rows: { cells: (string | number)[]; rating: number | null }[];
  /** extra, lighter total rows shown above the main foot row - e.g. one vertical's own total and its share of the firm */
  subFoot?: (string | number)[][];
  foot?: (string | number)[];
  /** an explanatory line shown under the table */
  note?: ReactNode;
  /** a block shown under the note - the reconciliation to the P&L */
  extra?: ReactNode;
}) {
  return (
    <Card padded={false} className={clsx("border-t-2", accent)}>
      <div className="p-4 sm:p-5">
        <CardTitle hint={hint}>{title}</CardTitle>
      </div>
      <div className="table-frame" data-export-covered>
        <table className="w-full min-w-[640px] border-t border-line">
          <thead>
            <tr className="border-b border-line bg-surface-sunk/40">
              {head.map((h, i) => (
                <th
                  key={h}
                  className={clsx(
                    "px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-ink-muted",
                    i === 0 ? "text-left" : i === head.length - 1 ? "text-center" : "text-right",
                  )}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ cells, rating }, ri) => (
              <tr key={ri} className="border-b border-line/70 odd:bg-surface-sunk/20">
                {cells.map((c, ci) => (
                  <td
                    key={ci}
                    className={clsx(
                      "px-3 py-2 text-[12.5px]",
                      ci === 0 ? "font-medium text-ink" : "text-right num text-ink-muted",
                    )}
                  >
                    {c}
                  </td>
                ))}
                <td className="px-3 py-2 text-center">{ratePill(rating)}</td>
              </tr>
            ))}
          </tbody>
          {(subFoot || foot) && (
            <tfoot>
              {subFoot?.map((cells, ri) => (
                <tr
                  key={`sub-${ri}`}
                  className={clsx(
                    "border-t border-line bg-surface-sunk/25",
                    ri === 0 ? "font-semibold text-ink" : "text-ink-muted",
                  )}
                >
                  {cells.map((c, ci) => (
                    <td
                      key={ci}
                      className={clsx(
                        "px-3 py-2 text-[12px]",
                        ci === 0 ? "text-left font-medium" : "text-right num",
                      )}
                    >
                      {c}
                    </td>
                  ))}
                </tr>
              ))}
              {foot && (
                <tr className="border-t-2 border-line-strong bg-surface-sunk/50 font-semibold text-ink">
                  {foot.map((c, ci) => (
                    <td
                      key={ci}
                      className={clsx(
                        "px-3 py-2.5 text-[12.5px]",
                        ci === 0 ? "text-left" : "text-right num",
                      )}
                    >
                      {c}
                    </td>
                  ))}
                </tr>
              )}
            </tfoot>
          )}
        </table>
      </div>
      {note && (
        <p className="border-t border-line px-4 py-3 text-[11.5px] leading-relaxed text-ink-muted sm:px-5">
          {note}
        </p>
      )}
      {extra}
    </Card>
  );
}
