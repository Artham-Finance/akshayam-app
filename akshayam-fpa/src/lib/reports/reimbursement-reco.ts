import { query } from "@/lib/db";
import { verticalScope, type Entity } from "@/lib/entity";
import { extractRiRefs, normaliseRiRef } from "@/lib/parse/reimbursement-bills";

/**
 * RE / RI reconciliation.
 *
 * RE (a reimbursable expense, booked as a bill against a client cost - almost
 * always a credit-card statement line) is only ever visible at the RI number
 * a person typed into that bill line's own description; nothing structural
 * ties the two together. RI (the invoice recovering it) is already a clean,
 * numbered posting in the ledger - "Reimbursement Income", txn_type
 * 'invoice', its own txn_number.
 *
 * So the match is by that one shared reference, normalised (upper-cased,
 * punctuation stripped) so "RI-2627-0008" and "RI 2627 0008" are the same
 * key, and matched separately within each entity - RBJV's RI-2627-0008 is
 * not Akshayam's. A credit note against an already-raised RI (its own
 * txn_number starts "RICN") is not a fresh RI raised, so it is left out of
 * the RI side entirely rather than read as a second, contradictory invoice.
 *
 * RE has three sources, not one. Most of it is credit-card bill lines (the
 * item-wise Bills upload). Petty cash is reimbursed by posting a journal
 * entry straight to the same expense account, with the RI number typed into
 * *that* entry's own description instead ("PETTY_APRIL-011 stamp paper
 * RI-2627-0028") - confirmed against RBJV's ledger, where 36 of 38 such
 * journal entries carry one; read directly off gl_entries, no upload needed.
 * The third is a reimbursement paid straight from the bank ("expense" in
 * Zoho's own Transaction Type) - the General Ledger's description for one of
 * these is just the bank account's own name, nothing to extract, so it sat
 * unrepresented until the Account Transactions upload (reimbursement_expense_lines)
 * started carrying the RI number from that report's own Reference Number
 * column instead - confirmed against a real posting. This source carries no
 * vertical of its own, so a vertical-slice login is shown a bank-paid line
 * only once it is matched, borrowing the vertical the matching RI is itself
 * tagged with - the only place that information exists. An unmatched
 * bank-paid line has no RI to borrow a vertical from at all, so it cannot be
 * placed in any one slice's worklist and is left out of it entirely; it still
 * appears in the company-wide view.
 *
 * One RE line can name more than one RI ("CDSL- RI-2627-0013, RI-2627-0042"
 * is a real one) and is shown once per reference it matches; an RI matched by
 * more than one RE line is shown against each of them, since two people
 * billing the same client cost is exactly the kind of thing this view exists
 * to surface, not hide.
 *
 * "RI not raised" is not one thing. An RE line can fail to match for three
 * different reasons, and only one of them is actually "go raise the RI":
 *
 *   - no RI number was typed on the line at all - a data-entry gap, not a
 *     billing gap;
 *   - the number names a *different* financial year than the one being
 *     reconciled (its own "RI-2526-..." vs this year's "RI-2627-..."), which
 *     this app cannot verify without that year's ledger loaded;
 *   - the number is for this year and genuinely is not on the ledger - the
 *     one case that is actually an outstanding RI to raise.
 *
 * A VOID invoice is never considered. An RI that was voided in Zoho has no
 * posting on the ledger, so a cost naming it would sit in the first group for
 * good; it is read off the Invoice Details register (status "void") and left
 * out of every group, on either side of the match.
 *
 * Lumping all three together buries the real worklist under noise this tool
 * cannot resolve on its own, so they are split by the reference's own FY code
 * rather than left for a reader to triage by eye.
 */

export interface RecoRow {
  status: "matched" | "re_needs_ri" | "re_not_tagged" | "re_prior_year" | "ri_only";
  entityName: string;
  riRef: string | null;
  reDate: string | null;
  reAmount: number | null;
  reVendor: string | null;
  reCustomer: string | null;
  reDescription: string | null;
  riDate: string | null;
  riAmount: number | null;
  riCustomer: string | null;
}

export interface ReimbursementRecoResult {
  matched: RecoRow[];
  /** has a reference for this financial year, but no matching RI was found - the real worklist */
  reNeedsRi: RecoRow[];
  /** no RI number was typed on the line at all */
  reNotTagged: RecoRow[];
  /** names a reference from a different financial year - unverifiable without that year's ledger */
  rePriorYear: RecoRow[];
  riOnly: RecoRow[];
  totals: {
    matchedCount: number;
    matchedAmount: number;
    reNeedsRiCount: number;
    reNeedsRiAmount: number;
    reNotTaggedCount: number;
    reNotTaggedAmount: number;
    rePriorYearCount: number;
    rePriorYearAmount: number;
    riOnlyCount: number;
    riOnlyAmount: number;
  };
}

