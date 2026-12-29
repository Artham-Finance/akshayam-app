import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { query, queryOne } from "@/lib/db";
import { emailConfigured, sendEmail } from "@/lib/email";
import { listAllEntities, type Entity } from "@/lib/entity";
import {
  commitArAging,
  commitCreditNotes,
  commitGeneralLedger,
  commitInvoices,
  commitPayments,
  type CommitResult,
  type FileMeta,
} from "@/lib/ingest";
import { kindTitle } from "@/lib/upload-kinds";
import { todayIst } from "@/lib/weekly";
import { ZohoClient, zohoConfigured, zohoOrg } from "@/lib/zoho/client";
import {
  fetchArAging,
  fetchCreditNotes,
  fetchGeneralLedger,
  fetchInvoices,
  fetchPayments,
} from "@/lib/zoho/reports";

/**
 * The Wednesday and Thursday evening sync from Zoho Books, and the same thing on demand.
 *
 *   load   reads the five weekly reports and loads them exactly as an upload would
 *   check  reads them and compares them with what is loaded; changes nothing
 *
 * All five reports of a company are read and checked before the first is loaded, so a report Zoho
 * will not give, or one that comes back short, leaves that company's figures as they were.
 */

/** Invoice history starts here: older invoices are still being paid. */
const INVOICES_FROM = "2022-04-01";
/** A report with less than this share of the rows it replaces is taken to be incomplete. */
const MIN_SHARE = 0.8;
const MAX_SCHEDULED_ATTEMPTS = 3;
const RETRY_AFTER_MIN = 20;
/** A run older than this was cut off by a restart. */
const STALE_AFTER_MIN = 30;

export type SyncMode = "load" | "check";
type Kind = "gl" | "invoices" | "credit_notes" | "payments" | "ar_aging";

export interface ReportOutcome {
  kind: Kind;
  title: string;
  from: string | null;
  to: string;
  /** rows and value read from Zoho */
  rows: number;
  total: number;
  /** what the app held for the same dates before this run */
  heldRows: number;
  heldTotal: number;
  notes: string[];
}

export interface EntityOutcome {
  entityId: number;
  company: string;
  ok: boolean;
  error?: string;
  reports: ReportOutcome[];
}

export interface SyncRun {
  id: number;
  trigger: "scheduled" | "manual";
  mode: SyncMode;
  status: "running" | "done" | "failed";
  entity_ids: number[];
  detail: EntityOutcome[];
  started_at: string;
  finished_at: string | null;
}

export function syncEnabled(): boolean {
  return process.env.ZOHO_SYNC_ENABLED === "true" && zohoConfigured();
}

/** 1 April of the financial year a date falls in. */
export function financialYearStart(date: string): string {
  const [y, m] = date.split("-").map(Number);
  return `${m >= 4 ? y : y - 1}-04-01`;
}

/** Wednesday or Thursday, in India. */
export function isSyncDay(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 3 || day === 4;
}

export async function syncCompanies(): Promise<Entity[]> {
  return (await listAllEntities()).filter((e) => !e.isGroup && e.verticalIds === null && zohoOrg(e.slug));
}

/* ---------- one run at a time ---------- */

export async function closeStaleRuns(): Promise<void> {
  await query(
    `update zoho_sync_runs
        set status = 'failed', finished_at = now(),
            detail = '[{"entityId":0,"company":"Sync","ok":false,"error":"Cut off by a restart of the app.","reports":[]}]'::jsonb
      where status = 'running' and started_at < now() - make_interval(mins => $1)`,
    [STALE_AFTER_MIN],
  );
}

/** Start a run, or null when another is still going. */
export async function claimRun(opts: {
  trigger: "scheduled" | "manual";
  mode: SyncMode;
  entityIds: number[];
  userId?: number | null;
}): Promise<number | null> {
  await closeStaleRuns();
  const row = await queryOne<{ id: number }>(
    `insert into zoho_sync_runs (run_date, trigger, mode, entity_ids, started_by)
     values ($1, $2, $3, $4, $5)
     on conflict ((true)) where status = 'running' do nothing
     returning id`,
    [todayIst(), opts.trigger, opts.mode, opts.entityIds, opts.userId ?? null],
  );
  return row?.id ?? null;
}

