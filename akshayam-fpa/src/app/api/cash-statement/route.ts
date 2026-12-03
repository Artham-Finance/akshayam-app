import { NextResponse } from "next/server";
import { z } from "zod";
import { apiGuard } from "@/lib/auth/dal";
import { query } from "@/lib/db";
import { getEntity } from "@/lib/entity";
import { fyMonths } from "@/lib/period";
import { ledgerWrittenTo } from "@/lib/reporting-period";
import { STATIC_LINE_CODES, lastActualMonthKey } from "@/lib/cash-statement-calc";

export const runtime = "nodejs";

const Body = z.object({
  fy: z.number().int(),
  /** "2026-12" */
  month: z.string().regex(/^\d{4}-\d{2}$/),
  line: z.string(),
  /** the amount as shown on the statement; null clears the cell back to its default */
  amount: z.number().finite().nullable(),
});

/**
 * Key a forecast cell of the cash statement, or clear it back to its budget-based default.
 *
 * Only a company's own statement, and only a month after the last one the ledger has posted - an
 * actual month is the ledger's and cannot be typed over.
 */
export async function PUT(request: Request) {
  const { user, denied } = await apiGuard("expenses.record");
  if (denied) return denied;

  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await request.json());
  } catch {
    return NextResponse.json({ error: "Malformed request." }, { status: 400 });
  }
  // A line of the statement: a fixed one, a vertical of receipts, or a head of expense. The parent
  // "customers" is the sum of its verticals and holds no figure of its own.
  const known =
    (STATIC_LINE_CODES.includes(body.line) && body.line !== "customers") ||
    /^customers:[\w&. -]{1,40}$/.test(body.line) ||
    /^head:.{1,120}$/.test(body.line) ||
    /^vh:.{1,120}$/.test(body.line) ||
    /^other:.{1,120}$/.test(body.line);
  if (!known) {
    return NextResponse.json({ error: "That is not a line of the statement." }, { status: 400 });
  }

  try {
    const entity = await getEntity();
    if (entity.isGroup || entity.verticalIds) {
      return NextResponse.json(
        { error: "The group's statement is the sum of its companies; key a company's." },
        { status: 400 },
      );
    }
    const month = fyMonths(body.fy).find((m) => m.key === body.month);
    if (!month) return NextResponse.json({ error: "That month is not in the year." }, { status: 400 });

    const writtenTo = await ledgerWrittenTo(entity.memberIds, body.fy);
    const lastActual = lastActualMonthKey(writtenTo, fyMonths(body.fy)[0].key);
    if (lastActual && body.month <= lastActual) {
      return NextResponse.json(
        { error: "That month is an actual: it comes from the ledger and cannot be keyed." },
        { status: 400 },
      );
    }

    if (body.amount === null) {
      await query("delete from cash_forecast_inputs where entity_id = $1 and month = $2 and line_code = $3", [
        entity.id,
        month.start,
        body.line,
      ]);
    } else {
      await query(
        `insert into cash_forecast_inputs (entity_id, month, line_code, amount, updated_by)
         values ($1, $2, $3, $4, $5)
         on conflict (entity_id, month, line_code)
         do update set amount = excluded.amount, updated_by = excluded.updated_by, updated_at = now()`,
        [entity.id, month.start, body.line, Math.round(body.amount * 100) / 100, user.id],
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not save the figure.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
