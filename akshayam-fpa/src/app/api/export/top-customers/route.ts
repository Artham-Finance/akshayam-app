import { NextResponse } from "next/server";
import { getAvailableFinancialYears, getEntity, getVerticalsInScope } from "@/lib/entity";
import { dateLabel } from "@/lib/format";
import { fyBounds, fyLabel } from "@/lib/period";
import { getReportingPeriod, ledgerWrittenTo } from "@/lib/reporting-period";
import { buildTopCustomersByVertical } from "@/lib/reports/top-customers";
import { addTopCustomersSheet } from "@/lib/reports/top-customers-export";
import { createWorkbook, exportFilename } from "@/lib/reports/xlsx";
import { apiGuard } from "@/lib/auth/dal";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { denied } = await apiGuard("reports.export");
  if (denied) return denied;

  try {
    const entity = await getEntity();
    const url = new URL(request.url);
    const requested = Number(url.searchParams.get("vertical"));
    const verticals = await getVerticalsInScope(entity);
    const verticalId = verticals.some((v) => v.id === requested) ? requested : null;

    const availableYears = await getAvailableFinancialYears(entity.memberIds);
    const preview = await getReportingPeriod(entity, availableYears);
    const writtenTo = await ledgerWrittenTo(entity.memberIds, preview.fyStartYear);
    const period = await getReportingPeriod(entity, availableYears, writtenTo);
    const start = fyBounds(period.fyStartYear).start;
    const end = (period.cumulative ?? period).end;

    const report = await buildTopCustomersByVertical({ entity, start, end, verticalId });
    const context = [
      entity.name,
      `${fyLabel(period.fyStartYear)} · ${dateLabel(start)} to ${dateLabel(end)} · fee revenue, net of credit notes`,
    ];

    const workbook = createWorkbook();
    addTopCustomersSheet(workbook, report, context);

    const buffer = await workbook.xlsx.writeBuffer();
    return new NextResponse(buffer as ArrayBuffer, {
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="${exportFilename(entity.name, "Top 10 customers by vertical")}"`,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not build the spreadsheet.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
