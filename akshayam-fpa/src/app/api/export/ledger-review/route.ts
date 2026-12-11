import { NextResponse } from "next/server";
import { getEntity } from "@/lib/entity";
import { apiGuard } from "@/lib/auth/dal";
import { buildLedgerReviewForSelectedPeriod } from "@/lib/reports/ledger-review";
import { buildLedgerReviewWorkbook } from "@/lib/reports/ledger-review-export";
import { exportFilename } from "@/lib/reports/xlsx";

export const runtime = "nodejs";

/**
 * The Ledger review tab of the P&L, as a workbook in the layout of the Ledger Scrutiny Checklist. The
 * period is the header picker's, read the same way the page reads it, so the file matches the screen.
 */
export async function GET() {
  const { user, denied } = await apiGuard("reports.export");
  if (denied) return denied;
  if (!user.reportAccess.includes("pnl")) {
    return NextResponse.json({ error: "You have not been given access to the P&L." }, { status: 403 });
  }

  try {
    const entity = await getEntity();
    if (entity.verticalIds !== null) {
      return NextResponse.json({ error: "The ledger review is for a whole company, not a vertical slice." }, { status: 400 });
    }
    const review = await buildLedgerReviewForSelectedPeriod(entity);
    if (!review) return NextResponse.json({ error: "No ledger has been uploaded yet." }, { status: 404 });

    const workbook = buildLedgerReviewWorkbook(review);
    const buffer = await workbook.xlsx.writeBuffer();
    return new NextResponse(buffer as ArrayBuffer, {
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="${exportFilename(entity.name, "Ledger Review")}"`,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not build the spreadsheet.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
