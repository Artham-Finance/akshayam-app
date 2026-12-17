import { NextResponse } from "next/server";
import { z } from "zod";
import { apiGuard } from "@/lib/auth/dal";
import { getAvailableFinancialYears, getEntity } from "@/lib/entity";
import { getReportingPeriod } from "@/lib/reporting-period";
import { addSheet, createWorkbook, exportFilename, inferSums } from "@/lib/reports/xlsx";

export const runtime = "nodejs";

/** A heading or note read off the screen is cut to fit, not refused: a long message beside a table is no reason to fail the download. */
const fitted = (max: number) => z.string().transform((s) => (s.length > max ? `${s.slice(0, max - 1)}…` : s));

const Body = z.object({
  /** the page, e.g. "Receivables" */
  page: fitted(120),
  /** the card the table sits in, e.g. "Ageing" */
  title: fitted(200),
  /** a line of context the card gives: its hint, the date it is struck at */
  note: fitted(300).optional(),
  columns: z
    .array(
      z.object({
        header: fitted(200),
        type: z.enum(["text", "money", "percent", "date", "int"]),
      }),
    )
    .min(1)
    .max(200),
  rows: z.array(z.array(z.union([z.string().max(2000), z.number().finite(), z.null()])).max(200)).max(20000),
  /** row positions to set in bold: sub-totals and totals as the screen shows them */
  bold: z.array(z.number().int()).max(20000).optional(),
});

/**
 * Any table on screen, as a spreadsheet.
 *
 * A figure with no download of its own is exported from what the reader is looking at: the page
 * hands over the table's headings and rows (typed - a figure as a number, a date as a date, so the
 * sheet can be sorted and totalled), and the workbook is built here like every other export, with
 * the company and the reporting period recorded under the title.
 */
export async function POST(request: Request) {
  const { denied } = await apiGuard("reports.export");
  if (denied) return denied;

  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await request.json());
  } catch {
    return NextResponse.json({ error: "Malformed request." }, { status: 400 });
  }

  try {
    const entity = await getEntity();
    const years = await getAvailableFinancialYears(entity.memberIds);
    const period = await getReportingPeriod(entity, years);

    const width = body.columns.length;
    const workbook = createWorkbook();
    const context = [entity.name, body.page, period.label, ...(body.note ? [body.note] : [])].filter(
      (part, i, all) => part && all.indexOf(part) === i,
    );
    const columns = body.columns.map((c, i) => ({ header: c.header, type: c.type, strong: i === 0 }));
    const typed = body.rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? null));
    addSheet(workbook, {
      name: body.title || body.page || "Table",
      title: body.title || body.page,
      context,
      columns,
      // Subtotals and totals the page sent as figures are written as sums where the figures bear it out.
      rows: inferSums(columns, typed, context, body.bold),
      emphasise: body.bold,
      freezeColumns: 1,
    });

    const buffer = await workbook.xlsx.writeBuffer();
    return new NextResponse(buffer as ArrayBuffer, {
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        // a heading may carry a dash or an accent, which a header cannot: the file name is plain ASCII
        "content-disposition": `attachment; filename="${exportFilename(entity.name, body.title || body.page).replace(/[^\x20-\x7E]/g, "-")}"`,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not build the spreadsheet.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
