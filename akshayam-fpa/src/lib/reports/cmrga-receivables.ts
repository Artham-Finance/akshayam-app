import { query, queryOne } from "@/lib/db";
import { getVerticalsInScope, verticalScope, type Entity } from "@/lib/entity";
import { ROWS, scorecardRowCodeFor } from "@/lib/reports/scorecard";

/**
 * CMRGA's receivables, shifted to other verticals (see 076_cmrga_receivable_transfers.sql).
 *
 * Capital Markets Readiness & Governance Assurance no longer continues, and each of its open
 * invoices as at the list date was given to a vertical. Two things follow:
 *
 *  - the MAK meeting's "CMRGA receivables" tab lists the invoices, a vertical seeing only the
 *    ones shifted to it - the same vertical limit every other tab follows;
 *  - a receipt on one of these invoices after the list date is the collection of the vertical
 *    it was shifted to (the ingest credits it there), so that vertical's actual collection is
 *    its own plus what it collects from CMRGA's receivables. `cmrgaCollected` is that second
 *    part, for the footnote that says so.
 *
 * A customer pays net of the tax it deducts (TDS) and the books clear the invoice for the cash
 * plus that TDS, so the TDS is counted as settled here too (it is not a collection: no money
 * came in for it, and it stays out of the verticals' collections). Without it an invoice whose
 * customer deducted TDS would show the TDS as still open on the list while the receivables show
 * it closed. A receipt's TDS is the TDS account debited on that receipt in the ledger, shared
 * over the invoices it was applied to by what was applied to each.
 */

export interface CmrgaInvoice {
  invoiceNumber: string;
  invoiceDate: string | null;
  dueDate: string | null;
  customer: string;
  /** the age in days, as the shifted list gave it */
  ageDays: number | null;
  invoiceValue: number;
  /** what was open when the receivables were shifted */
  balance: number;
  /** what has come in on the invoice since, up to the week */
  collected: number;
  /** the TDS the customer deducted on its receipts since, up to the week: settled, though no cash came in for it */
  tds: number;
  /** settled in the books by a credit note, a customer credit or a receipt not in the upload: parked, see `parked` */
  parkedOther: number;
  /** the latest date a receipt came in */
  collectedOn: string | null;
  /** what is still open */
  balanceNow: number;
  /**
   * What the receivables themselves (the AR snapshot, the real data) show open on the invoice
   * at the snapshot date, or null while there is no snapshot dated on or after the shift.
   */
  books: number | null;
  /** the shifted balance less the receipts up to that snapshot date - what `books` should be */
  expected: number;
}

export interface CmrgaVertical {
  verticalId: number;
  label: string;
  invoices: CmrgaInvoice[];
  balance: number;
  collected: number;
  tds: number;
  parkedOther: number;
  balanceNow: number;
  books: number | null;
  expected: number;
}

/** A difference with a known reason, parked in a column of its own so the table tallies with the receivables. */
export interface CmrgaParked {
  invoiceNumber: string;
  customer: string;
  amount: number;
  kind: "credit_note" | "tds" | "no_receipt" | "paid_before";
  reason: string;
}

/** An invoice on which the receivables and the list disagree. */
export interface CmrgaMismatch {
  invoiceNumber: string;
  customer: string;
  expected: number;
  books: number;
  /** why the two differ, as far as the data shows */
  kind: "credit_note" | "tds" | "no_receipt" | "books_higher" | "other";
  /** the reason in words: a credit note, TDS, no receipt in the upload... */
  reason: string;
}

