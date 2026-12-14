import { NextResponse } from "next/server";
import { getEntity } from "@/lib/entity";
import { buildCustomerRevenueTrend } from "@/lib/reports/customer-trend";
import {
  addSheet,
  colLetter,
  createWorkbook,
  exportFilename,
  fx,
  sheetRowOf,
  type SheetCell,
  type SheetColumn,
} from "@/lib/reports/xlsx";
import { apiGuard } from "@/lib/auth/dal";

export const runtime = "nodejs";

export async function GET() {
  const { denied } = await apiGuard("reports.export");
  if (denied) return denied;

  try {
    const entity = await getEntity();
    const trend = await buildCustomerRevenueTrend(entity);

    const columns: SheetColumn[] = [
      { header: "Customer", type: "text" },
      ...trend.years.map((y) => ({
        header: y.isCurrent ? `${y.label} (YTD)` : y.label,
        type: "money" as const,
      })),
      { header: "Total", type: "money", strong: true },
    ];

    const context = [
      entity.name,
      "Basis: the ledger where uploaded, Zoho Invoice Details where not, net of RI reimbursement recharges",
      `${trend.rows.length} customer(s)`,
    ];
    // A customer's Total adds its years; the Total row at the top adds the customers' cells of each column. Only
    // each customer's yearly figures are typed in.
    const yearCols = trend.years.length;
    const lastYear = colLetter(yearCols);
    const totalCol = colLetter(yearCols + 1);
    const firstCustomer = sheetRowOf(context, 1);
    const lastCustomer = sheetRowOf(context, trend.rows.length);
    const down = (col: string, value: number): SheetCell =>
      trend.rows.length > 0 ? fx(`SUM(${col}${firstCustomer}:${col}${lastCustomer})`, value) : value;
    const rows: SheetCell[][] = [
      [
        "Total",
        ...trend.years.map((y, i) => down(colLetter(1 + i), trend.totalByYear[y.fy] ?? 0)),
        down(totalCol, trend.grandTotal),
      ],
      ...trend.rows.map((r, i): SheetCell[] => [
        r.customer,
        ...trend.years.map((y) => r.byYear[y.fy] ?? 0),
        yearCols > 0 ? fx(`SUM(B${sheetRowOf(context, 1 + i)}:${lastYear}${sheetRowOf(context, 1 + i)})`, r.total) : r.total,
      ]),
    ];

    const workbook = createWorkbook();
    addSheet(workbook, {
      name: "Customer trend",
      title: "Customer-wise revenue, year on year",
      context,
      columns,
      rows,
      emphasise: [0],
      rule: [1],
      freezeColumns: 1,
    });

    const buffer = await workbook.xlsx.writeBuffer();
    return new NextResponse(buffer as ArrayBuffer, {
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="${exportFilename(entity.name, "Customer-wise revenue trend")}"`,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not build the spreadsheet.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
