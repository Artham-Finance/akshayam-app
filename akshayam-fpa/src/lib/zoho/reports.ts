import type { GlParseResult, ParsedGlRow } from "@/lib/parse/gl";
import {
  verticalFromSalesperson,
  type ArParseResult,
  type CreditNoteParseResult,
  type InvoiceParseResult,
  type ParsedArRow,
  type ParsedCreditNoteRow,
  type ParsedInvoiceRow,
  type ParsedPaymentRow,
  type PaymentParseResult,
} from "@/lib/parse/sales";
import { toTag } from "@/lib/parse/workbook";
import type { Json, ZohoClient } from "@/lib/zoho/client";

/**
 * The five weekly reports, read from Zoho in the shape the Excel parsers produce, so they go
 * through the same commit functions as an upload.
 *
 * These are the reports behind Zoho's own Reports Center. They are not in Zoho's published API
 * reference, so nothing about a reply is taken on trust: each report must say it covers exactly the
 * dates asked for. That is not a formality - Customer Payments quietly answers for the current
 * month alone unless it is also told filter_by=PaymentDate.CustomDate.
 */

const PER_PAGE = 2000;
const MAX_PAGES = 100;

const columns = (group: string, fields: string) =>
  fields.split(" ").map((field) => ({ field, group }));

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === "" ? null : s;
}

function amount(value: unknown, what: string): number {
  if (value === null || value === undefined || value === "") return 0;
  const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, ""));
  if (!Number.isFinite(n)) throw new Error(`Zoho sent an amount that is not a number (${what}).`);
  return n;
}

function isoDate(value: unknown): string | null {
  const s = text(value);
  return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/** Every record carrying `key`, however deeply the report nests its groups. */
function records(node: unknown, key: string, out: Json[] = []): Json[] {
  if (Array.isArray(node)) {
    for (const item of node) records(item, key, out);
  } else if (node && typeof node === "object") {
    const o = node as Json;
    if (key in o) out.push(o);
    else for (const [k, v] of Object.entries(o)) if (k !== "page_context") records(v, key, out);
  }
  return out;
}

async function readReport<T>(
  zoho: ZohoClient,
  spec: {
    name: string;
    path: string;
    /** a field every record of this report has, and nothing around it does */
    key: string;
    from: string | null;
    to: string;
    params?: Record<string, string>;
    map: (row: Json) => T | null;
    onPage?: (page: Json) => void;
  },
): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await zoho.get(`reports/${spec.path}`, {
      ...(spec.from ? { from_date: spec.from } : {}),
      to_date: spec.to,
      per_page: String(PER_PAGE),
      page: String(page),
      ...spec.params,
    });
    const ctx = (body.page_context ?? {}) as Json;
    if (ctx.to_date !== spec.to || (spec.from && ctx.from_date !== spec.from)) {
      throw new Error(
        `${spec.name}: asked Zoho for ${spec.from ?? "all"} to ${spec.to} but it answered for ` +
          `${ctx.from_date ?? "?"} to ${ctx.to_date ?? "?"}.`,
      );
    }
    if (typeof ctx.has_more_page !== "boolean") {
      throw new Error(`${spec.name}: Zoho no longer says whether there are more pages.`);
    }
    spec.onPage?.(body);
    for (const row of records(body, spec.key)) {
      const mapped = spec.map(row);
      if (mapped) out.push(mapped);
    }
    if (!ctx.has_more_page) return out;
  }
  throw new Error(`${spec.name}: more than ${MAX_PAGES} pages, which cannot be right.`);
}

/** Split a span into calendar months, so a long ledger is read in parallel. */
export function monthsBetween(from: string, to: string): [string, string][] {
  const out: [string, string][] = [];
  let start = from;
  while (start <= to) {
    const [y, m] = start.split("-").map(Number);
    const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    out.push([start, end < to ? end : to]);
    start = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  }
  return out;
}

const source = (sheetName: string, cols: string[]) => ({
  sheetName: `Zoho Books API - ${sheetName}`,
  headerRow: 0,
  columns: cols,
});