/** Whether today's scheduled sync still has to be started. */
export async function scheduledState(today: string): Promise<"due" | "wait" | "running" | "complete"> {
  await closeStaleRuns();
  const runs = await query<{ status: string; recent: boolean }>(
    `select status, coalesce(finished_at > now() - make_interval(mins => $2), false) as recent
       from zoho_sync_runs where trigger = 'scheduled' and run_date = $1`,
    [today, RETRY_AFTER_MIN],
  );
  if (runs.some((r) => r.status === "running")) return "running";
  if (runs.some((r) => r.status === "done") || runs.length >= MAX_SCHEDULED_ATTEMPTS) return "complete";
  return runs.some((r) => r.recent) ? "wait" : "due";
}

export async function latestRuns(entityId: number, limit = 1): Promise<SyncRun[]> {
  return query<SyncRun>(
    `select id, trigger, mode, status, entity_ids, detail,
            started_at::text as started_at, finished_at::text as finished_at
       from zoho_sync_runs where $1 = any(entity_ids) order by started_at desc limit $2`,
    [entityId, limit],
  );
}

/* ---------- what the app holds now ---------- */

const HELD: Record<Kind, string> = {
  gl: `select count(*)::int as n, coalesce(sum(debit), 0)::float8 as total
         from gl_entries where entity_id = $1 and txn_date between $2 and $3`,
  invoices: `select count(*)::int as n, coalesce(sum(total_base), 0)::float8 as total
               from invoice_register where entity_id = $1 and invoice_date between $2 and $3`,
  credit_notes: `select count(*)::int as n,
                        coalesce(sum(cn_total_base) filter (where is_primary_row), 0)::float8 as total
                   from credit_note_register where entity_id = $1 and credit_note_date between $2 and $3`,
  payments: `select count(*)::int as n, coalesce(sum(amount_base), 0)::float8 as total
               from payments where entity_id = $1 and payment_date between $2 and $3 and not is_osb`,
  ar_aging: `select count(*)::int as n, coalesce(sum(balance_base), 0)::float8 as total
               from ar_open_items where entity_id = $1 and as_of between $2 and $3 and not is_osb`,
};

async function held(kind: Kind, entityId: number, from: string, to: string) {
  const row = await queryOne<{ n: number; total: number }>(HELD[kind], [entityId, from, to]);
  return { rows: row?.n ?? 0, total: row?.total ?? 0 };
}

/** The accounts whose movement differs between Zoho and the app, largest first. */
async function ledgerDifferences(
  entityId: number,
  from: string,
  to: string,
  rows: { accountName: string; debit: number; credit: number }[],
): Promise<string[]> {
  const net = new Map<string, number>();
  for (const r of rows) net.set(r.accountName, (net.get(r.accountName) ?? 0) + r.debit - r.credit);
  const ours = await query<{ name: string; net: number }>(
    `select a.name, sum(g.debit - g.credit)::float8 as net
       from gl_entries g join accounts a on a.id = g.account_id
      where g.entity_id = $1 and g.txn_date between $2 and $3 group by a.name`,
    [entityId, from, to],
  );
  for (const r of ours) net.set(r.name, (net.get(r.name) ?? 0) - r.net);
  const off = [...net].filter(([, d]) => Math.abs(d) > 1).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  if (off.length === 0) return ["Every account agrees."];
  const list = off.slice(0, 5).map(([name, d]) => `${name} ${d > 0 ? "+" : "-"}${money(Math.abs(d))}`);
  return [`${off.length} account(s) differ (Zoho less app): ${list.join("; ")}${off.length > 5 ? "; ..." : ""}`];
}

const money = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 2 });

/* ---------- keeping what was read ---------- */

