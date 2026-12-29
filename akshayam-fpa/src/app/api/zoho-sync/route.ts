import { NextResponse } from "next/server";
import { apiGuard } from "@/lib/auth/dal";
import { getEntity } from "@/lib/entity";
import { zohoConfigured } from "@/lib/zoho/client";
import { claimRun, closeStaleRuns, latestRuns, runSync, syncCompanies } from "@/lib/zoho/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The last run for the company in view. */
export async function GET() {
  const { denied } = await apiGuard("data.upload");
  if (denied) return denied;
  try {
    const entity = await getEntity();
    await closeStaleRuns();
    return NextResponse.json({ run: (await latestRuns(entity.id))[0] ?? null });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not read the sync." }, { status: 500 });
  }
}

/** ?mode=check compares with Zoho and changes nothing; ?mode=load replaces, as an upload does. */
export async function POST(request: Request) {
  const { user, denied } = await apiGuard("data.upload");
  if (denied) return denied;
  const mode = new URL(request.url).searchParams.get("mode");
  if (mode !== "check" && mode !== "load") {
    return NextResponse.json({ error: "Say what to do: ?mode=check or ?mode=load." }, { status: 400 });
  }
  if (!zohoConfigured()) {
    return NextResponse.json({ error: "Zoho Books is not connected on this server." }, { status: 409 });
  }
  try {
    const current = await getEntity();
    const entities = (await syncCompanies()).filter((e) => e.id === current.id);
    if (entities.length === 0) {
      return NextResponse.json({ error: "Switch to RBJV or Akshayam first." }, { status: 400 });
    }
    const runId = await claimRun({ trigger: "manual", mode, entityIds: [current.id], userId: user.id });
    if (runId === null) {
      return NextResponse.json({ error: "A sync is already running. Try again in a few minutes." }, { status: 409 });
    }
    void runSync(runId, { trigger: "manual", mode, entities, userId: user.id }).catch((err) => console.error("[zoho]", err));
    return NextResponse.json({ status: "started", runId });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not start." }, { status: 500 });
  }
}
