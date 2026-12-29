import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { todayIst } from "@/lib/weekly";
import { claimRun, isSyncDay, runSync, scheduledState, syncCompanies, syncEnabled } from "@/lib/zoho/sync";
import { syncSecret } from "@/lib/zoho/sync-secret";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Asked every minute by the app's own timer on a sync evening; nobody else holds the secret. */
export async function POST(request: Request) {
  const given = Buffer.from(request.headers.get("x-zoho-sync-secret") ?? "");
  const secret = Buffer.from(syncSecret());
  if (given.length !== secret.length || !timingSafeEqual(given, secret)) {
    return NextResponse.json({ error: "Not allowed." }, { status: 403 });
  }
  try {
    const today = todayIst();
    if (!syncEnabled()) return NextResponse.json({ status: "disabled" });
    if (!isSyncDay(today)) return NextResponse.json({ status: "not-a-sync-day" });
    const state = await scheduledState(today);
    if (state !== "due") return NextResponse.json({ status: state });
    const entities = await syncCompanies();
    const runId = await claimRun({ trigger: "scheduled", mode: "load", entityIds: entities.map((e) => e.id) });
    if (runId === null) return NextResponse.json({ status: "busy" });
    // Takes minutes: left to run, and its outcome is in zoho_sync_runs.
    void runSync(runId, { trigger: "scheduled", mode: "load", entities }).catch((err) => console.error("[zoho]", err));
    return NextResponse.json({ status: "started", runId });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not start." }, { status: 500 });
  }
}
