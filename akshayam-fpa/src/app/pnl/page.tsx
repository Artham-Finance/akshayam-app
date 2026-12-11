import Link from "next/link";
import clsx from "clsx";
import { CommonSize } from "@/components/BvaTable";
import { LedgerReviewPanel } from "@/components/LedgerReviewPanel";
import { DataTable, type Column } from "@/components/DataTable";
import { PeriodControls } from "@/components/PeriodControls";
import { QuarterTabs } from "@/components/QuarterTabs";
import { SetupRequired } from "@/components/SetupRequired";
import { StatementTable, type ClientLine } from "@/components/StatementTable";
import { VerticalCostApportionmentTable } from "@/components/VerticalCostApportionmentTable";
import { VerticalCostApportionmentWideTable } from "@/components/VerticalCostApportionmentWideTable";
import {
  Card,
  CardTitle,
  EmptyState,
  Notice,
  PageHeader,
  DownloadExcel,
} from "@/components/ui";
import {
  countUnmappedAccounts,
  getAvailableFinancialYears,
  getEntity,
  getVerticals,
} from "@/lib/entity";
import { withParams } from "@/lib/href";
import { compactINR, dateLabel, money } from "@/lib/format";
import { fyMonths, type QuarterNo } from "@/lib/period";
import {
  getReportingPeriod,
  ledgerAsOfLabel,
  ledgerWrittenTo,
} from "@/lib/reporting-period";
import { buildBudgetVsActualPnl } from "@/lib/reports/budget-pnl";
import { buildLedgerReview } from "@/lib/reports/ledger-review";
import { buildRevenueTransferCard } from "@/lib/reports/revenue-transfer-card";
import { buildAccountEntries, type StatementEntry } from "@/lib/reports/statement-drill";
import {
  buildCumulativeCostApportionment,
  buildVerticalCostApportionment,
  costApportionmentKeyFor,
} from "@/lib/reports/vertical-cost-apportionment";
import { resolveScorecardScope } from "@/lib/reports/scorecard";
import { buildProfitAndLoss } from "@/lib/reports/statements";
import { can, requireEntityAccess, requireReportAccess } from "@/lib/auth/dal";

export const dynamic = "force-dynamic";

const REVENUE_TRANSFER_COLUMNS: Column[] = [
  { header: "Status" },
  { header: "Due date" },
  { header: "Invoice number" },
  { header: "Customer" },
  { header: "Salesperson" },
  { header: "Amount", numeric: true },
];

/** The two tabs of the page: the statement, and the ledger review that runs the scrutiny checklist. */
function PnlTabs({ active, hrefFor }: { active: "statement" | "ledger-review"; hrefFor: (view: string | null) => string }) {
  const tabs = [
    { id: "statement" as const, label: "Statement", href: hrefFor(null) },
    { id: "ledger-review" as const, label: "Ledger review", href: hrefFor("ledger-review") },
  ];
  return (
    <div className="mb-4 flex gap-1 border-b border-line" role="tablist">
      {tabs.map((t) => (
        <Link
          key={t.id}
          href={t.href}
          role="tab"
          aria-selected={active === t.id}
          className={clsx(
            "-mb-px border-b-2 px-3 py-2 text-[13px] font-medium",
            active === t.id ? "border-navy text-navy" : "border-transparent text-ink-muted hover:text-ink",
          )}
        >
          {t.label}
        </Link>
      ))}
    </div>
  );
}

