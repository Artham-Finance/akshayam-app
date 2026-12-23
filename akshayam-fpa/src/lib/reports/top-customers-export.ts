import type { Workbook } from "exceljs";
import type { TopCustomersReport } from "@/lib/reports/top-customers";
import { addSheet, colLetter, fx, sheetRowOf, type SheetCell, type SheetColumn } from "@/lib/reports/xlsx";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthHeader = (key: string) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;

/** The month-wise sheet: a block per vertical, the months of each customer then a Total, all as live formulas. */
export function addTopCustomersSheet(workbook: Workbook, report: TopCustomersReport, context: string[]) {
  // One sheet, a block per vertical. Each customer's months are net revenue (invoiced less credit notes);
  // the Total is the SUM across the months, the vertical total row is the SUM of the block above it, and
  // every share is the customer's total over that vertical total - so the block adds up to the vertical.
  const n = report.months.length;
  const firstMonth = 3;
  const totalCol = firstMonth + n;
  const shareCol = totalCol + 1;
  const columns: SheetColumn[] = [
    { header: "Vertical", type: "text", strong: true },
    { header: "#", type: "int" },
    { header: "Customer", type: "text" },
    ...report.months.map((m): SheetColumn => ({ header: monthHeader(m), type: "money" })),
    { header: "Total", type: "money", strong: true },
    { header: "Share of vertical", type: "percent" },
  ];
  const rows: SheetCell[][] = [];
  const emphasise: number[] = [];
  const rule: number[] = [];
  const R = (index: number) => sheetRowOf(context, index);
  const col = (c: number) => colLetter(c);
  const sumAcross = (row: number) => `SUM(${col(firstMonth)}${R(row)}:${col(firstMonth + n - 1)}${R(row)})`;
  for (const v of report.verticals) {
    const first = rows.length;
    const totalRow = first + v.top.length + (v.others.count > 0 ? 1 : 0);
    const share = (i: number, net: number) =>
      fx(`IF(${col(totalCol)}$${R(totalRow)}=0,0,${col(totalCol)}${R(i)}/${col(totalCol)}$${R(totalRow)})`, v.net ? net / v.net : 0);
    for (const r of v.top) {
      const i = rows.length;
      rows.push([v.name, r.rank, r.customer, ...r.byMonth, fx(sumAcross(i), r.net), share(i, r.net)]);
    }
    if (v.others.count > 0) {
      const i = rows.length;
      rows.push([
        v.name,
        null,
        `${v.others.count} other customer${v.others.count === 1 ? "" : "s"}`,
        ...v.others.byMonth,
        fx(sumAcross(i), v.others.net),
        share(i, v.others.net),
      ]);
    }
    const last = totalRow - 1;
    rows.push([
      v.name,
      null,
      `Total ${v.name}`,
      ...v.byMonth.map((amt, k) => fx(`SUM(${col(firstMonth + k)}${R(first)}:${col(firstMonth + k)}${R(last)})`, amt)),
      fx(sumAcross(totalRow), v.net),
      fx(`SUM(${col(shareCol)}${R(first)}:${col(shareCol)}${R(last)})`, v.net ? 1 : 0),
    ]);
    emphasise.push(totalRow);
    rule.push(totalRow + 1);
  }

  addSheet(workbook, {
    name: "Top 10 customers",
    title: "Top 10 customers by vertical, month-wise",
    context,
    columns,
    rows,
    emphasise,
    rule: rule.filter((i) => i < rows.length),
    freezeColumns: 3,
  });

}
