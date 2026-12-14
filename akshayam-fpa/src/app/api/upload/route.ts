import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { getEntity } from "@/lib/entity";
import {
  commitArAging,
  commitBadDebts,
  commitTds26as,
  commitBudget,
  commitCreditNotes,
  commitGeneralLedger,
  commitHistoricalPl,
  commitInvoices,
  commitOsbExpenses,
  commitPayments,
  commitReimbursementBills,
  commitReimbursementExpense,
  commitRetainers,
  commitTdsCorrections,
  commitRevenueTransferEntries,
  commitTrialBalance,
  commitVendorHeads,
  commitLedgerChecklist,
  type CommitResult,
} from "@/lib/ingest";
import { parseBudgetWorkbook } from "@/lib/parse/budget";
import { parseBadDebts } from "@/lib/parse/bad-debts";
import { parseVendorHeads } from "@/lib/parse/vendor-heads";
import { parseLedgerChecklist } from "@/lib/parse/ledger-checklist";
import { parseGeneralLedger } from "@/lib/parse/gl";
import { parseHistoricalPl } from "@/lib/parse/historical-pl";
import { parseOsbExpenses } from "@/lib/parse/osb-expenses";
import { parseReimbursementBills } from "@/lib/parse/reimbursement-bills";
import { parseReimbursementExpense } from "@/lib/parse/reimbursement-expense";
import { parseRetainers } from "@/lib/parse/retainers";
import { parseRevenueTransfer } from "@/lib/parse/revenue-transfer";
import { parseTdsCorrections } from "@/lib/parse/tds-corrections";
import { describeTdsCorrections } from "@/lib/reports/tds-receivables";
import { parseArAging, parseCreditNotes, parseInvoices, parsePayments } from "@/lib/parse/sales";
import { parseTrialBalance, type TbBasis } from "@/lib/parse/tb";
import { parseForm26AS } from "@/lib/parse/tds26as";
import { apiGuard } from "@/lib/auth/dal";

export const runtime = "nodejs";
// Ledger exports can be large and parsing is CPU-bound; give it room.
export const maxDuration = 300;

const KINDS = [
  "gl", "opening_tb", "invoices", "payments", "ar_aging", "credit_notes", "retainers",
  "budget", "tds_26as", "reimbursement_bills", "reimbursement_expense_txns", "osb_entries",
  "osb_expenses", "tds_corrections", "historical_pl", "bad_debts", "vendor_heads",
  "ledger_checklist",
] as const;
type Kind = (typeof KINDS)[number];

function isKind(value: string): value is Kind {
  return (KINDS as readonly string[]).includes(value);
}

/**
 * Refuse a double-entry file whose two sides disagree.
 *
 * Both parsers used to warn and load it anyway, and a warning on the upload
 * screen is read once while the balance sheet is read every week. Neither the
 * reporting layer nor anyone reading it can recover the missing side, so the
 * gap would surface later as a statement that does not tie for a reason nobody
 * could trace back to the file. A rupee of tolerance covers rounding in the
 * export itself.
 */
function requireBalanced(what: string, debit: number, credit: number, remedy: string) {
  const gap = Math.abs(debit - credit);
  if (gap <= 1) return;
  throw new Error(
    `This ${what} does not balance: debits ${debit.toFixed(2)} against credits ` +
      `${credit.toFixed(2)}, a difference of ${gap.toFixed(2)}. ${remedy}`,
  );
}

