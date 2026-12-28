import { CashStatementTable } from "@/components/CashStatementTable";
import { SetupRequired } from "@/components/SetupRequired";
import { Card, CardTitle, CompanyOnly, DownloadExcel, EmptyState, Notice, PageHeader } from "@/components/ui";
import { can, requireEntityAccess } from "@/lib/auth/dal";
import { getAvailableFinancialYears, getEntity } from "@/lib/entity";
import { dateLabel, money } from "@/lib/format";
import { cashBalances, computeTotals } from "@/lib/cash-statement-calc";
import { fyLabel } from "@/lib/period";
import { buildCashStatement } from "@/lib/reports/cash-statement";

export const dynamic = "force-dynamic";

/**
 * Cash statement, direct method: the year month by month, actual from the ledger's bank and cash
 * postings up to the last month posted, forecast after it. The forecast starts from the budget and
 * every cell of a company's statement can be keyed over; the group is the sum of its companies.
 */
export default async function CashStatementPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireEntityAccess();
  const params = await searchParams;

  try {
    const entity = await getEntity();
    if (entity.verticalIds) {
      return (
        <>
          <PageHeader title="Cash Flow Statement" />
          <CompanyOnly what="The cash flow statement" slice companies={entity.memberIds.length} />
        </>
      );
    }

    const years = await getAvailableFinancialYears(entity.memberIds);
    if (years.length === 0) {
      return (
        <>
          <PageHeader title="Cash Flow Statement" />
          <EmptyState title="No ledger data yet" href="/upload" cta="Upload the general ledger">
            The cash flow statement is built from the general ledger&rsquo;s postings to the bank and cash accounts.
          </EmptyState>
        </>
      );
    }
    const requested = Number(typeof params.fy === "string" ? params.fy : NaN);
    const fy = years.includes(requested) ? requested : years[0];

    const statement = await buildCashStatement({ entity, fyStartYear: fy });
    const editable = statement.editable && (await can("expenses.record"));
    const lastActual = statement.months.filter((m) => !m.forecast).at(-1);
    const firstForecast = statement.months.find((m) => m.forecast);
    const gap = statement.reconciliation?.gap ?? 0;
    const forecastMonths = statement.months.filter((m) => m.forecast);
    // The forecast opens on the closing cash of the last actual month.
    const actualKeys = statement.months.filter((m) => !m.forecast).map((m) => m.key);
    const actualTotals = computeTotals(statement.layout, statement.values, actualKeys).totals;
    const actualClosing = actualKeys.length
      ? cashBalances(statement.openingCash, actualTotals.net_change, actualKeys).closing[actualKeys[actualKeys.length - 1]]
      : statement.openingCash;

    return (
      <>
        <PageHeader
          title="Cash Flow Statement"
          subtitle={`${entity.name} · ${fyLabel(fy)} · direct method · ${
            lastActual
              ? `actual to ${lastActual.label}${statement.writtenTo ? ` (ledger posted through ${dateLabel(statement.writtenTo)})` : ""}`
              : "no actual month yet"
          }${firstForecast ? `, forecast ${firstForecast.label} onward` : ""}`}
          actions={<DownloadExcel href={`/api/export/cash-statement?fy=${fy}`} />}
        />

        <div className="space-y-4">
          {statement.reconciliation && Math.abs(gap) > 1 && (
            <Notice tone="negative" title="The actual closing cash does not tie to the bank accounts">
              The statement closes {lastActual?.label} at {money(Math.abs(statement.reconciliation.statement))}; the bank and cash
              accounts of the ledger show {money(Math.abs(statement.reconciliation.ledger))}, a difference of {money(Math.abs(gap))}.
            </Notice>
          )}

          {lastActual && Math.abs(statement.openingCash) < 1 && (
            <Notice
              tone="caution"
              title="No opening cash was found"
              action={
                <a
                  href="/upload"
                  className="whitespace-nowrap rounded-md border border-caution/30 px-2.5 py-1.5 text-[12px] font-medium hover:bg-caution/10"
                >
                  Upload trial balance
                </a>
              }
            >
              The bank accounts have no balance at the start of the year, so every closing balance below is only the year&rsquo;s
              cash movement and can read negative. Upload the previous year&rsquo;s closing trial balance, or check that the bank
              accounts are in the cash group of the chart of accounts.
            </Notice>
          )}

          {statement.balanceSheetCheck && statement.balanceSheetCheck.months.some((m) => Math.abs(m.gap) > 1) && (
            <Notice tone="negative" title="The closing cash does not match the Balance Sheet">
              <p>
                The Balance Sheet&rsquo;s cash is the figure this statement must close on, month by month. It does not in:
              </p>
              <ul className="ml-4 mt-1 list-disc">
                {statement.balanceSheetCheck.months
                  .filter((m) => Math.abs(m.gap) > 1)
                  .slice(0, 4)
                  .map((m) => (
                    <li key={m.key}>
                      {m.label}: statement {m.statement < 0 ? "-" : ""}
                      {money(Math.abs(m.statement))}, Balance Sheet {m.balanceSheet < 0 ? "-" : ""}
                      {money(Math.abs(m.balanceSheet))} (difference {money(Math.abs(m.gap))})
                    </li>
                  ))}
              </ul>
            </Notice>
          )}

          {entity.isGroup && (
            <Notice tone="info" title="The group is the sum of its companies">
              Key the forecast on RBJV and on Akshayam; the group adds them up. Money moving between the two companies sits on the
              inter-company line and nets out.
            </Notice>
          )}

          <Notice tone="info" title="How to read this">
            <ul className="ml-4 list-disc space-y-1">
              <li>
                <strong>Actual</strong> months are the ledger&rsquo;s postings to the bank and cash accounts, grouped by what the
                other side of each entry is. Every posting is taken, so the closing cash ties to the bank accounts. Receipts from
                customers is the bank’s total, shown by vertical as the Collections tab has it (fee receipts, month by month, the same figures), with the reimbursement recoveries and the balance (advances, receipts not yet allocated, timing) on their own lines (open the line). A refund paid back to a customer is taken off the collection of the customer&rsquo;s vertical (the one on the entry, else the one its receipts went to), so that vertical can read lower than the Collections tab in the month of the refund.
              </li>
              <li>
                Payments are by head of expense. A payment of an expense (electricity, say) is that head. Office rent is what is paid to the office’s two landlords (Sethupathy and Sangeetha); rent paid to anyone else is Other rent, under All other expenses. A payment to a vendor is applied to its bill: the bill that booked the expense (its own number, else the payee’s oldest bills still open) is found, and the payment is taken to that bill’s head of expense, in the amount the bank paid. What no bill can take is other payments. The Excel download lists every payment and the bills it was applied to (the Bill payments sheet). Payments to the partners (salary, drawings, variable pay) are found from the bills booked to the partners’ current accounts and shown on their own line under financing. The five largest other heads have a line each; the rest are in all other expenses.
              </li>
              {statement.vendorList ? (
                <li>
                  <strong>Heads of expense are those of the vendor list</strong> (Upload tab → Vendor list). A payment to a vendor in the
                  list goes to the vendor&rsquo;s head, whatever else the entry shows; a payment to a credit card is traced to the bills booked for
                  it and takes their heads; a vendor not in the list takes the head of its bills. Open a head (▸) to see the parties paid under it, largest
                  first, and close it again; the Payments by party sheet of the Excel has them all. Loans and asset purchases are under financing and
                  investing, as the list says.
                </li>
              ) : (
                <li>
                  No vendor list has been uploaded, so the heads are the ledger&rsquo;s own. Upload the vendor list (Upload tab) to take the heads from
                  it and see the parties under each head.
                </li>
              )}
              <li>
                <strong>Forecast</strong> months start from the budget: collections at 108% of the revised revenue budget (Akshayam 104%: half at 108%, half as it is), by
                vertical; each group of expense (team cost, direct cost, overheads) from the budgeted P&amp;L, shared over its heads
                by what the year has spent on each. Statutory payments (TDS, GST, advance tax, professional tax, PF/ESI) and the
                other lines start at nil.{" "}
                {editable
                  ? "Every forecast cell is editable: type a figure and leave the cell to save it; empty it to bring the budget back. A keyed cell is shaded."
                  : entity.isGroup
                    ? "The group's figures cannot be keyed here."
                    : "You can read the forecast; changing it needs a contributor login."}
              </li>
              <li>
                A payment line shows the amount paid, as a positive figure, and is taken away in the totals. Common cost
                apportionment is an allocation, not a payment, and is left out.
              </li>
            </ul>
          </Notice>

          <Card padded={false}>
            <div className="p-4 sm:p-5">
              <CardTitle hint={lastActual ? `actual to ${lastActual.label}` : "no month posted yet"}>
                Actual — {statement.months[0].label} to {statement.months[statement.months.length - 1].label}
              </CardTitle>
            </div>
            <CashStatementTable
              mode="actual"
              fy={fy}
              months={statement.months}
              layout={statement.layout}
              values={statement.values}
              defaults={statement.defaults}
              edited={statement.edited}
              openingCash={statement.openingCash}
              editable={false}
              parties={statement.parties}
            />
          </Card>

          {forecastMonths.length > 0 && (
            <Card padded={false}>
              <div className="p-4 sm:p-5">
                <CardTitle hint={`opens on ${lastActual ? lastActual.label : "the opening"} closing cash of ${money(Math.abs(actualClosing))}${actualClosing < 0 ? " (negative)" : ""}`}>
                  Cash forecast — {forecastMonths[0].label} to {forecastMonths[forecastMonths.length - 1].label}
                </CardTitle>
              </div>
              <CashStatementTable
                mode="forecast"
                fy={fy}
                months={statement.months}
                layout={statement.layout}
                values={statement.values}
                defaults={statement.defaults}
                edited={statement.edited}
                openingCash={actualClosing}
                editable={editable}
              />
            </Card>
          )}
        </div>
      </>
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not reach the database.";
    return <SetupRequired message={message} />;
  }
}