export async function fetchGeneralLedger(zoho: ZohoClient, from: string, to: string): Promise<GlParseResult> {
  const cols =
    "date account_name transaction_details transaction_type entity_number reference_number debit credit net_amount";
  const accounts = new Map<string, string | null>();
  const verticals = new Set<string>();

  const months = await Promise.all(
    monthsBetween(from, to).map(([start, end]) =>
      readReport<ParsedGlRow>(zoho, {
        name: "General Ledger",
        path: "generalledgerdetails",
        key: "transaction_id",
        from: start,
        to: end,
        params: {
          cash_based: "false",
          show_tags: "true",
          select_columns: JSON.stringify(columns("report", cols)),
        },
        map: (r) => {
          const date = isoDate(r.date);
          const accountName = text(r.account_name);
          if (!date || !accountName) throw new Error("General Ledger: a row came without its date or account.");
          if (date < start || date > end) throw new Error(`General Ledger: a row dated ${date} is outside the period.`);
          let debit = amount(r.debit, "ledger debit");
          let credit = amount(r.credit, "ledger credit");
          if (debit === 0 && credit === 0) return null;
          // A negative debit is a credit in disguise, as in the Excel parser.
          if (debit < 0) [debit, credit] = [0, credit - debit];
          if (credit < 0) [debit, credit] = [debit - credit, 0];

          if (!Array.isArray(r.tag_options)) throw new Error("General Ledger: Zoho left the vertical column out.");
          const tag = (r.tag_options as Json[]).find((o) => Number(o.index) === 1);
          const vertical = tag && String(tag.tag_option_id) !== "-1" ? toTag(text(tag.tag_option_name)) : null;
          if (vertical) verticals.add(vertical);
          if (!accounts.has(accountName)) {
            accounts.set(accountName, text((r.account as Json | undefined)?.account_type));
          }
          return {
            date,
            accountName,
            vertical,
            description: text(r.transaction_details),
            txnType: text(r.transaction_type),
            txnNumber: text(r.entity_number),
            reference: text(r.reference_number),
            contactName: null, // the Excel export has none either
            debit,
            credit,
          };
        },
      }),
    ),
  );

  const rows = months.flat();
  const totalDebit = rows.reduce((s, r) => s + r.debit, 0);
  const totalCredit = rows.reduce((s, r) => s + r.credit, 0);
  if (Math.abs(totalDebit - totalCredit) > 1) {
    throw new Error(
      `General Ledger does not balance: debits ${totalDebit.toFixed(2)}, credits ${totalCredit.toFixed(2)}.`,
    );
  }
  return {
    rows,
    accounts,
    verticals,
    periodStart: from,
    periodEnd: to,
    totalDebit,
    totalCredit,
    warnings: [],
    detected: {
      ...source("General Ledger", cols.split(" ")),
      layout: "flat",
      dateOrder: "dmy",
      verticalColumn: "tag_options",
      accountTypeColumn: "account_type",
    },
  };
}

