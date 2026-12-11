import { getCurrentAccess } from "@/lib/auth/access";
import { hasPermission } from "@/lib/auth/permissions";
import { cardSettlementSchema, closedAnywayNote, unfinishedMessage, type CardSettlement } from "@/lib/closeout/card-settlement";
import { dayCloseoutSchema, saveCloseoutSchema } from "@/lib/closeout/schemas";
import { logger } from "@/lib/logging/logger";
import { readPaymentConnection } from "@/lib/payments/config";
import { createServiceSupabaseClient, createServerSupabaseClient } from "@/lib/supabase/server";

/**
 * POS → Close Out: the day's sales, payments by card brand, online orders on
 * their own, and the cash count (GET ?day=YYYY-MM-DD, default today).  POST
 * counts the cash, closes the open drawer and keeps the close out on file.
 */
export const dynamic = "force-dynamic";

type ServerClient = Awaited<ReturnType<typeof createServerSupabaseClient>>;

/**
 * The day's Payarc cards as Payarc settles them, and the delivery cards whose
 * tip is not on the card yet (owner, 2026-12-11: one close out does it all).
 * null when the database is from before 20270105080000 — the close out then
 * works exactly as before.
 */
async function readCardSettlement(supabase: ServerClient, day: string): Promise<CardSettlement | null | "error"> {
  const { data, error } = await supabase.rpc("wayne_day_card_settlement", { target_day: day });
  if (error) {
    if (error.code === "PGRST202" || error.code === "42883") return null;
    logger.warn("pos.card_settlement_failed", { code: error.code });
    return "error";
  }
  const parsed = cardSettlementSchema.safeParse(data);
  if (!parsed.success) { logger.warn("pos.card_settlement_unreadable", {}); return "error"; }
  return parsed.data;
}

function allowed(access: Awaited<ReturnType<typeof getCurrentAccess>>) {
  return hasPermission(access, "pos.access") && (hasPermission(access, "cash.manage") || hasPermission(access, "reports.view"));
}

export async function GET(request: Request) {
  const access = await getCurrentAccess();
  if (!allowed(access)) return Response.json({ error: "Only a manager can see the close out." }, { status: 403 });
  const day = new URL(request.url).searchParams.get("day");
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.rpc("wayne_day_closeout", { target_day: day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null });
  if (error) {
    logger.error("pos.closeout_failed", new Error(error.message), { code: error.code });
    const missing = error.code === "PGRST202" || error.code === "42883";
    return Response.json({ error: missing ? "The close out isn't set up in the database yet (migration 20261030090000_day_closeout)." : "The close out is unavailable. Try again." }, { status: 503 });
  }
  // Owner tips already taken out of the drawer by an earlier close out today (owner, 2026-10-20).
  const reportDay = typeof (data as { day?: unknown } | null)?.day === "string" ? (data as { day: string }).day : null;
  const paidOut = reportDay ? await supabase.rpc("wayne_owner_tips_paid_out", { target_day: reportDay }) : null;
  let bankPayout;
  const connection = access?.workspace_id && access.location_id
    ? await readPaymentConnection("online", { workspaceId: access.workspace_id, locationId: access.location_id })
    : null;
  // This panel queues Stripe bank payouts; it cannot settle a Payarc batch.
  if (connection?.provider === "stripe" && access?.workspace_id && access.location_id && reportDay) {
    const service = createServiceSupabaseClient();
    const [control, batches] = await Promise.all([
      service.from("closeout_payout_control").select("enabled,start_business_date").eq("workspace_id", access.workspace_id).eq("location_id", access.location_id).maybeSingle(),
      service.from("closeout_bank_payouts").select("id,state,gross_cents,refund_cents,fee_cents,net_cents,arrival_date,message,stripe_payout_id").eq("workspace_id", access.workspace_id).eq("location_id", access.location_id).eq("business_date", reportDay).order("created_at"),
    ]);
    if (control.error || batches.error) return Response.json({ error: "The bank payout status could not be loaded. Try again." }, { status: 503 });
    bankPayout = { enabled: control.data?.enabled ?? false, start_business_date: control.data?.start_business_date ?? null, batches: batches.data ?? [] };
  }
  const settlement = reportDay ? await readCardSettlement(supabase, reportDay) : null;
  const parsed = dayCloseoutSchema.safeParse({ ...(data as object), bank_payout: bankPayout, owner_tips_paid_out_cents: typeof paidOut?.data === "number" ? paidOut.data : 0,
    card_settlement: settlement === "error" ? undefined : settlement ?? undefined });
  if (!parsed.success) return Response.json({ error: "The close out could not be read." }, { status: 500 });
  return Response.json(parsed.data, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const access = await getCurrentAccess();
  if (!hasPermission(access, "pos.access") || !hasPermission(access, "cash.manage")) return Response.json({ error: "Only a manager can close out the day." }, { status: 403 });
  if (request.headers.get("origin") !== new URL(request.url).origin) return Response.json({ error: "Invalid request origin." }, { status: 403 });
  const parsed = saveCloseoutSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Check the count." }, { status: 400 });
  const { finish_anyway: finishAnyway, ...payload } = parsed.data;
  const supabase = await createServerSupabaseClient();
  // Every delivery tip goes on its card before the store closes out, so the whole
  // day settles together at Payarc's cut-off (owner, 2026-12-11). A manager can
  // still close out anyway (a stuck card must never freeze the night); the
  // close out then keeps on file which tips were not on their cards.
  const settlement = await readCardSettlement(supabase, payload.business_date);
  const unfinished = settlement && settlement !== "error" ? settlement.unfinished : [];
  if (unfinished.length && !finishAnyway) {
    return Response.json({ error: unfinishedMessage(unfinished), code: "delivery_tips_unfinished", unfinished }, { status: 409, headers: { "Cache-Control": "no-store" } });
  }
  if (unfinished.length) {
    payload.note = [payload.note, closedAnywayNote(unfinished)].filter(Boolean).join(" ").slice(0, 1000);
    logger.warn("pos.closeout_delivery_tips_unfinished", { count: unfinished.length, day: payload.business_date });
  }
  const { data, error } = await supabase.rpc("wayne_save_day_closeout", { payload });
  if (error) {
    logger.warn("pos.closeout_save_failed", { code: error.code });
    // The database's own words are written for the cashier (e.g. "explain the difference").
    const message = ["22023", "P0001", "40001", "42501"].includes(error.code ?? "") ? error.message : "The close out could not be saved. Try again.";
    return Response.json({ error: message }, { status: error.code === "42501" ? 403 : 400 });
  }
  return Response.json({ saved: true, closeout: data }, { headers: { "Cache-Control": "no-store" } });
}