/** "RI-2627-0038" / "RI-AKS-2627-0008" -> "2627"; null when the shape is not recognised. */
function fyCodeOf(ref: string): string | null {
  const m = /^RI-(?:AKS-)?(\d{4})-/i.exec(ref);
  return m ? m[1] : null;
}

/** fyStartYear 2026 -> "2627", the code Zoho's own RI numbering uses for that year. */
function currentFyCode(fyStartYear: number): string {
  return `${String(fyStartYear).slice(-2)}${String(fyStartYear + 1).slice(-2)}`;
}

interface ReRow {
  entity_id: number;
  entity_name: string;
  bill_date: string;
  vendor_name: string | null;
  bill_number: string | null;
  description: string | null;
  customer_name: string | null;
  amount: string;
  ri_references: string[];
}

interface PettyCashRow {
  entity_id: number;
  entity_name: string;
  txn_date: string;
  description: string | null;
  amount: string;
}

interface BankPaidRow {
  entity_id: number;
  entity_name: string;
  txn_date: string;
  description: string | null;
  reference: string | null;
  amount: string;
  ri_references: string[];
}

/** A reimbursable expense from either source, in the one shape the matching loop reads. */
interface ReCandidate {
  entity_id: number;
  entity_name: string;
  date: string;
  vendor: string | null;
  customer: string | null;
  description: string | null;
  amount: number;
  ri_references: string[];
}

interface RiRow {
  entity_id: number;
  entity_name: string;
  txn_date: string;
  txn_number: string | null;
  description: string | null;
  amount: string;
  vertical_id: number | null;
}