export interface CmrgaReceivablesResult {
  /** the date the receivables were shifted as at */
  asOf: string | null;
  /**
   * The date the collections, TDS and balance now are read up to: the receivables snapshot the check compares
   * with, so "balance now" and "per receivables" are always of the same date; the week's end where there is no
   * snapshot yet.
   */
  asAt: string;
  verticals: CmrgaVertical[];
  balance: number;
  collected: number;
  tds: number;
  parkedOther: number;
  balanceNow: number;
  /**
   * The check that the list stays true to the real receivables: the balance the AR snapshot
   * (the GL date's receivables) shows on these invoices, against the shifted balance less what
   * has been collected up to that snapshot. They should always agree.
   */
  check: {
    /** the snapshot compared with; null when none is dated on or after the shift yet */
    booksAsOf: string | null;
    books: number;
    expected: number;
    difference: number;
    /** what is left that has no known reason */
    mismatches: CmrgaMismatch[];
    /** what was parked, with the reason: it is in the TDS and credit columns, not in the difference */
    parked: CmrgaParked[];
  };
}

const inr = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (iso: string) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return `${String(d.getUTCDate()).padStart(2, "0")} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}`;
};

export async function buildCmrgaReceivables(opts: {
  entity: Entity;
  /** the date the list is read up to: collections to this date, the receivables snapshot on or before it */
  weekEnd: string;
  /** narrow to one vertical, where the page has picked one */
  verticalId?: number | null;
}): Promise<CmrgaReceivablesResult> {
  const { entity, weekEnd, verticalId = null } = opts;
  const scoped = await getVerticalsInScope(entity);
  const ids = scoped.map((v) => v.id).filter((id) => verticalId === null || id === verticalId);
  const rows =
    ids.length === 0
      ? []
      : await query<{
          to_vertical_id: number;
          invoice_number: string;
          invoice_date: string | null;
          due_date: string | null;
          customer_name: string;
          age_days: number | null;
          invoice_value: number;
          balance: number;
          as_of: string;
          collected: number;
          collected_on: string | null;
          books_as_of: string | null;
          books: number | null;
          tds: number;
        }>(
          // Only the verticals in view: a vertical's head sees what was shifted to them, nobody else's.
          `select t.to_vertical_id, t.invoice_number, t.invoice_date::text, t.due_date::text,
                  t.customer_name, t.age_days, t.invoice_value::float8, t.balance::float8,
                  t.as_of::text,
                  coalesce(r.amount, 0)::float8 as collected, r.last_on::text as collected_on,
                  sn.as_of::text as books_as_of,
                  case when sn.as_of is not null then coalesce(bk.bal, 0)::float8 end as books,
                  coalesce(td.tds, 0)::float8 as tds
             from receivable_transfers t
             -- the receivables snapshot at the GL date: the latest on or before the week, if it is
             -- dated on or after the shift (an older one cannot show the shift's effect)
             left join lateral (
               select max(o.as_of) as as_of
                 from ar_open_items o
                where o.entity_id = t.entity_id and o.as_of <= $2 and o.as_of >= t.as_of
             ) sn on true
             -- everything below is read up to that snapshot date, so the balance now and what the
             -- receivables show are of the same date; the week's end where there is no snapshot yet
             left join lateral (
               select sum(a.amount_base) as amount, max(p.payment_date) as last_on
                 from payment_allocations a
                 join payments p on p.id = a.payment_id
                where a.entity_id = t.entity_id and a.invoice_number = t.invoice_number
                  and p.payment_date > t.as_of and p.payment_date <= coalesce(sn.as_of, $2::date)
             ) r on true
             left join lateral (
               select sum(o.balance_base) as bal
                 from ar_open_items o
                where o.entity_id = t.entity_id and o.invoice_number = t.invoice_number
                  and o.as_of = sn.as_of
             ) bk on true
             -- the TDS the customer deducted on the receipts since the shift: the TDS accounts debited on the
             -- receipt in the ledger, shared over the invoices the receipt was applied to by what each got
             left join lateral (
               select sum(s.share) as tds
                 from (
                   select p.payment_date as d,
                          coalesce(g.tds, 0) * a.amount_base / nullif(f.fee, 0) as share
                     from payment_allocations a
                     join payments p on p.id = a.payment_id
                     left join lateral (
                       select sum(x.debit - x.credit) as tds
                         from gl_entries x join accounts xa on xa.id = x.account_id
                        where x.entity_id = a.entity_id and x.txn_type = 'customer_payment'
                          and x.txn_number = p.payment_number and xa.name ilike 'tds%'
                     ) g on true
                     left join lateral (
                       select sum(a2.amount_base) as fee
                         from payment_allocations a2
                        where a2.payment_id = p.id and not a2.is_reimbursement
                     ) f on true
                    where a.entity_id = t.entity_id and a.invoice_number = t.invoice_number
                      and not a.is_reimbursement
                      and p.payment_date > t.as_of and p.payment_date <= coalesce(sn.as_of, $2::date)
                 ) s
             ) td on true
            where t.entity_id = any($1::int[]) and t.to_vertical_id = any($3::int[])
            order by t.balance desc, t.invoice_number`,
          [entity.memberIds, weekEnd, ids],
        );

  const labelFor = (id: number) => {
    const v = scoped.find((x) => x.id === id);
    const rowCode = v ? scorecardRowCodeFor(v.code) : null;
    return (rowCode ? ROWS.find((r) => r.code === rowCode)?.label : null) ?? v?.name ?? "Vertical";
  };
  const order = (id: number) => {
    const v = scoped.find((x) => x.id === id);
    const code = v ? scorecardRowCodeFor(v.code) : null;
    const i = code ? ROWS.findIndex((r) => r.code === code) : -1;
    return i === -1 ? 999 : i;
  };

  const byVertical = new Map<number, CmrgaInvoice[]>();
  for (const r of rows) {
    const balance = Number(r.balance);
    const collected = Number(r.collected);
    const tds = Number(r.tds);
    const list = byVertical.get(r.to_vertical_id) ?? [];
    list.push({
      invoiceNumber: r.invoice_number,
      invoiceDate: r.invoice_date,
      dueDate: r.due_date,
      customer: r.customer_name,
      ageDays: r.age_days,
      invoiceValue: Number(r.invoice_value),
      balance,
      collected,
      tds,
      parkedOther: 0,
      collectedOn: r.collected_on,
      balanceNow: Math.max(0, balance - collected - tds),
      books: r.books === null ? null : Number(r.books),
      expected: balance - collected - tds,
    });
    byVertical.set(r.to_vertical_id, list);
  }

  // The check: the receivables against the list less what has been collected. A paisa of
  // rounding is not a difference.
  const everyInvoice = [...byVertical.values()].flat();
  const booksAsOf = rows.find((r) => r.books_as_of)?.books_as_of ?? null;
  const differing = booksAsOf ? everyInvoice.filter((i) => i.books !== null && Math.abs(i.books - i.expected) >= 0.5) : [];

  // A credit note applied against the invoice since the shift reduces what is open without any receipt.
  const creditNotes = new Map<string, string[]>();
  if (differing.length > 0 && booksAsOf) {
    const cn = await query<{ invoice_number: string; credit_note_number: string; d: string }>(
      `select x.invoice_number, x.credit_note_number, x.credit_note_date::text as d
         from (
           select invoice_number, credit_note_number, credit_note_date, entity_id from credit_note_register
           union
           select invoice_number, credit_note_number, credit_note_date, entity_id from credit_notes
         ) x
         join receivable_transfers t on t.entity_id = x.entity_id and t.invoice_number = x.invoice_number
        where x.entity_id = any($1::int[]) and x.invoice_number = any($2::text[])
          and x.credit_note_date > t.as_of and x.credit_note_date <= $3
        order by x.credit_note_date`,
      [entity.memberIds, differing.map((i) => i.invoiceNumber), booksAsOf],
    );
    for (const r of cn) {
      const list = creditNotes.get(r.invoice_number) ?? [];
      const label = `${r.credit_note_number} (${r.d})`;
      if (!list.includes(label)) list.push(label);
      creditNotes.set(r.invoice_number, list);
    }
  }

  // A receipt dated on or before the list date that was applied to the invoice: it was paid before the shift,
  // yet the list still carried it open.
  const earlier = new Map<string, string[]>();
  if (differing.length > 0 && booksAsOf) {
    const pr = await query<{ invoice_number: string; payment_number: string; d: string; amt: number }>(
      `select a.invoice_number, p.payment_number, p.payment_date::text as d, sum(a.amount_base)::float8 as amt
         from payment_allocations a
         join payments p on p.id = a.payment_id
         join receivable_transfers t on t.entity_id = a.entity_id and t.invoice_number = a.invoice_number
        where a.entity_id = any($1::int[]) and a.invoice_number = any($2::text[]) and p.payment_date <= t.as_of
        group by a.invoice_number, p.payment_number, p.payment_date
        order by p.payment_date`,
      [entity.memberIds, differing.map((i) => i.invoiceNumber)],
    );
    for (const r of pr) {
      const list = earlier.get(r.invoice_number) ?? [];
      list.push(`receipt ${r.payment_number} of ${inr(r.amt)} on ${day(r.d)}`);
      earlier.set(r.invoice_number, list);
    }
  }

  // Every difference with a known reason is parked in a column of its own (TDS, or credit / settled otherwise),
  // so the balance now tallies with the receivables; what is left has no reason and stays a difference.
  const TDS_RATES = [1, 2, 5, 10, 20]; // on the fee before GST (an invoice carries 18% GST over the fee)
  const parked: CmrgaParked[] = [];
  const mismatches: CmrgaMismatch[] = [];
  for (const i of differing) {
    const gap = i.expected - (i.books ?? 0); // positive: the list still has it open, the receivables do not
    const notes = creditNotes.get(i.invoiceNumber);
    const fee = i.balance / 1.18;
    const rate = TDS_RATES.find((r) => Math.abs((fee * r) / 100 - gap) <= 1);
    const park = (kind: CmrgaParked["kind"], reason: string) => {
      parked.push({ invoiceNumber: i.invoiceNumber, customer: i.customer, amount: gap, kind, reason });
      // TDS the customer deducted is plain "TDS deducted", whether or not the ledger tied it to the receipt.
      if (kind === "tds") i.tds += gap;
      else i.parkedOther = gap;
      i.expected -= gap;
      i.balanceNow = Math.max(0, i.balance - i.collected - i.tds - i.parkedOther);
    };
    const before = earlier.get(i.invoiceNumber);
    if (gap > 0 && before) {
      park(
        "paid_before",
        `paid before the shift (${before.join(", ")}), but the list still carried it open; the receivables rightly show it settled`,
      );
    } else if (gap > 0 && notes) {
      park("credit_note", `credit note ${notes.join(", ")} applied against it`);
    } else if (gap > 0 && i.collected > 0 && rate !== undefined) {
      park("tds", `TDS of ${rate}% deducted by the customer on the receipt, not tied to it in the ledger, counted as TDS deducted`);
    } else if (gap > 0 && i.collected === 0) {
      park("no_receipt", "settled in the books with no receipt in the payments upload: a customer credit applied, or a receipt not uploaded");
    } else {
      mismatches.push({
        invoiceNumber: i.invoiceNumber,
        customer: i.customer,
        expected: i.expected,
        books: i.books ?? 0,
        kind: gap < 0 ? "books_higher" : "other",
        reason:
          gap < 0
            ? "the receivables show more open than the list: a receipt or credit in the upload that the books do not have yet"
            : "not explained by a receipt, TDS or a credit note: check the invoice in Zoho",
      });
    }
  }

  const sumBooks = (invoices: CmrgaInvoice[]) =>
    invoices.some((i) => i.books === null) ? null : invoices.reduce((s, i) => s + (i.books ?? 0), 0);

  const verticals: CmrgaVertical[] = [...byVertical.entries()]
    .map(([verticalId, invoices]) => ({
      verticalId,
      label: labelFor(verticalId),
      invoices,
      balance: invoices.reduce((s, i) => s + i.balance, 0),
      collected: invoices.reduce((s, i) => s + i.collected, 0),
      tds: invoices.reduce((s, i) => s + i.tds, 0),
      parkedOther: invoices.reduce((s, i) => s + i.parkedOther, 0),
      balanceNow: invoices.reduce((s, i) => s + i.balanceNow, 0),
      books: sumBooks(invoices),
      expected: invoices.reduce((s, i) => s + i.expected, 0),
    }))
    .sort((a, b) => order(a.verticalId) - order(b.verticalId) || b.balance - a.balance);

  const all = verticals.flatMap((v) => v.invoices);
  const books = all.reduce((s, i) => s + (i.books ?? 0), 0);
  const expected = booksAsOf ? all.reduce((s, i) => s + i.expected, 0) : 0;

  return {
    asOf: rows[0]?.as_of ?? null,
    asAt: booksAsOf ?? weekEnd,
    verticals,
    balance: verticals.reduce((s, v) => s + v.balance, 0),
    collected: verticals.reduce((s, v) => s + v.collected, 0),
    tds: verticals.reduce((s, v) => s + v.tds, 0),
    parkedOther: verticals.reduce((s, v) => s + v.parkedOther, 0),
    balanceNow: verticals.reduce((s, v) => s + v.balanceNow, 0),
    check: { booksAsOf, books, expected, difference: books - expected, mismatches, parked },
  };
}

