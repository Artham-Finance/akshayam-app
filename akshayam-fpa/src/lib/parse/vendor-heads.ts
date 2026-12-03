import { findTable, isRepeatedRow, pick, readWorkbook, toText, type SheetTable } from "./workbook";
import { cashFlowKind, headLineFor, vendorKey, type CashFlowKind } from "@/lib/vendor-heads";

/**
 * The vendor list: which head of expense a payment to each vendor goes to.
 *
 *   Vendor Number | Contact Name | Expense Head | Exp head | cash flow head
 *
 * "Expense Head" is what the bill is booked to; "Exp head" is the head the Cash Flow Statement uses (it
 * merges a few: "Maintenance and Electricity" is Office and Administrative). A vendor whose "Exp head" says to
 * go to the bills booked (the credit cards) has no head of its own.
 */

const NAME_KEYS = ["contact_name", "vendor_name", "vendor", "name", "party"];
const NUMBER_KEYS = ["vendor_number", "vendor_no", "vendor_id"];
const SOURCE_KEYS = ["expense_head", "expense_ledger", "ledger", "head_of_expense"];
const HEAD_KEYS = ["exp_head", "statement_head", "cash_flow_statement_head"];
const FLOW_KEYS = ["cash_flow_head", "cash_flow", "cashflow_head"];

export interface VendorHeadRow {
  vendorNumber: string | null;
  vendorName: string;
  vendorKey: string;
  sourceHead: string | null;
  head: string;
  cashFlow: CashFlowKind;
  creditCard: boolean;
  sheetRow: number;
}

export interface VendorHeadParseResult {
  rows: VendorHeadRow[];
  heads: string[];
  warnings: string[];
  detected: { sheetName: string; headerRow: number; columns: string[]; vendors: number; heads: number; creditCards: number };
}

export async function parseVendorHeads(input: Buffer | ArrayBuffer): Promise<VendorHeadParseResult> {
  const workbook = await readWorkbook(input);

  let table: SheetTable | null = null;
  workbook.eachSheet((sheet) => {
    if (table) return;
    const found = findTable(sheet, [NAME_KEYS, [...SOURCE_KEYS, ...HEAD_KEYS]]);
    if (found) table = found;
  });
  if (!table) {
    throw new Error(
      "Could not find the vendor list. Expected a column for the vendor (Contact Name) and one for its head " +
        "of expense (Expense Head, and Exp head for the head the Cash Flow Statement uses).",
    );
  }
  const found: SheetTable = table;

  const rows: VendorHeadRow[] = [];
  const warnings: string[] = [];
  const seen = new Map<string, number>();
  let blank = 0;

  found.rows.forEach((row, i) => {
    if (isRepeatedRow(row)) return;
    const sheetRow = found.headerRow + 1 + i;
    const name = toText(pick(row, ...NAME_KEYS));
    const source = toText(pick(row, ...SOURCE_KEYS));
    const stated = toText(pick(row, ...HEAD_KEYS));
    if (!name) {
      if (source || stated) blank++;
      return;
    }
    const sourceText = (source ?? "").replace(/\s+/g, " ").trim();
    const statedText = (stated ?? "").replace(/\s+/g, " ").trim();

    const creditCard = /credit\s*card/i.test(sourceText) || /bills?\s+booked/i.test(statedText);
    const head = creditCard ? "Credit card" : statedText || sourceText;
    if (!head) {
      blank++;
      return;
    }
    const key = vendorKey(name);
    if (seen.has(key)) {
      warnings.push(`"${name}" is listed twice (rows ${seen.get(key)} and ${sheetRow}); the later row is used.`);
      const at = rows.findIndex((r) => r.vendorKey === key);
      if (at >= 0) rows.splice(at, 1);
    }
    seen.set(key, sheetRow);
    rows.push({
      vendorNumber: toText(pick(row, ...NUMBER_KEYS)),
      vendorName: name,
      vendorKey: key,
      sourceHead: sourceText || null,
      head,
      cashFlow: cashFlowKind(toText(pick(row, ...FLOW_KEYS)), head),
      creditCard,
      sheetRow,
    });
  });

  if (blank > 0) warnings.push(`${blank} row(s) were skipped: each needs a vendor and a head of expense.`);
  if (rows.length === 0) throw new Error("The vendor list has no rows with a vendor and a head of expense.");

  const heads = [...new Set(rows.filter((r) => !r.creditCard).map((r) => headLineFor(r.head, r.cashFlow)?.label ?? r.head))];
  return {
    rows,
    heads,
    warnings,
    detected: {
      sheetName: found.sheetName,
      headerRow: found.headerRow,
      columns: found.rawHeaders.filter(Boolean),
      vendors: rows.length,
      heads: heads.length,
      creditCards: rows.filter((r) => r.creditCard).length,
    },
  };
}
