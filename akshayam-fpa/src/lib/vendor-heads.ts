/**
 * The vendor list's heads of expense, as the Cash Flow Statement uses them - no server code, so the layout
 * (built on the server) and the page agree on what a head is called and where it sits.
 *
 * A head in the list is a line of the statement. A few are the statement's own lines already (salaries,
 * professional fees, external consultants, office rent, accounting fees, drawings, the inter-company
 * line, asset purchases, reimbursements) and keep their code; any other head is "vh:<head>".
 */

import type { Section } from "@/lib/cash-statement-calc";

export type CashFlowKind = "operating" | "investing" | "financing" | "contra";

export interface VendorHead {
  /** the vendor as the list names it */
  name: string;
  /** the head the statement uses (the list's "Exp head") */
  head: string;
  cashFlow: CashFlowKind;
  /** paid by credit card: no head of its own; the heads are the bills' */
  creditCard: boolean;
}

/** A head as a line of the statement. */
export interface HeadLine {
  code: string;
  label: string;
  section: Section;
  sign: 1 | -1;
}

/** A payee as the ledger writes it: lower case, one space between words. */
export const vendorKey = (name: string): string => name.toLowerCase().replace(/\s+/g, " ").trim();

/** A head or an account name, compared loosely: "Postage & Delivery" is "postage and delivery". */
export const headKey = (head: string): string =>
  head
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Further loosened for comparing an account with a head: no "expenses", "exp" or "charges"; fees are fee. */
const looseKey = (text: string): string =>
  headKey(text)
    .replace(/\b(expenses?|exp|charges?)\b/g, " ")
    .replace(/\bfees\b/g, "fee")
    .replace(/\s+/g, " ")
    .trim();

export function cashFlowKind(text: string | null | undefined, head: string): CashFlowKind {
  const t = (text ?? "").toLowerCase();
  if (/contra/.test(t) || /^contra$/i.test(head.trim())) return "contra";
  if (/invest/.test(t)) return "investing";
  if (/financ/.test(t)) return "financing";
  return "operating";
}

/** The line of the statement a head of the vendor list is. Null for a credit card: it has none. */
/**
 * A head that is money given back to a customer (an excess credit refund): not an expense but a negative
 * receipt, so it is taken off the receipts from customers, not shown as a payment.
 */
export function isCustomerRefundHead(head: string): boolean {
  return /^excess credit refunds?\b/.test(headKey(head));
}

export function headLineFor(head: string, cashFlow: CashFlowKind): HeadLine | null {
  const label = head.replace(/\s+/g, " ").trim();
  const k = headKey(label);
  if (!k || k === "credit card" || isCustomerRefundHead(label)) return null;
  if (/^salaries\b/.test(k)) return { code: "salaries", label, section: "payments", sign: -1 };
  if (/^professional fees?$/.test(k)) return { code: "professional", label, section: "payments", sign: -1 };
  if (/^external consultants?$/.test(k)) return { code: "consultants", label, section: "payments", sign: -1 };
  if (/^(rent expense|office rent|rent)$/.test(k)) return { code: "rent", label: "Office rent", section: "payments", sign: -1 };
  if (/^accounting fees?$/.test(k)) return { code: "accounting", label, section: "payments", sign: -1 };
  if (k === "drawings") return { code: "drawings", label, section: "financing", sign: -1 };
  if (k === "inter concern balance transfer") return { code: "intercompany", label, section: "financing", sign: 1 };
  if (k === "asset purchase") return { code: "investing", label, section: "investing", sign: -1 };
  if (k === "ri expense reimbursement") return { code: "reimbursements", label, section: "payments", sign: -1 };
  const section: Section = cashFlow === "investing" ? "investing" : cashFlow === "financing" ? "financing" : "payments";
  return { code: `vh:${k}`, label: cashFlow === "contra" ? "Office petty cash (contra)" : label, section, sign: -1 };
}

/** The statement's head lines for a vendor list: the distinct heads, the statement's own five first. */
export function headLinesOf(vendors: Iterable<VendorHead>): HeadLine[] {
  const seen = new Map<string, HeadLine>();
  for (const v of vendors) {
    const line = headLineFor(v.head, v.cashFlow);
    if (line && !seen.has(line.code)) seen.set(line.code, line);
  }
  const first = ["salaries", "professional", "consultants", "rent", "accounting"];
  return [...seen.values()].sort((a, b) => {
    const ia = first.indexOf(a.code);
    const ib = first.indexOf(b.code);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
}

/** Account names whose spend belongs to a head of the list though they are not named alike. */
const ALIASES: [RegExp, string][] = [
  [/maintenan|building|electric/, "office and administrative"],
  [/computer.*(maint|repair)/, "computer maintenance"],
  [/computer|software/, "computer and software"],
  [/travel/, "travel"],
  [/\bdsc\b/, "dsc asset token"],
  [/postage|courier/, "postage and delivery"],
  [/printing|stationery/, "printing and stationery"],
  [/audit/, "audit fee"],
  [/promotion/, "business promotion"],
];

/**
 * The line of the vendor list an account's head belongs to, or null when it matches none (it is then
 * one of the accounts under "all other expenses"). `head` is what the statement derives from an account
 * ("salaries", "electricity", "head:Staff Welfare"...).
 */
export function aliasHeadCode(head: string, lines: HeadLine[]): string | null {
  if (lines.length === 0) return null;
  const codes = new Set(lines.map((l) => l.code));
  if (["salaries", "professional", "consultants", "accounting"].includes(head)) return codes.has(head) ? head : null;
  if (head === "rent_acct" || head === "other_rent") return null;
  const name = head === "electricity" ? "electricity" : head.startsWith("head:") ? head.slice(5) : "";
  if (!name) return null;
  const loose = looseKey(name);
  const exact = lines.find((l) => looseKey(l.label) === loose);
  if (exact) return exact.code;
  for (const [pattern, target] of ALIASES) {
    if (!pattern.test(loose)) continue;
    const hit = lines.find((l) => looseKey(l.label).startsWith(target));
    if (hit) return hit.code;
  }
  return null;
}
