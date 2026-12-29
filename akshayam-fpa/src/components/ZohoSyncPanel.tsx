"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Card, CardTitle, Notice } from "@/components/ui";
import type { SyncRun } from "@/lib/zoho/sync";

const inr = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const when = (s: string) =>
  new Date(s).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });

/** Zoho Books, read by the app itself: compare first, or load now. */
export function ZohoSyncPanel({
  entityId,
  company,
  initial,
  schedule,
}: {
  entityId: number;
  company: string;
  initial: SyncRun | null;
  /** the automatic sync in words, or null while it is off */
  schedule: string | null;
}) {
  const router = useRouter();
  const [run, setRun] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const running = run?.status === "running";

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(async () => {
      try {
        const res = await fetch("/api/zoho-sync", { cache: "no-store" });
        const body = (await res.json()) as { run?: SyncRun | null };
        if (!res.ok || !body.run) return;
        setRun(body.run);
        if (body.run.status !== "running") router.refresh();
      } catch {
        // a dropped poll: the next one will do
      }
    }, 5_000);
    return () => clearInterval(timer);
  }, [running, router]);

  async function start(mode: "check" | "load") {
    setConfirming(false);
    setStarting(true);
    setError(null);
    try {
      const res = await fetch(`/api/zoho-sync?mode=${mode}`, { method: "POST" });
      const body = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? "Could not start the sync.");
      const latest = (await (await fetch("/api/zoho-sync", { cache: "no-store" })).json()) as { run?: SyncRun | null };
      setRun(latest.run ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the sync.");
    } finally {
      setStarting(false);
    }
  }

  const busy = running || starting;
  const mine = run?.detail.find((d) => d.entityId === entityId) ?? run?.detail.find((d) => !d.ok);
  const button = "rounded-md px-3.5 py-2 text-[12.5px] font-medium disabled:cursor-wait disabled:opacity-60";

  return (
    <Card>
      <CardTitle hint={schedule ?? "Automatic sync is off"}>Zoho Books sync</CardTitle>
      <p className="text-[12.5px] leading-relaxed text-ink-muted">
        Reads General Ledger, Invoice Details, Credit Notes, Payments Received and AR Aging for {company} straight from
        Zoho Books. The other reports below are still uploaded by hand.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy} onClick={() => void start("check")} className={`${button} border border-line text-ink`}>
          Compare with Zoho
        </button>
        {confirming ? (
          <>
            <span className="text-[12.5px] text-ink">Replace {company}&apos;s figures with Zoho&apos;s?</span>
            <button type="button" disabled={busy} onClick={() => void start("load")} className={`${button} bg-navy text-ink-invert`}>
              Yes, sync
            </button>
            <button type="button" onClick={() => setConfirming(false)} className={`${button} text-ink-muted`}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={() => setConfirming(true)} className={`${button} bg-navy text-ink-invert`}>
            Sync now
          </button>
        )}
        <span aria-live="polite" className="text-[12px] text-ink-faint">
          {busy ? "Reading Zoho Books. This takes a few minutes; you can leave this page." : ""}
        </span>
      </div>

      {error && <div className="mt-3"><Notice tone="negative">{error}</Notice></div>}

      {run && !running && (
        <div className="mt-4 space-y-2">
          <p className="text-[12px] text-ink-faint">
            {run.mode === "check" ? "Last comparison" : "Last sync"}: {when(run.finished_at ?? run.started_at)}
            {run.trigger === "scheduled" ? " (automatic)" : ""}
          </p>
          {mine && !mine.ok && <Notice tone="negative" title="It did not complete">{mine.error}</Notice>}
          {mine && mine.reports.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-left text-[12.5px]">
                <thead className="text-ink-faint">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium">Report</th>
                    <th className="py-1.5 pr-3 font-medium">Dates</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Zoho</th>
                    <th className="py-1.5 pr-3 text-right font-medium">{run.mode === "check" ? "App" : "App, before"}</th>
                    <th className="py-1.5 text-right font-medium">Difference</th>
                  </tr>
                </thead>
                <tbody>
                  {mine.reports.map((r) => (
                    <tr key={r.kind} className="border-t border-line align-top text-ink">
                      <td className="py-2 pr-3">
                        {r.title}
                        {r.notes.map((n) => <p key={n} className="text-[11.5px] text-ink-faint">{n}</p>)}
                      </td>
                      <td className="whitespace-nowrap py-2 pr-3">{r.from ? `${r.from} to ${r.to}` : `As of ${r.to}`}</td>
                      <td className="py-2 pr-3 text-right">{inr(r.total)}<p className="text-[11.5px] text-ink-faint">{r.rows.toLocaleString("en-IN")} rows</p></td>
                      <td className="py-2 pr-3 text-right">{inr(r.heldTotal)}<p className="text-[11.5px] text-ink-faint">{r.heldRows.toLocaleString("en-IN")} rows</p></td>
                      <td className="py-2 text-right">{Math.abs(r.total - r.heldTotal) < 1 ? "None" : inr(r.total - r.heldTotal)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
