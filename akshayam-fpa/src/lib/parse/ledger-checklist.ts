import { findTable, readWorkbook, toText, pick, type SheetTable } from "./workbook";
import { inferRuleTest, ruleNumber, type ReadBlock } from "@/lib/ledger-checklist";

/**
 * The Ledger Scrutiny Checklist ("GL review checklist"): the head of expense or asset, its vendor, and one
 * numbered rule per line - the grid the firm ticks off month by month.
 *
 *   Expense/Asset head list | Vendors | Rules | (a column for each month, ignored) ...
 *
 * Optional columns, where a head is booked to an account that is not named like the head, or a payee is
 * written differently in the ledger:
 *
 *   Ledger account   the account(s) in the chart, separated by ";"
 *   Payee            how the ledger writes the vendor, separated by ";"
 *
 * A head is on the first line of its block and may be merged down the block; a new block starts where the
 * head changes, where the vendor changes, or where the numbering starts again at 1. A head with no rule is
 * listed as one the checklist has no rule for yet. Each rule's wording is read as a test the review can run
 * (see `inferRuleTest`); a rule it cannot read is a manual check.
 */

const HEAD_KEYS = ["expense_asset_head_list", "expense_asset_head", "head_of_expense", "expense_head", "head", "account_head", "head_list"];
const VENDOR_KEYS = ["vendors", "vendor", "vendor_name", "payee_name"];
const RULE_KEYS = ["rules", "rule", "checklist", "check", "checks"];
const ACCOUNT_KEYS = ["ledger_account", "ledger_accounts", "account", "accounts", "gl_account", "chart_account", "ledger"];
const PAYEE_KEYS = ["payee", "payees", "payee_in_ledger", "ledger_payee", "ledger_name"];

export interface ChecklistParseResult {
  blocks: ReadBlock[];
  /** heads the checklist lists with no rule written */
  unruledHeads: string[];
  warnings: string[];
  detected: {
    sheetName: string;
    headerRow: number;
    columns: string[];
    heads: number;
    blocks: number;
    rules: number;
    testable: number;
    manual: number;
    unruled: number;
  };
}

const splitList = (text: string | null): string[] =>
  (text ?? "")
    .split(/[;|\n]/)
    .map((x) => x.replace(/\s+/g, " ").trim())
    .filter(Boolean);

/** A line of the workbook that is a note (a legend), not a head. */
const isNote = (text: string) => /✓|✗|passed|exception|not yet due|manual check|not applicable/i.test(text) || text.length > 90;

export async function parseLedgerChecklist(input: Buffer | ArrayBuffer): Promise<ChecklistParseResult> {
  const workbook = await readWorkbook(input);

  let table: SheetTable | null = null;
  workbook.eachSheet((sheet) => {
    if (table) return;
    const found = findTable(sheet, [HEAD_KEYS, RULE_KEYS]);
    if (found) table = found;
  });
  if (!table) {
    throw new Error(
      "Could not find the checklist. Expected the Ledger Scrutiny Checklist grid: a column for the head " +
        "(Expense/Asset head list), one for the vendor and one for the rules.",
    );
  }
  const found: SheetTable = table;
  const hasVendorColumn = VENDOR_KEYS.some((k) => found.headers.includes(k));

  const blocks: ReadBlock[] = [];
  const unruled: string[] = [];
  const warnings: string[] = [];
  let current: ReadBlock | null = null;
  let currentHeadKey = "";

  found.rows.forEach((row, i) => {
    const sheetRow = found.headerRow + 1 + i;
    const head = toText(pick(row, ...HEAD_KEYS));
    const vendor = toText(pick(row, ...VENDOR_KEYS));
    const ruleText = toText(pick(row, ...RULE_KEYS));
    const accounts = splitList(toText(pick(row, ...ACCOUNT_KEYS)));
    const payees = splitList(toText(pick(row, ...PAYEE_KEYS)));

    if (head && isNote(head) && !ruleText) return;

    if (head) {
      const headKey = head.toLowerCase().replace(/\s+/g, " ").trim();
      const number = ruleText ? ruleNumber(ruleText) : null;
      const repeats = current !== null && number === 1 && current.rules.some((r) => ruleNumber(r.text) === 1);
      const newBlock =
        current === null ||
        headKey !== currentHeadKey ||
        (vendor !== null && current.vendor !== null && vendor.toLowerCase() !== current.vendor.toLowerCase()) ||
        repeats;
      if (newBlock) {
        if (!ruleText) {
          // a head with nothing under it: the checklist has no rule for it yet
          unruled.push(head);
          current = null;
          currentHeadKey = "";
          return;
        }
        current = { head, vendor, accounts: [], payees: [], rules: [], sheetRow };
        currentHeadKey = headKey;
        blocks.push(current);
      }
    } else if (!current) {
      return;
    }
    if (!current) return;

    if (vendor && !current.vendor) current.vendor = vendor;
    for (const a of accounts) if (!current.accounts.includes(a)) current.accounts.push(a);
    for (const p of payees) if (!current.payees.includes(p)) current.payees.push(p);
    if (!ruleText) return;

    current.rules.push({
      text: ruleText,
      test: inferRuleTest(ruleText),
      // a vendor named on the block's first line but left blank on a later one
      omitVendor: hasVendorColumn && !!current.vendor && !vendor && current.rules.length > 0,
      sheetRow,
    });
  });

  if (blocks.length === 0) throw new Error("The checklist has no head with a rule under it.");

  // a vendor is the payee unless the workbook says how the ledger writes it
  for (const b of blocks) {
    if (b.payees.length === 0 && b.vendor) b.payees = [b.vendor.replace(/\s+/g, " ").trim()];
  }

  const rules = blocks.flatMap((b) => b.rules);
  const manual = rules.filter((r) => r.test.kind === "manual");
  if (manual.length > 0) {
    const sample = manual.slice(0, 4).map((r) => `"${r.text.trim()}"`).join(", ");
    warnings.push(
      `${manual.length} of ${rules.length} rule(s) could not be read as a test the ledger can run and will show as a manual check` +
        ` (${sample}${manual.length > 4 ? ", ..." : ""}).`,
    );
  }

  const heads = new Set(blocks.map((b) => b.head.trim().toLowerCase()));
  return {
    blocks,
    unruledHeads: unruled,
    warnings,
    detected: {
      sheetName: found.sheetName,
      headerRow: found.headerRow,
      columns: found.rawHeaders.filter((h) => h && !/^\d{4}-|GMT/.test(h)).slice(0, 5),
      heads: heads.size,
      blocks: blocks.length,
      rules: rules.length,
      testable: rules.length - manual.length,
      manual: manual.length,
      unruled: unruled.length,
    },
  };
}