/**
 * What the verticals in view collected, between two dates, on the receivables shifted from
 * CMRGA - fee receipts, so the figure that is part of "actual collection" (reimbursement
 * recoveries are not). Null where nothing has been shifted to the view at all, so there is
 * no CMRGA note to make; zero where something has but nothing has come in over the window.
 */
export async function cmrgaCollected(
  entity: Entity,
  window: { start: string; end: string },
  verticalId: number | null = null,
): Promise<number | null> {
  const row = await queryOne<{ n: number; v: number }>(
    `select count(*)::int as n, coalesce(sum(r.amount), 0)::float8 as v
       from receivable_transfers t
       left join lateral (
         select sum(a.amount_base) as amount
           from payment_allocations a
           join payments p on p.id = a.payment_id
          where a.entity_id = t.entity_id and a.invoice_number = t.invoice_number
            and not a.is_reimbursement
            and p.payment_date > t.as_of
            and p.payment_date between $2 and $3
       ) r on true
      where t.entity_id = any($1::int[])
        and ($4::int is null or t.to_vertical_id = $4)
        ${verticalScope("$5", "t.to_vertical_id")}`,
    [entity.memberIds, window.start, window.end, verticalId, entity.verticalIds],
  );
  return (row?.n ?? 0) > 0 ? Number(row?.v ?? 0) : null;
}

/**
 * The same, for each vertical a CMRGA receivable was shifted to - for the MAK meeting's table,
 * one line under each such vertical's actual (zero included). A vertical none was shifted to has no entry.
 */
export async function cmrgaCollectedByVertical(
  entity: Entity,
  window: { start: string; end: string },
): Promise<Map<number, number>> {
  const rows = await query<{ vertical_id: number; v: number }>(
    `select t.to_vertical_id as vertical_id, coalesce(sum(r.amount), 0)::float8 as v
       from receivable_transfers t
       left join lateral (
         select sum(a.amount_base) as amount
           from payment_allocations a
           join payments p on p.id = a.payment_id
          where a.entity_id = t.entity_id and a.invoice_number = t.invoice_number
            and not a.is_reimbursement
            and p.payment_date > t.as_of
            and p.payment_date between $2 and $3
       ) r on true
      where t.entity_id = any($1::int[])
        ${verticalScope("$4", "t.to_vertical_id")}
      group by 1`,
    [entity.memberIds, window.start, window.end, entity.verticalIds],
  );
  return new Map(rows.map((r) => [r.vertical_id, Number(r.v)]));
}