export async function fetchInvoices(zoho: ZohoClient, from: string, to: string): Promise<InvoiceParseResult> {
  const cols =
    "status date due_date invoice_number customer_name amount_without_tax salesperson_name exchange_rate currency_code";
  const verticals = new Set<string>();
  // A year at a time: four years of invoices are a dozen slow pages one after another.
  const spans: [string, string][] = [];
  for (let start = from; start <= to; ) {
    const next = `${Number(start.slice(0, 4)) + 1}${start.slice(4)}`;
    const end = new Date(Date.parse(`${next}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    spans.push([start, end < to ? end : to]);
    start = next;
  }
  const parts = await Promise.all(
    spans.map(([start, end]) =>
      readReport<ParsedInvoiceRow>(zoho, {
        name: "Invoice Details",
        path: "invoicedetails",
        key: "invoice_number",
        from: start,
        to: end,
        params: { select_columns: JSON.stringify(columns("invoice", cols)) },
        map: (r) => {
          const invoiceDate = isoDate(r.date);
          const invoiceNumber = text(r.invoice_number);
          const customerName = text(r.customer_name);
          if (!invoiceDate || !invoiceNumber || !customerName) {
            throw new Error("Invoice Details: a row came without its date, number or customer.");
          }
          if (!("amount_without_tax" in r)) throw new Error("Invoice Details: Zoho left the amount column out.");
          const salesperson = text(r.salesperson_name);
          const vertical = verticalFromSalesperson(salesperson);
          if (vertical) verticals.add(vertical);
          return {
            invoiceNumber,
            invoiceDate,
            dueDate: isoDate(r.due_date),
            customerName,
            vertical,
            salesperson,
            itemName: null,
            currency: text(r.currency_code) ?? "INR",
            exchangeRate: amount(r.exchange_rate, "invoice rate") || 1,
            amountBase: amount(r.amount_without_tax, "invoice amount"),
            // Without tax, as an uploaded file leaves it (its bcy_total column is not one the parser
            // reads). The ledger's own invoice values, which this is weighed against when a receipt
            // is split over several invoices, are without tax too.
            totalBase: amount(r.amount_without_tax, "invoice amount"),
            status: text(r.status),
          };
        },
      }),
    ),
  );
  return {
    rows: parts.flat(),
    verticals,
    periodStart: from,
    periodEnd: to,
    warnings: [],
    detected: source("Invoice Details", cols.split(" ")),
    // Hand-kept sheets: null leaves what was last uploaded alone.
    osbRows: null,
    revenueTransferRows: null,
  };
}

export async function fetchPayments(zoho: ZohoClient, from: string, to: string): Promise<PaymentParseResult> {
  const rows = await readReport<ParsedPaymentRow>(zoho, {
    name: "Payments Received",
    path: "customerpayments",
    key: "payment_number",
    from,
    to,
    params: { filter_by: "PaymentDate.CustomDate" },
    map: (r) => {
      const paymentDate = isoDate(r.date);
      const customerName = text(r.customer_name);
      if (!paymentDate || !customerName) throw new Error("Payments Received: a row came without its date or customer.");
      if (!("bcy_amount" in r)) throw new Error("Payments Received: Zoho left the amount column out.");
      const currency = text(r.currency_code) ?? "INR";
      const foreign = currency === "INR" ? 0 : amount(r.amount, "receipt in currency");
      return {
        paymentNumber: text(r.payment_number),
        paymentDate,
        customerName,
        invoiceNumber: text(r.invoice_number) ?? text(r.invoice_numbers),
        vertical: null,
        currency,
        amountBase: amount(r.bcy_amount, "receipt"),
        amountForeign: foreign > 0 ? foreign : null,
        unallocatedBase: amount(r.bcy_unused_amount, "unused receipt"),
        mode: text(r.payment_mode),
      };
    },
  });
  return {
    rows,
    verticals: new Set(),
    periodStart: from,
    periodEnd: to,
    warnings: [],
    detected: source("Payments Received", []),
  };
}

export async function fetchCreditNotes(zoho: ZohoClient, from: string, to: string): Promise<CreditNoteParseResult> {
  const cols =
    "status date creditnote_number customer_name bcy_total amount_without_tax salesperson_name exchange_rate currency_code";
  const verticals = new Set<string>();
  const seen = new Set<string>();
  const rows = await readReport<ParsedCreditNoteRow>(zoho, {
    name: "Credit Note Details",
    path: "creditnotedetails",
    key: "creditnote_number",
    from,
    to,
    params: {
      select_columns: JSON.stringify([...columns("creditnote", cols), ...columns("invoice", "invoice_number")]),
    },
    map: (r) => {
      const creditNoteNumber = text(r.creditnote_number);
      const creditNoteDate = isoDate(r.date);
      const customerName = text(r.customer_name);
      if (!creditNoteNumber || !creditNoteDate || !customerName) {
        throw new Error("Credit Note Details: a row came without its number, date or customer.");
      }
      if (!("amount_without_tax" in r)) throw new Error("Credit Note Details: Zoho left the amount column out.");
      const isPrimaryRow = !seen.has(creditNoteNumber);
      seen.add(creditNoteNumber);
      const vertical = verticalFromSalesperson(text(r.salesperson_name));
      if (vertical) verticals.add(vertical);
      return {
        creditNoteNumber,
        creditNoteDate,
        customerName,
        vertical,
        status: text(r.status),
        currency: text(r.currency_code) ?? "INR",
        exchangeRate: amount(r.exchange_rate, "credit note rate") || 1,
        amountBase: amount(r.amount_without_tax, "credit note amount"),
        totalBase: amount(r.bcy_total, "credit note total"),
        invoiceNumber: text((r.invoice as Json | undefined)?.invoice_number),
        isPrimaryRow,
      };
    },
  });
  return {
    rows,
    verticals,
    periodStart: from,
    periodEnd: to,
    totalCredited: rows.filter((r) => r.isPrimaryRow).reduce((s, r) => s + r.amountBase, 0),
    warnings: [],
    detected: source("Credit Note Details", cols.split(" ")),
  };
}

export async function fetchArAging(zoho: ZohoClient, asOf: string): Promise<ArParseResult> {
  const cols =
    "date due_date transaction_number entity status customer_name age amount balance salesperson_name amount_fcy balance_fcy currency_code";
  const verticals = new Set<string>();
  const creditSeen = new Set<string>();
  let reported: number | null = null;

  const rows = await readReport<ParsedArRow>(zoho, {
    name: "AR Aging Details",
    path: "aragingdetails",
    key: "transaction_number",
    from: null,
    to: asOf,
    params: {
      group_by: "none",
      select_columns: JSON.stringify([
        ...columns("report", cols),
        ...columns("contact", "unused_credits_receivable_amount_bcy"),
      ]),
    },
    onPage: (page) => {
      const total = (page.invoiceaging as Json | undefined)?.balance;
      if (typeof total === "number") reported = total;
    },
    map: (r) => {
      const customerName = text(r.customer_name);
      if (!customerName) throw new Error("AR Aging Details: a row came without its customer.");
      if (!("balance" in r)) throw new Error("AR Aging Details: Zoho left the balance column out.");
      const balanceBase = amount(r.balance, "balance due");
      const invoiceAmount = amount(r.amount, "invoice amount") || balanceBase;
      if (balanceBase === 0 && invoiceAmount === 0) return null;
      const currency = text(r.currency_code) ?? "INR";
      const foreign = amount(r.amount_fcy, "invoice in currency");
      const salesperson = text(r.salesperson_name);
      const vertical = verticalFromSalesperson(salesperson);
      if (vertical) verticals.add(vertical);
      // Repeated on each of the customer's invoices, and counted once.
      let unusedCredit = 0;
      const credit = amount(r.unused_credits_receivable_amount_bcy, "unused credit");
      if (credit !== 0 && !creditSeen.has(customerName)) {
        creditSeen.add(customerName);
        unusedCredit = credit;
      }
      return {
        invoiceNumber: text(r.transaction_number),
        invoiceDate: isoDate(r.date),
        dueDate: isoDate(r.due_date),
        customerName,
        vertical,
        salesperson,
        currency,
        exchangeRate: currency !== "INR" && foreign > 0 ? invoiceAmount / foreign : 1,
        invoiceAmount,
        balanceBase,
        unusedCredit,
      };
    },
  });

  const totalOutstanding = rows.reduce((s, r) => s + r.balanceBase, 0);
  if (reported !== null && Math.abs(reported - totalOutstanding) > 1) {
    throw new Error(
      `AR Aging Details: the invoices add up to ${totalOutstanding.toFixed(2)} but Zoho's own total is ` +
        `${(reported as number).toFixed(2)}.`,
    );
  }
  return {
    rows,
    verticals,
    asOf,
    totalOutstanding,
    warnings: [],
    detected: source("AR Aging Details", cols.split(" ")),
  };
}