export async function POST(request: Request) {
  const { user, denied } = await apiGuard("data.upload");
  if (denied) return denied;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "Expected a multipart form upload." }, { status: 400 });
  }

  const file = form.get("file");
  const kindRaw = String(form.get("kind") ?? "");
  const asOf = form.get("asOf") ? String(form.get("asOf")) : null;

  if (!(file instanceof File)) {
    return NextResponse.json({ error: "No file was received." }, { status: 400 });
  }
  if (!isKind(kindRaw)) {
    return NextResponse.json(
      { error: `Unknown report type "${kindRaw}".` },
      { status: 400 },
    );
  }
  // .xls is accepted because some Zoho reports (Payments Received) still
  // download as legacy BIFF; it is converted during parsing.
  if (!/\.(xlsx|xlsm|xls)$/i.test(file.name)) {
    return NextResponse.json(
      { error: "Please upload an Excel file (.xlsx or .xls) exported from Zoho Books." },
      { status: 400 },
    );
  }

  const bytes = Buffer.from(new Uint8Array(await file.arrayBuffer()));
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  // Keep the original file so a number can always be traced back to its source.
  const uploadDir = process.env.UPLOAD_DIR ?? "./storage/uploads";
  let storedPath: string | null = null;
  try {
    await mkdir(uploadDir, { recursive: true });
    storedPath = join(uploadDir, `${sha256.slice(0, 12)}-${file.name.replace(/[^\w.\-]/g, "_")}`);
    await writeFile(storedPath, bytes);
  } catch {
    storedPath = null; // not fatal - the parsed data is what matters
  }

  const meta = {
    originalName: file.name,
    byteSize: bytes.byteLength,
    sha256,
    storedPath,
    uploadedBy: user.id,
  };

  try {
    const entity = await getEntity();
    // The budget is the one file that is not a company's own book: the
    // planning workbook budgets the group and both companies on separate
    // sheets, and loads all of them whichever view it was dropped on.
    if (entity.isGroup && kindRaw !== "budget") {
      return NextResponse.json(
        { error: "The consolidated view has no books of its own. Switch to a company first." },
        { status: 400 },
      );
    }

    let result: CommitResult;
    let warnings: string[] = [];
    let detected: unknown;
    let summary: Record<string, unknown> = {};
    let notes: string[] = [];

    switch (kindRaw) {
      case "gl": {
        const parsed = await parseGeneralLedger(bytes);
        requireBalanced(
          "general ledger",
          parsed.totalDebit,
          parsed.totalCredit,
          "A ledger whose two sides disagree is missing rows or has double-read them. " +
            "Re-export the full period from Zoho Books with every account included.",
        );
        result = await commitGeneralLedger(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = {
          period: [parsed.periodStart, parsed.periodEnd],
          accounts: parsed.accounts.size,
          verticals: [...parsed.verticals],
        };
        break;
      }
      case "opening_tb": {
        if (!asOf) {
          return NextResponse.json(
            { error: "An 'as at' date is required for a trial balance upload." },
            { status: 400 },
          );
        }
        // A period trial balance carries opening, movement and closing columns.
        // "Opening" is the default because that is what seeds the balance sheet;
        // reading the Debit/Credit columns instead would take period movements
        // and call them balances.
        const basisRaw = String(form.get("basis") ?? "opening");
        const basis: TbBasis =
          basisRaw === "closing" || basisRaw === "movement" ? basisRaw : "opening";

        const parsed = await parseTrialBalance(bytes, basis);
        requireBalanced(
          "trial balance",
          parsed.totalDebit,
          parsed.totalCredit,
          "A trial balance that does not balance cannot seed a balance sheet that does. " +
            `Check that the ${basis} column was the right one to read and that no account was left out.`,
        );
        result = await commitTrialBalance(entity.id, parsed, asOf, meta);
        warnings = parsed.warnings;
        detected = { ...parsed.detected, basis: parsed.basis, available: parsed.available };
        summary = {
          asOf,
          basis: parsed.basis,
          totalDebit: parsed.totalDebit,
          totalCredit: parsed.totalCredit,
        };
        break;
      }
      case "invoices": {
        const parsed = await parseInvoices(bytes);
        result = await commitInvoices(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = { period: [parsed.periodStart, parsed.periodEnd], verticals: [...parsed.verticals] };
        break;
      }
      case "payments": {
        const parsed = await parsePayments(bytes);
        result = await commitPayments(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = { period: [parsed.periodStart, parsed.periodEnd] };
        break;
      }
      case "credit_notes": {
        const parsed = await parseCreditNotes(bytes);
        result = await commitCreditNotes(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = {
          period: [parsed.periodStart, parsed.periodEnd],
          totalCredited: parsed.totalCredited,
        };
        break;
      }
      case "budget": {
        const parsed = await parseBudgetWorkbook(bytes);
        const committed = await commitBudget(parsed, meta);
        result = committed;
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = {
          financialYear: `FY ${parsed.fyStartYear}-${String(parsed.fyStartYear + 1).slice(2)}`,
          loaded: committed.loaded.map(
            (l) => `${l.name}: ${l.pnlRows} P&L, ${l.expenseRows} expense line(s)`,
          ),
        };
        break;
      }
      case "retainers": {
        const parsed = await parseRetainers(bytes);
        result = await commitRetainers(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = {
          period: [parsed.periodStart, parsed.periodEnd],
          verticals: [...parsed.verticals],
        };
        break;
      }
      case "tds_26as": {
        const parsed = await parseForm26AS(bytes);
        result = await commitTds26as(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = {
          assessee: parsed.assesseeName,
          pan: parsed.pan,
          taxYear: parsed.taxYear,
          updatedTill: parsed.updatedTill,
          deductors: parsed.detected.deductors,
          totalTaxDeducted: parsed.totalTaxDeducted,
        };
        break;
      }
      case "ar_aging": {
        const parsed = await parseArAging(bytes, asOf);
        result = await commitArAging(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = { asOf: parsed.asOf, totalOutstanding: parsed.totalOutstanding };
        break;
      }
      case "reimbursement_bills": {
        const parsed = await parseReimbursementBills(bytes);
        result = await commitReimbursementBills(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = {
          period: [parsed.periodStart, parsed.periodEnd],
          reimbursementLines: parsed.rows.length,
          untagged: parsed.untaggedCount,
        };
        break;
      }
      case "reimbursement_expense_txns": {
        const parsed = await parseReimbursementExpense(bytes);
        result = await commitReimbursementExpense(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = {
          period: [parsed.periodStart, parsed.periodEnd],
          reimbursementLines: parsed.rows.length,
          untagged: parsed.untaggedCount,
        };
        break;
      }
      case "osb_entries": {
        const parsed = await parseRevenueTransfer(bytes);
        result = await commitRevenueTransferEntries(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = { period: [parsed.periodStart, parsed.periodEnd], rows: parsed.rows.length };
        break;
      }
      case "osb_expenses": {
        const parsed = await parseOsbExpenses(bytes);
        result = await commitOsbExpenses(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = {
          particulars: parsed.detected.particulars,
          months: parsed.detected.months,
          rows: parsed.rows.length,
          total: parsed.rows.reduce((s, r) => s + r.amount, 0),
        };
        break;
      }
      case "tds_corrections": {
        const parsed = await parseTdsCorrections(bytes);
        result = await commitTdsCorrections(entity.id, parsed, meta);
        warnings = [...parsed.warnings];
        detected = parsed.detected;
        // Say what each correction did to the TDS sheet, and flag one that changed nothing.
        const effect = await describeTdsCorrections(entity);
        notes = effect.notes;
        warnings.push(...effect.warnings);
        summary = { corrections: parsed.rows.length };
        break;
      }
      case "bad_debts": {
        const parsed = await parseBadDebts(bytes);
        result = await commitBadDebts(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        const total = parsed.rows.reduce((s, r) => s + r.amount, 0);
        summary = { period: [parsed.periodStart, parsed.periodEnd], rows: parsed.rows.length, total };
        notes = [
          `Loaded ${parsed.rows.length} write-off(s), ${parsed.periodStart} to ${parsed.periodEnd}. They show on Receivables, and as a note on the Collections Actual card.`,
        ];
        if (!parsed.detected.verticalColumn) {
          notes.push("The sheet has no Vertical column, so these belong to the company as a whole.");
        }
        break;
      }
      case "vendor_heads": {
        const parsed = await parseVendorHeads(bytes);
        result = await commitVendorHeads(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = { vendors: parsed.rows.length, heads: parsed.heads.length, creditCards: parsed.detected.creditCards };
        notes = [
          `Loaded ${parsed.rows.length} vendor(s) under ${parsed.heads.length} head(s) of expense. The Cash Flow Statement's payments now follow these heads, with each vendor under its head.`,
        ];
        if (parsed.detected.creditCards > 0) {
          notes.push(
            `${parsed.detected.creditCards} credit card(s) have no head of their own: a payment to a card is traced to the bills booked for it, and takes their heads.`,
          );
        }
        break;
      }
      case "ledger_checklist": {
        const parsed = await parseLedgerChecklist(bytes);
        const committed = await commitLedgerChecklist(entity.id, parsed, meta);
        result = committed;
        warnings = [...parsed.warnings];
        detected = parsed.detected;
        summary = {
          heads: parsed.detected.heads,
          rules: parsed.detected.rules,
          testable: parsed.detected.testable,
          manual: parsed.detected.manual,
        };
        notes = [
          `Loaded ${parsed.detected.rules} rule(s) under ${parsed.detected.heads} head(s). The Ledger review on the P&L now runs ${entity.name}'s own checklist: ${parsed.detected.testable} rule(s) are tested against the ledger and ${parsed.detected.manual} are manual checks.`,
        ];
        if (committed.unmatched.length > 0) {
          const list = committed.unmatched.slice(0, 8).map((h) => `"${h}"`).join(", ");
          warnings.push(
            `${committed.unmatched.length} head(s) match no account in this company's chart (${list}${committed.unmatched.length > 8 ? ", ..." : ""}). ` +
              `They show as "not in this company's chart" until the sheet names the account in a "Ledger account" column.`,
          );
        }
        break;
      }
      case "historical_pl": {
        const parsed = await parseHistoricalPl(bytes);
        // The heading names the company; a P&L of another company must not land in this one's history.
        // Compared by the company's first word, so "Akshayam Corporate Advisors Pvt Ltd" and "... Private Limited" agree.
        const firstWord = (t: string) => (t.toLowerCase().match(/[a-z0-9]+/) ?? [""])[0];
        if (parsed.companyName && firstWord(parsed.companyName) !== firstWord(entity.name)) {
          throw new Error(
            `This Profit and Loss is headed "${parsed.companyName}", but this view is ${entity.name}. Switch to the right company and upload it again.`,
          );
        }
        result = await commitHistoricalPl(entity.id, parsed, meta);
        warnings = parsed.warnings;
        detected = parsed.detected;
        summary = { firstMonth: parsed.detected.firstMonth, lastMonth: parsed.detected.lastMonth, months: parsed.months.length };
        notes = [
          `Loaded ${parsed.months.length} month(s), ${parsed.detected.firstMonth} to ${parsed.detected.lastMonth}. They now show on Trend Analysis → Performance in place of the ledger for those months.`,
        ];
        const taxed = parsed.months.filter((m) => m.taxBooked !== 0);
        if (taxed.length > 0) {
          notes.push(
            `Income-tax provision booked inside expenses was taken out (${taxed.map((m) => m.month).join(", ")}): profit is shown before tax, and tax is applied at the company's rate.`,
          );
        }
        break;
      }
      default:
        return NextResponse.json({ error: "Unhandled report type." }, { status: 400 });
    }

    return NextResponse.json({
      ok: true,
      kind: kindRaw,
      fileName: file.name,
      rowsInserted: result.rowsInserted,
      newAccounts: result.newAccounts,
      newVerticals: result.newVerticals,
      needsReview: result.needsReview,
      warnings,
      notes,
      detected,
      summary,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error while reading the file.";
    return NextResponse.json({ error: message }, { status: 422 });
  }
}
