/**
 * Reading an uploaded Ledger Scrutiny Checklist - no server code, so the parser, the upload and the review
 * agree on what a rule's wording means.
 *
 * The workbook says what to check in words ("1.Ensure bills accounted", "2.Bank payment made on ____",
 * "3.TDS Deducted and accounted"). The review needs a test it can run against the ledger. The wording is
 * read as one of the tests the review already has; a rule that matches none is a manual check, never
 * guessed at.
 */

import type { ChecklistBlock, ChecklistRule, RuleTest } from "@/lib/ledger-review-rules";

const MANUAL_REASON =
  "The rule needs a document, a figure from outside the ledger or a judgement, so it cannot be tested from the ledger. Tick it by hand.";

/** The rule's wording, lower case, with its number and the blanks of the workbook taken off. */
export function ruleWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/^\s*\d+\s*[.)]?\s*/, "")
    .replace(/_+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The number a rule is given in the workbook ("1." of "1.Ensure bills accounted"), or null. */
export function ruleNumber(text: string): number | null {
  const m = /^\s*(\d+)\s*[.)]/.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * The test a rule's wording describes.
 *
 *   TDS deducted ...                       the bill has TDS credited against it
 *   bank payment / paid ...                the bill has a payment against it
 *   every quarter / quarterly ...          an entry each quarter (the first week, where it says so)
 *   half year ...                          an entry each half year
 *   credit card entries accounted ...      a monthly credit card entry
 *   accounted / booked / provision ...     an entry on the head each month
 *   anything else                          a manual check
 */
export function inferRuleTest(text: string): RuleTest {
  const w = ruleWords(text);
  if (!w) return { kind: "manual", reason: MANUAL_REASON };

  // TDS that is only to be remitted needs the challan, which the ledger does not carry
  if (/\btds\b/.test(w) && /\b(remit|remitted|remittance|challan|deposit|deposited|return)\b/.test(w)) {
    return { kind: "manual", reason: "TDS remittance is checked against the challan, which is not in the ledger. Tick it by hand." };
  }
  if (/\btds\b/.test(w) && /\b(deduct|deducted|deduction)\b/.test(w)) return { kind: "tds" };
  if (/\bbank payment\b|\bpayment made\b|\bpaid\b|\bpayments? (is |are )?made\b/.test(w)) return { kind: "payment" };
  if (/\bhalf[ -]?year(ly)?\b/.test(w)) return { kind: "posting", cadence: "half_yearly" };
  if (/\bquarter(ly)?\b/.test(w)) {
    return { kind: "posting", cadence: "quarterly", ...(/first week/.test(w) ? { dueDay: 7 } : {}) };
  }
  if (/\bcredit card\b/.test(w) && /\b(account|accounted|entry|entries|booked)\b/.test(w)) {
    return { kind: "posting", cadence: "monthly", side: "credit" };
  }
  if (/\b(accounted|booked|provision|provisional|recorded|raised|passed|entry|entries)\b/.test(w)) {
    return { kind: "posting", cadence: "monthly" };
  }
  return { kind: "manual", reason: MANUAL_REASON };
}

/**
 * A ledger account or a head, loosely: "&" is "and", "expenses", "exp" and "charges" drop out, fees are fee
 * and a plural is its singular. "Salaries & Employees Wages" is "Salaries and Employee Wages".
 */
export function looseAccountKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && !/^(expenses?|exp|charges?)$/.test(word))
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word))
    .join(" ")
    .trim();
}

/** An account name as the ledger writes it, compared strictly: case, spacing and punctuation ignored. */
export function exactAccountKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * The chart's accounts a head or an account named in the workbook is.
 * An exact match wins; failing that, every account that matches loosely.
 */
export function matchAccounts(name: string, chart: string[]): string[] {
  const exact = exactAccountKey(name);
  const strict = chart.filter((a) => exactAccountKey(a) === exact);
  if (strict.length > 0) return [...new Set(strict)];
  const loose = looseAccountKey(name);
  if (!loose) return [];
  return [...new Set(chart.filter((a) => looseAccountKey(a) === loose))];
}

/** A block of the checklist as read from the workbook, before its accounts are found in a chart. */
export interface ReadBlock {
  head: string;
  vendor: string | null;
  /** the ledger accounts the workbook names for the head; empty where it names none */
  accounts: string[];
  payees: string[];
  rules: (ChecklistRule & { sheetRow: number })[];
  sheetRow: number;
}

/** The rules of a block, in the shape the review runs - the one the built-in checklist is written in. */
export function toChecklistBlock(
  key: string,
  block: { head: string; vendor: string | null; accounts: string[]; payees: string[]; rules: ChecklistRule[] },
  entityIds?: number[],
): ChecklistBlock {
  return {
    key,
    head: block.head,
    vendor: block.vendor,
    accounts: block.accounts,
    ...(block.payees.length ? { payees: block.payees } : {}),
    ...(entityIds ? { entityIds } : {}),
    rules: block.rules,
  };
}