export async function buildReimbursementReco(opts: {
  entity: Entity;
  start: string;
  end: string;
  fyStartYear: number;
}): Promise<ReimbursementRecoResult> {
  const { entity, start, end, fyStartYear } = opts;
  const thisFyCode = currentFyCode(fyStartYear);

  const [reRows, pettyCashRows, bankPaidRows, riRows, voidRows] = await Promise.all([
    query<ReRow>(
      `select r.entity_id, e.name as entity_name, to_char(r.bill_date, 'YYYY-MM-DD') as bill_date,
              r.vendor_name, r.bill_number, r.description, r.customer_name, r.amount, r.ri_references
         from reimbursement_bill_lines r
         join entities e on e.id = r.entity_id
        where r.entity_id = any($1::int[]) and r.bill_date between $2 and $3
          ${verticalScope("$4", "r.vertical_id")}
        order by r.bill_date`,
      [entity.memberIds, start, end, entity.verticalIds],
    ),
    // Petty cash reimbursed by a journal straight to the expense account,
    // with the RI number in that entry's own description - see the module
    // docstring. Ordinary card "expense" postings are deliberately not read
    // here: confirmed against RBJV's ledger, none of them carry a narrative
    // an RI number could ever be extracted from.
    query<PettyCashRow>(
      `select g.entity_id, e.name as entity_name, to_char(g.txn_date, 'YYYY-MM-DD') as txn_date,
              g.description, g.debit as amount
         from gl_entries g
         join accounts a on a.id = g.account_id
         join entities e on e.id = g.entity_id
        where g.entity_id = any($1::int[]) and g.txn_date between $2 and $3
          and a.group_code = 'reimbursements' and a.name not ilike '%income%' and g.txn_type = 'journal'
          ${verticalScope("$4", "g.vertical_id")}
        order by g.txn_date`,
      [entity.memberIds, start, end, entity.verticalIds],
    ),
    // Bank-paid reimbursement, from the Account Transactions upload - see the
    // module docstring. The source ledger carries no vertical tag of its own,
    // so this is read for every vertical regardless of who is asking; which
    // of it a vertical-slice login actually gets shown is decided after
    // matching, against the vertical the matching RI carries.
    query<BankPaidRow>(
      `select r.entity_id, e.name as entity_name, to_char(r.txn_date, 'YYYY-MM-DD') as txn_date,
              r.description, r.reference, r.amount, r.ri_references
         from reimbursement_expense_lines r
         join entities e on e.id = r.entity_id
        where r.entity_id = any($1::int[]) and r.txn_date between $2 and $3
        order by r.txn_date`,
      [entity.memberIds, start, end],
    ),
    // Read for every vertical, unfiltered, for the same reason: a bank-paid
    // line has to be matched against RIs outside its own (non-existent)
    // vertical scope before that scope can even be known. Every other use of
    // this pool - matching a bill or petty-cash line, and the RI-only list -
    // is brought back into scope afterward by inScope() below.
    query<RiRow>(
      `select g.entity_id, e.name as entity_name, to_char(g.txn_date, 'YYYY-MM-DD') as txn_date,
              g.txn_number, g.description, g.credit as amount, g.vertical_id
         from gl_entries g
         join accounts a on a.id = g.account_id
         join entities e on e.id = g.entity_id
        where g.entity_id = any($1::int[]) and g.txn_date between $2 and $3
          and a.group_code = 'reimbursements' and a.name ilike '%income%' and g.txn_type = 'invoice'
        order by g.txn_date`,
      [entity.memberIds, start, end],
    ),
    // RI numbers voided in Zoho: every register row for the number says void.
    // The register is not bounded by the period - a bill dated one month can
    // name an RI raised and voided in another.
    query<{ entity_id: number; invoice_number: string }>(
      `select entity_id, invoice_number
         from invoice_register
        where entity_id = any($1::int[]) and invoice_number ilike 'RI-%'
        group by entity_id, invoice_number
       having bool_and(lower(coalesce(status, '')) = 'void')`,
      [entity.memberIds],
    ),
  ]);

  const voided = new Set(voidRows.map((r) => `${r.entity_id}|${normaliseRiRef(r.invoice_number)}`));

  // True once a row's vertical is known to be one this login can see -
  // always true for a company-wide login, since entity.verticalIds is then
  // null itself.
  const inScope = (verticalId: number | null): boolean =>
    entity.verticalIds === null ||
    (verticalId !== null && entity.verticalIds.includes(verticalId));

  const reCandidates: ReCandidate[] = [
    ...reRows.map((r) => ({
      entity_id: r.entity_id,
      entity_name: r.entity_name,
      date: r.bill_date,
      vendor: r.vendor_name,
      customer: r.customer_name,
      description: r.description,
      amount: Number(r.amount),
      ri_references: r.ri_references ?? [],
    })),
    ...pettyCashRows.map((r) => ({
      entity_id: r.entity_id,
      entity_name: r.entity_name,
      date: r.txn_date,
      vendor: "Petty cash",
      customer: null,
      description: r.description,
      amount: Number(r.amount),
      ri_references: extractRiRefs(r.description),
    })),
    ...bankPaidRows.map((r) => ({
      entity_id: r.entity_id,
      entity_name: r.entity_name,
      date: r.txn_date,
      vendor: "Bank payment",
      customer: null,
      description: r.description ?? r.reference,
      amount: Number(r.amount),
      ri_references: r.ri_references ?? [],
    })),
  ];

  interface RiEntry {
    entityId: number;
    entityName: string;
    date: string;
    txnNumber: string;
    amount: number;
    customer: string | null;
    verticalId: number | null;
    matched: boolean;
  }
  const riPool = new Map<string, RiEntry>();

  for (const r of riRows) {
    const raw = (r.txn_number ?? "").trim();
    // A credit note against an RI already raised - not a second RI to match.
    if (!raw || /^RICN/i.test(raw)) continue;
    let normalised = raw.toUpperCase();
    // A handful of income postings drop the "RI-" prefix on the way out of
    // Zoho; recovered here, before the punctuation strip, so it still lines
    // up with a properly-prefixed reference on the RE side.
    if (/^\d{3,4}-\d{3,4}$/.test(normalised)) normalised = `RI-${normalised}`;
    const key = `${r.entity_id}|${normaliseRiRef(normalised)}`;
    if (voided.has(key)) continue; // a voided RI is not an RI
    riPool.set(key, {
      entityId: r.entity_id,
      entityName: r.entity_name,
      date: r.txn_date,
      txnNumber: raw,
      amount: Number(r.amount),
      customer: r.description,
      verticalId: r.vertical_id,
      matched: false,
    });
  }

  const matched: RecoRow[] = [];
  const reNeedsRi: RecoRow[] = [];
  const reNotTagged: RecoRow[] = [];
  const rePriorYear: RecoRow[] = [];

  for (const re of reCandidates) {
    // A reference to a voided RI counts for nothing. A line that names only
    // voided RIs is not considered at all; one that names a voided and a live
    // RI is read as naming the live one.
    const named = re.ri_references;
    const refs = named.filter((ref) => !voided.has(`${re.entity_id}|${normaliseRiRef(ref)}`));
    if (named.length > 0 && refs.length === 0) continue;
    const isBankPaid = re.vendor === "Bank payment";
    let anyMatched = false;

    for (const ref of refs) {
      const ri = riPool.get(`${re.entity_id}|${normaliseRiRef(ref)}`);
      // Out of scope for this login is treated the same as no match at all -
      // this is what keeps a bill mistakenly naming another vertical's RI
      // from leaking that RI's date and amount into a slice login's view.
      if (!ri || !inScope(ri.verticalId)) continue;
      ri.matched = true;
      anyMatched = true;
      matched.push({
        status: "matched",
        entityName: re.entity_name,
        riRef: ri.txnNumber,
        reDate: re.date,
        reAmount: re.amount,
        reVendor: re.vendor,
        reCustomer: re.customer,
        reDescription: re.description,
        riDate: ri.date,
        riAmount: ri.amount,
        riCustomer: ri.customer,
      });
    }

    if (anyMatched) continue;

    // A bank-paid line that matched nothing in scope has no vertical of its
    // own to fall back on - unlike a bill or petty-cash line, which is
    // already known to belong to this slice from its own source record - so
    // it is left off this login's worklist entirely rather than guessed at.
    if (isBankPaid && entity.verticalIds !== null) continue;

    const row: RecoRow = {
      status: "re_needs_ri",
      entityName: re.entity_name,
      riRef: refs.length > 0 ? refs.join(", ") : null,
      reDate: re.date,
      reAmount: re.amount,
      reVendor: re.vendor,
      reCustomer: re.customer,
      reDescription: re.description,
      riDate: null,
      riAmount: null,
      riCustomer: null,
    };

    if (refs.length === 0) {
      reNotTagged.push({ ...row, status: "re_not_tagged" });
    } else if (refs.every((ref) => fyCodeOf(ref) !== null && fyCodeOf(ref) !== thisFyCode)) {
      // Every reference on the line names a different year - none of them
      // could possibly be found in this year's ledger, so this is a "cannot
      // verify" case, not a "still outstanding" one.
      rePriorYear.push({ ...row, status: "re_prior_year" });
    } else {
      reNeedsRi.push(row);
    }
  }

  const riOnly: RecoRow[] = [...riPool.values()]
    .filter((r) => !r.matched && inScope(r.verticalId))
    .map((r) => ({
      status: "ri_only",
      entityName: r.entityName,
      riRef: r.txnNumber,
      reDate: null,
      reAmount: null,
      reVendor: null,
      reCustomer: null,
      reDescription: null,
      riDate: r.date,
      riAmount: r.amount,
      riCustomer: r.customer,
    }));

  const sum = (rows: RecoRow[], pick: (r: RecoRow) => number | null) =>
    rows.reduce((s, r) => s + (pick(r) ?? 0), 0);

  return {
    matched,
    reNeedsRi,
    reNotTagged,
    rePriorYear,
    riOnly,
    totals: {
      matchedCount: matched.length,
      matchedAmount: sum(matched, (r) => r.reAmount),
      reNeedsRiCount: reNeedsRi.length,
      reNeedsRiAmount: sum(reNeedsRi, (r) => r.reAmount),
      reNotTaggedCount: reNotTagged.length,
      reNotTaggedAmount: sum(reNotTagged, (r) => r.reAmount),
      rePriorYearCount: rePriorYear.length,
      rePriorYearAmount: sum(rePriorYear, (r) => r.reAmount),
      riOnlyCount: riOnly.length,
      riOnlyAmount: sum(riOnly, (r) => r.riAmount),
    },
  };
}

/**
 * Whether any reimbursement bill line has ever been loaded for this entity -
 * narrowed to its own vertical(s) for a slice, so a team lead is not shown
 * the card on the strength of activity elsewhere in the company that their
 * own reconciliation would then show as empty.
 */
export async function hasReimbursementBillLines(
  memberIds: number[],
  verticalIds: number[] | null = null,
): Promise<boolean> {
  const row = await query<{ exists: boolean }>(
    `select exists(
       select 1 from reimbursement_bill_lines where entity_id = any($1::int[]) ${verticalScope("$2")}
     ) as exists`,
    [memberIds, verticalIds],
  );
  return row[0]?.exists ?? false;
}