/** One cell of a CSV; text a spreadsheet would run as a formula is kept as text. */
function cell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Store the rows as read, so a figure can be traced to its source from the Download tab. */
async function keep(kind: Kind, company: string, to: string, rows: object[], userId: number | null): Promise<FileMeta> {
  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  const lines = [headers.join(",")];
  for (const row of rows) lines.push(Object.values(row).map(cell).join(","));
  const bytes = Buffer.from(`\uFEFF${lines.join("\r\n")}\r\n`, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const originalName = `Zoho sync - ${kindTitle(kind)} - ${company} - ${to}.csv`;
  const dir = process.env.UPLOAD_DIR ?? "./storage/uploads";
  let storedPath: string | null = null;
  try {
    await mkdir(dir, { recursive: true });
    storedPath = join(dir, `${sha256.slice(0, 12)}-${originalName.replace(/[^\w.\-]/g, "_")}`);
    await writeFile(storedPath, bytes);
  } catch {
    storedPath = null; // not fatal, as for an upload
  }
  return { originalName, byteSize: bytes.byteLength, sha256, storedPath, uploadedBy: userId };
}

/* ---------- a company ---------- */

async function loadCompany(entity: Entity, today: string, userId: number | null): Promise<ReportOutcome[]> {
  const zoho = new ZohoClient(zohoOrg(entity.slug)!);
  const year = financialYearStart(today);

  const gl = await fetchGeneralLedger(zoho, year, today);
  const [invoices, creditNotes, payments, aging] = await Promise.all([
    fetchInvoices(zoho, INVOICES_FROM, today),
    fetchCreditNotes(zoho, year, today),
    fetchPayments(zoho, year, today),
    fetchArAging(zoho, today),
  ]);

  const sum = <T,>(rows: T[], of: (r: T) => number) => rows.reduce((s, r) => s + of(r), 0);
  const plan: {
    kind: Kind;
    from: string;
    rows: object[];
    total: number;
    commit: (meta: FileMeta) => Promise<CommitResult>;
  }[] = [
    { kind: "gl", from: year, rows: gl.rows, total: gl.totalDebit, commit: (m) => commitGeneralLedger(entity.id, gl, m) },
    { kind: "invoices", from: INVOICES_FROM, rows: invoices.rows, total: sum(invoices.rows, (r) => r.totalBase), commit: (m) => commitInvoices(entity.id, invoices, m) },
    { kind: "credit_notes", from: year, rows: creditNotes.rows, total: sum(creditNotes.rows, (r) => (r.isPrimaryRow ? r.totalBase : 0)), commit: (m) => commitCreditNotes(entity.id, creditNotes, m) },
    { kind: "payments", from: year, rows: payments.rows, total: sum(payments.rows, (r) => r.amountBase), commit: (m) => commitPayments(entity.id, payments, m) },
    { kind: "ar_aging", from: today, rows: aging.rows, total: aging.totalOutstanding, commit: (m) => commitArAging(entity.id, aging, m) },
  ];

  // Everything is weighed before anything is replaced.
  const before = new Map<Kind, { rows: number; total: number }>();
  for (const p of plan) {
    const now = await held(p.kind, entity.id, p.from, today);
    before.set(p.kind, now);
    if (now.rows > 0 && p.rows.length < now.rows * MIN_SHARE) {
      throw new Error(
        `${kindTitle(p.kind)}: Zoho returned ${p.rows.length} row(s) where the app holds ${now.rows}. ` +
          "That looks incomplete, so nothing was loaded for this company.",
      );
    }
  }

  const out: ReportOutcome[] = [];
  for (const p of plan) {
    const was = before.get(p.kind)!;
    const notes: string[] = [];
    if (p.rows.length === 0) {
      notes.push("Zoho has none for these dates.");
    } else {
      let result: CommitResult;
      try {
        result = await p.commit(await keep(p.kind, entity.name, today, p.rows, userId));
      } catch (err) {
        const done = out.map((o) => o.title).join(", ") || "none";
        throw new Error(
          `${kindTitle(p.kind)} could not be loaded: ${err instanceof Error ? err.message : err}. Already loaded: ${done}.`,
        );
      }
      if (result.newAccounts.length > 0) notes.push(`New account(s): ${result.newAccounts.join(", ")}. Check Settings → Account mapping.`);
      if (result.newVerticals.length > 0) notes.push(`New vertical(s): ${result.newVerticals.join(", ")}. Check Settings → Verticals.`);
    }
    out.push({
      kind: p.kind,
      title: kindTitle(p.kind),
      from: p.kind === "ar_aging" ? null : p.from,
      to: today,
      rows: p.rows.length,
      total: p.total,
      heldRows: was.rows,
      heldTotal: was.total,
      notes,
    });
  }
  return out;
}

/** Compare Zoho with the last upload of each report, over the dates that upload covers. */
async function checkCompany(entity: Entity): Promise<ReportOutcome[]> {
  const zoho = new ZohoClient(zohoOrg(entity.slug)!);
  const today = todayIst();
  const year = financialYearStart(today);
  const last = await query<{ kind: Kind; to: string }>(
    `select distinct on (kind) kind::text as kind, period_end::text as to
       from uploads
      where entity_id = $1 and status = 'committed' and period_end is not null
        and kind::text = any($2::text[])
      order by kind, created_at desc`,
    [entity.id, ["gl", "invoices", "credit_notes", "payments", "ar_aging"]],
  );
  const until = new Map(last.map((r) => [r.kind, r.to]));

  const one = async (kind: Kind): Promise<ReportOutcome> => {
    const loadedTo = until.get(kind);
    const to = loadedTo && loadedTo < today ? loadedTo : today;
    const from = kind === "ar_aging" ? to : kind === "invoices" ? INVOICES_FROM : financialYearStart(to) < year ? financialYearStart(to) : year;
    const notes: string[] = loadedTo ? [] : ["Never uploaded, so there is nothing to compare with."];
    let rows = 0;
    let total = 0;
    if (kind === "gl") {
      const r = await fetchGeneralLedger(zoho, from, to);
      rows = r.rows.length;
      total = r.totalDebit;
      if (loadedTo) notes.push(...(await ledgerDifferences(entity.id, from, to, r.rows)));
    } else if (kind === "invoices") {
      const r = await fetchInvoices(zoho, from, to);
      rows = r.rows.length;
      total = r.rows.reduce((s, x) => s + x.totalBase, 0);
    } else if (kind === "credit_notes") {
      const r = await fetchCreditNotes(zoho, from, to);
      rows = r.rows.length;
      total = r.rows.reduce((s, x) => s + (x.isPrimaryRow ? x.totalBase : 0), 0);
    } else if (kind === "payments") {
      const r = await fetchPayments(zoho, from, to);
      rows = r.rows.length;
      total = r.rows.reduce((s, x) => s + x.amountBase, 0);
    } else {
      const r = await fetchArAging(zoho, to);
      rows = r.rows.length;
      total = r.totalOutstanding;
    }
    const now = await held(kind, entity.id, from, to);
    return {
      kind, title: kindTitle(kind), from: kind === "ar_aging" ? null : from, to,
      rows, total, heldRows: now.rows, heldTotal: now.total, notes,
    };
  };

  const out = [await one("gl")];
  out.push(...(await Promise.all((["invoices", "credit_notes", "payments", "ar_aging"] as Kind[]).map(one))));
  return out;
}

/* ---------- the run ---------- */

export async function runSync(
  runId: number,
  opts: { trigger: "scheduled" | "manual"; mode: SyncMode; entities: Entity[]; userId?: number | null },
): Promise<void> {
  const outcomes: EntityOutcome[] = [];
  const today = todayIst();
  // One company after the other: the box has little memory.
  for (const entity of opts.entities) {
    try {
      const reports =
        opts.mode === "load" ? await loadCompany(entity, today, opts.userId ?? null) : await checkCompany(entity);
      outcomes.push({ entityId: entity.id, company: entity.name, ok: true, reports });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`[zoho] ${opts.mode} ${entity.slug}: ${error}`);
      outcomes.push({ entityId: entity.id, company: entity.name, ok: false, error, reports: [] });
    }
  }
  const failed = outcomes.filter((o) => !o.ok);
  await query(
    `update zoho_sync_runs set status = $2, detail = $3::jsonb, finished_at = now() where id = $1`,
    [runId, failed.length > 0 ? "failed" : "done", JSON.stringify(outcomes)],
  );
  console.log(`[zoho] run ${runId} ${opts.trigger} ${opts.mode}: ${failed.length > 0 ? "failed" : "done"}`);
  if (opts.trigger === "scheduled" && failed.length > 0) await alertFailure(today, failed);
}

/** Tell someone once the evening's attempts are used up. Needs SMTP and ZOHO_SYNC_ALERT_TO. */
async function alertFailure(today: string, failed: EntityOutcome[]): Promise<void> {
  const to = process.env.ZOHO_SYNC_ALERT_TO?.trim();
  if (!to || !emailConfigured() || (await scheduledState(today)) !== "complete") return;
  const lines = failed.map((f) => `${f.company}: ${f.error}`);
  const intro = `The Zoho Books sync of ${today} did not complete. Please upload the reports by hand, or try Sync now on the Upload page.`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  try {
    await sendEmail({
      to,
      subject: `Zoho Books sync failed - ${today}`,
      text: [intro, "", ...lines].join("\n"),
      html: `<p>${esc(intro)}</p><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`,
    });
  } catch (err) {
    console.error("[zoho] could not send the failure email:", err instanceof Error ? err.message : err);
  }
}