export default async function ProfitAndLossPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireEntityAccess();
  await requireReportAccess("pnl");
  const params = await searchParams;

  try {
    const entity = await getEntity();
    const [verticals, availableYears, unmapped, canEditHeads] = await Promise.all([
      getVerticals(entity),
      getAvailableFinancialYears(entity.memberIds),
      countUnmappedAccounts(entity.memberIds),
      can("verticals.manage"),
    ]);

    if (availableYears.length === 0) {
      return (
        <>
          <PageHeader title="Profit & Loss" />
          <EmptyState
            title="No ledger data yet"
            href="/upload"
            cta="Upload the general ledger"
          >
            Upload the Zoho Books general ledger for the financial year and the
            monthly P&amp;L will be built from it. Every figure stays traceable
            back to the transactions behind it.
          </EmptyState>
        </>
      );
    }

    // The global reporting period from the header picker.
    const preview = await getReportingPeriod(entity, availableYears);
    const writtenTo = await ledgerWrittenTo(entity.memberIds, preview.fyStartYear);
    const period = await getReportingPeriod(entity, availableYears, writtenTo);
    const fy = period.fyStartYear;
    const window = { start: period.start, end: period.end };

    // A team lead signs in against a single-vertical slice; the P&L is then
    // their own vertical's, with a contribution card that ties to the scorecard.
    const scope = await resolveScorecardScope(entity);

    const tabHref = (view: string | null) => withParams("/pnl", params, { view, drill: null });

    // The ledger review: the scrutiny checklist run against the company's ledger. It is a whole-company
    // check (a vendor's bills do not follow a vertical), so the vertical picker is left out of it.
    if (params.view === "ledger-review") {
      const review =
        entity.verticalIds === null
          ? await buildLedgerReview({
              entity,
              fyStartYear: fy,
              periodMonths: period.periodMonths,
              periodLabel: period.label,
              writtenTo,
              periodEnd: period.end,
            })
          : null;
      return (
        <>
          <PageHeader
            title="Profit & Loss"
            subtitle={
              <>
                {period.label}
                {ledgerAsOfLabel(writtenTo) ? ` · ${ledgerAsOfLabel(writtenTo)}` : ""} · ledger scrutiny checklist run
                against the ledger
              </>
            }
            actions={
              <>
                <PeriodControls financialYears={[]} currentFy={0} verticals={[]} currentVerticalId={null} />
                {review && <DownloadExcel href="/api/export/ledger-review" />}
              </>
            }
          />
          <PnlTabs active="ledger-review" hrefFor={tabHref} />
          {review ? (
            <>
              <div className="mb-4">
                <Notice tone="info" title="Runs on the whole company's ledger">
                  The checklist is applied to {entity.name}&apos;s books for {period.label}, whatever vertical is picked on
                  the statement. A month the ledger has not yet reached stays &ldquo;not yet due&rdquo;; a rule that
                  needs a document or an outside figure is marked as a manual check, not guessed.
                </Notice>
              </div>
              <LedgerReviewPanel review={review} />
            </>
          ) : (
            <Notice tone="caution" title="Not available for a vertical slice">
              The ledger review checks a company&apos;s whole ledger. Switch to the company to run it.
            </Notice>
          )}
        </>
      );
    }

    const requestedVertical = Number(params.vertical);
    const verticalId = verticals.some((v) => v.id === requestedVertical)
      ? requestedVertical
      : null;
    const verticalName =
      verticals.find((v) => v.id === verticalId)?.name ?? null;

    const statement = await buildProfitAndLoss({
      entity,
      fyStartYear: fy,
      verticalId,
      window,
    });

    // Revenue passed on to RBJV: Akshayam's own card only, informational -
    // it carries no ledger entry of its own to fold into the statement
    // above.
    const revenueTransfer =
      entity.slug === "akshayam"
        ? await buildRevenueTransferCard({ entityId: entity.id, start: window.start, end: window.end })
        : null;

    /**
     * The two vertical-wise sections that used to live on Budget vs Actual.
     *
     * Common size belongs here because it is the P&L restated, not a
     * comparison against budget; apportionment belongs here because it is the
     * P&L by vertical once shared cost is charged out. Both are read after the
     * statement they are derived from.
     */
    const months = fyMonths(fy);
    // The apportionment card defaults to the last quarter the period touches.
    const reachedQuarter =
      period.periodMonths[period.periodMonths.length - 1]?.quarter ?? months[0].quarter;

    // The cumulative tab: the quarters from the first up to the one the period reaches, added up.
    const showCumulative = params.q === "cum" && reachedQuarter > 1;
    const requestedQuarter = /^q([1-4])$/.exec(String(params.q ?? ""));
    const quarter: QuarterNo = requestedQuarter
      ? (Number(requestedQuarter[1]) as QuarterNo)
      : reachedQuarter;

    // A month inside that quarter, when one is picked. Ignored if it is not
    // actually in the quarter, so a stale link cannot show a mismatched pair.
    const requestedMonth = typeof params.qm === "string" ? params.qm : null;
    const apportionMonth =
      months.find((m) => m.key === requestedMonth && m.quarter === quarter)?.key ?? null;

    const [bva, costApportionment] = await Promise.all([
      buildBudgetVsActualPnl({ entity, fyStartYear: fy, verticalId, window }),
      /**
       * Always struck across all six verticals, even when one is picked -
       * common cost is spread over the verticals that use it, so computing it
       * for one alone would hand that vertical the whole pool. The spread is
       * the company's; only the columns shown narrow, below, to whichever one
       * vertical the picker or a team lead's own slice narrows to.
       */
      showCumulative
        ? buildCumulativeCostApportionment({ entity, fyStartYear: fy, throughQuarter: reachedQuarter })
        : buildVerticalCostApportionment({ entity, fyStartYear: fy, quarter, month: apportionMonth }),
    ]);

    /**
     * The table, narrowed to the picked vertical - or, for a team lead, to
     * the one vertical their slice login is scoped to, with no picker needed
     * to say so. A vertical outside the six this card apportions to - Common,
     * ACC, HRCM, GIFT/AIF, DSC - resolves to nothing, and the table is left
     * out rather than shown empty.
     */
    const focusCode =
      verticals.find((v) => v.id === verticalId)?.code ?? (scope.isSlice ? (verticals[0]?.code ?? null) : null);
    const costFocusKey = costApportionmentKeyFor(focusCode);
    const narrowToFocus = verticalId !== null || scope.isSlice;
    const shownCostApportionment =
      !costApportionment || !narrowToFocus
        ? costApportionment
        : {
            ...costApportionment,
            verticals: costApportionment.verticals.filter((v) => v.key === costFocusKey),
          };

    // Whole-company view can have hundreds of postings per account across
    // verticals, so the drill-down below only runs once the view is narrowed
    // to one - either a vertical picked from the page, or a team lead's own
    // slice login, which is narrowed the same way without a picker to show it.
    const singleVerticalView = verticalId !== null || entity.verticalIds !== null;

    // The postings behind each account row - a second, unaggregated read of
    // the same accounts and window the statement above already summed, so
    // "Direct Costs" opening to "Consultancy Charges" can open again to the
    // bills that make it up.
    const entriesByAccount =
      singleVerticalView
        ? await buildAccountEntries({
            entity,
            accountIds: [
              ...new Set(
                statement.lines.map((l) => l.accountId).filter((id): id is number => id !== null),
              ),
            ],
            start: window.start,
            end: window.end,
            verticalId,
          })
        : new Map<number, StatementEntry[]>();

    const lines: ClientLine[] = statement.lines.map((line) => ({
      key: line.key,
      name: line.name,
      level: line.level,
      isSubtotal: line.isSubtotal,
      sign: line.sign,
      groupCode: line.groupCode,
      accountId: line.accountId,
      entries: line.accountId !== null ? entriesByAccount.get(line.accountId) : undefined,
      values: line.values,
    }));

    return (
      <>
        <PageHeader
          title="Profit & Loss"
          subtitle={
            <>
              {period.label}
              {verticalName
                ? ` · ${verticalName}`
                : scope.isSlice
                  ? ` · ${verticals.map((v) => v.name).join(" + ")}`
                  : " · All verticals"}
              {ledgerAsOfLabel(writtenTo) ? ` · ${ledgerAsOfLabel(writtenTo)}` : ""} · click
              a quarter heading to open its months
            </>
          }
          actions={
            <>
              <PeriodControls
                financialYears={[]}
                currentFy={0}
                verticals={
                  // A login for one vertical needs no picker; one for several (Raja's AIF and GIFT) does.
                  scope.isSlice && verticals.length < 2 ? [] : verticals.map((v) => ({ id: v.id, name: v.name }))
                }
                currentVerticalId={verticalId}
              />
              <DownloadExcel
                href={withParams("/api/export", params, {
                  kind: "pnl",
                  vertical: verticalId,
                  drill: null,
                })}
              />
            </>
          }
        />

        {entity.verticalIds === null && <PnlTabs active="statement" hrefFor={tabHref} />}

        <div className="space-y-4">
          {verticals.length === 0 &&
            (entity.isGroup ? (
              <Notice
                tone="info"
                title="Vertical-wise view not available on the group"
              >
                The two companies tag their ledgers with different schemes —
                RBJV by practice area, Akshayam by GIFT, Legal and Regulatory —
                so there is no vertical that means the same thing in both. The
                consolidated P&amp;L is therefore shown for the group as a
                whole; switch to a company for its own vertical split.
              </Notice>
            ) : (
              <Notice tone="info" title="Vertical-wise view not available">
                This ledger has no reporting tags, so the P&amp;L can only be
                shown for the company as a whole. Re-export the general ledger
                from Zoho with reporting tags included to unlock the vertical
                picker.
              </Notice>
            ))}

          {statement.hasUnmapped && (
            <Notice
              tone="negative"
              title={`${compactINR(statement.unmappedTotal)} of activity is missing from this statement`}
              action={
                <a
                  href="/settings/accounts"
                  className="whitespace-nowrap rounded-md border border-negative/30 px-2.5 py-1.5 text-[12px] font-medium hover:bg-negative/10"
                >
                  Assign accounts
                </a>
              }
            >
              Some accounts have no reporting line at all, so their amounts
              appear nowhere below. Assign them before using these figures.
            </Notice>
          )}

          {unmapped > 0 && (
            <Notice
              tone="caution"
              title={`${unmapped} account${unmapped === 1 ? "" : "s"} classified automatically`}
              action={
                <a
                  href="/settings/accounts"
                  className="whitespace-nowrap rounded-md border border-caution/30 px-2.5 py-1.5 text-[12px] font-medium hover:bg-caution/10"
                >
                  Review mapping
                </a>
              }
            >
              Their amounts <span className="font-medium">are included</span> in
              the figures below, but the reporting line was guessed rather than
              confirmed. Worth a look before this goes to the client.
            </Notice>
          )}

          <StatementTable
            months={statement.months}
            lines={lines}
            emphasise={["gross_profit", "ebitda", "pat"]}
            totalLabel={period.periodMonths.length < 12 ? period.shortLabel : undefined}
            initialShowDetail={singleVerticalView}
          />

          {revenueTransfer && revenueTransfer.rows.length > 0 && (
            <Card padded={false}>
              <div className="px-4 pt-4 sm:px-5">
                <CardTitle hint={`${revenueTransfer.rows.length} invoice(s) · ${money(revenueTransfer.total)}`}>
                  Revenue transferred to RBJV
                </CardTitle>
                <p className="-mt-1 mb-3 text-[11.5px] text-ink-muted">
                  Akshayam invoices, raised through GIFT, where a portion of the value is really
                  RBJV&apos;s own team&apos;s work. No ledger entry of its own, so it carries no
                  effect on the statement above — deducted instead from GIFT&apos;s revenue and
                  collection actuals on the Revenue and Collections tabs.
                </p>
              </div>
              <DataTable
                columns={REVENUE_TRANSFER_COLUMNS}
                rows={revenueTransfer.rows.map((r) => [
                  r.status ?? "—",
                  dateLabel(r.invoiceDate),
                  r.invoiceNumber,
                  r.customerName,
                  r.salesperson ?? "—",
                  money(r.amount),
                ])}
              />
            </Card>
          )}

          <Card padded={false}>
            <div className="px-4 pt-4 sm:px-5">
              <CardTitle hint="percentage of revenue">
                Common-size P&amp;L by month
              </CardTitle>
            </div>
            <CommonSize
              lines={bva.lines}
              months={bva.months}
              budgetColumn={bva.hasBudget}
            />
          </Card>

          {shownCostApportionment?.applicable && shownCostApportionment.verticals.length > 0 && (
            <Card padded={false}>
              <div className="flex flex-wrap items-start justify-between gap-3 px-4 pt-4 sm:px-5">
                <CardTitle hint={`${shownCostApportionment.label} · for VPP`}>
                  Vertical-wise P&amp;L, after cost apportionment
                </CardTitle>
                <div className="flex flex-wrap items-center gap-2">
                  <DownloadExcel
                    href="/api/export?kind=pnl-apportionment"
                    label="Download month-wise (Excel, both ways)"
                  />
                  <QuarterTabs
                    current={quarter}
                    currentMonth={apportionMonth}
                    reached={reachedQuarter}
                    months={months}
                    writtenTo={writtenTo}
                    hrefFor={(q, m) => withParams("/pnl", params, { q: `q${q}`, qm: m })}
                    cumulative={
                      reachedQuarter > 1
                        ? {
                            label: `Cumulative Q1–Q${reachedQuarter}`,
                            href: withParams("/pnl", params, { q: "cum", qm: null }),
                            active: showCumulative,
                          }
                        : undefined
                    }
                  />
                </div>
              </div>
              <VerticalCostApportionmentTable
                data={shownCostApportionment}
                canEditHeads={canEditHeads}
                compact={scope.isSlice}
              />
            </Card>
          )}

          {shownCostApportionment?.applicable && shownCostApportionment.verticals.length > 0 && (
            <Card padded={false}>
              <div className="px-4 pt-4 sm:px-5">
                <CardTitle hint={`${shownCostApportionment.label} · comparison only`}>
                  Vertical-wise P&amp;L, apportioned on company-wide head count
                </CardTitle>
              </div>
              <VerticalCostApportionmentWideTable
                data={shownCostApportionment}
                canEditHeads={canEditHeads}
                compact={scope.isSlice}
              />
            </Card>
          )}
        </div>
      </>
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Could not reach the database.";
    return <SetupRequired message={message} />;
  }
}
