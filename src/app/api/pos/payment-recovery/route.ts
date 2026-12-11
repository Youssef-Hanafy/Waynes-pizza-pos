import { z } from "zod";
import { getCurrentAccess } from "@/lib/auth/access";
import { hasPermission } from "@/lib/auth/permissions";
import { payarcConnectAttemptSchema, payarcConnectConfig } from "@/lib/payments/payarc-connect";
import { notePosPayment, readPayarcConnectAttempt, releaseReaderAttempt } from "@/lib/payments/payarc-connect-operation";
import { recoverPosPayarcPayment } from "@/lib/payments/pos-payment-recovery";
import { createServiceSupabaseClient } from "@/lib/supabase/server";

const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("acknowledge"), order_id: z.uuid() }),
  z.object({ action: z.enum(["check", "cancel"]), order_id: z.uuid(), payment_id: z.uuid() }),
  z.object({ action: z.literal("handled"), payment_id: z.uuid() }),
]);

/**
 * Red alerts for the counter (owner, 2026-12-09): a freed reader sale that
 * Payarc approved after another payment (possible double charge), or a
 * Payarc answer that needs a person to look at it.
 */
async function readAlerts() {
  const access = await getCurrentAccess();
  if (!access?.workspace_id || !hasPermission(access, "pos.access")) return { error: new Response(null, { status: 403 }) };
  const service = createServiceSupabaseClient();
  const since = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();
  let query = service.from("pos_payment_recovery")
    .select("payment_id,code,overpaid_cents,phase,payments!inner(amount_cents,workspace_id,location_id,order:orders(order_number,daily_number))")
    .eq("payments.workspace_id", access.workspace_id).gte("updated_at", since)
    .or("overpaid_cents.gt.0,and(code.like.CHECK_*,phase.neq.resolved)")
    .order("updated_at", { ascending: false }).limit(10);
  if (access.location_id) query = query.eq("payments.location_id", access.location_id);
  const { data, error } = await query;
  if (error) return { error: new Response(null, { status: 503 }) };
  const rows = (data ?? []) as unknown as Array<{ payment_id: string; code: string | null; overpaid_cents: number;
    payments: { amount_cents: number; order: { order_number: string; daily_number: number | null } | null } }>;
  return { access, service, alerts: rows.filter((row) => row.code !== "HANDLED_BY_STAFF" && row.code !== "DUPLICATE_REFUNDED").map((row) => ({
    payment_id: row.payment_id,
    ticket: row.payments.order?.daily_number ? `#${row.payments.order.daily_number}` : row.payments.order?.order_number ?? "POS order",
    amount_cents: row.overpaid_cents || row.payments.amount_cents,
    kind: row.overpaid_cents > 0 ? "double_charge" : "check",
    code: row.code,
  })) };
}

async function readPending(orderId: string) {
  const access = await getCurrentAccess();
  if (!access?.workspace_id || !hasPermission(access, "pos.access")) return { error: new Response(null, { status: 403 }) };
  const service = createServiceSupabaseClient();
  let scope = service.from("orders").select("id").eq("id", orderId).eq("workspace_id", access.workspace_id);
  if (access.location_id) scope = scope.eq("location_id", access.location_id);
  const { data: order, error: orderError } = await scope.maybeSingle();
  if (orderError || !order) return { error: new Response(null, { status: orderError ? 503 : 404 }) };
  const { data: attempts, error } = await service.from("payments")
    .select("id,provider,method,amount_cents,created_at,metadata")
    .eq("order_id", order.id).eq("status", "pending").order("created_at", { ascending: false });
  if (error) return { error: new Response(null, { status: 503 }) };
  return { access, service, attempts: (attempts ?? []).map(({ metadata, ...payment }) => ({
    ...payment,
    channel: metadata?.entry === "payarc_connect" ? "reader" : metadata?.entry === "pos_keyed_card" ? "keyed" : "other",
  })) };
}

export async function GET(request: Request) {
  if (new URL(request.url).searchParams.get("alerts") === "1") {
    const scope = await readAlerts();
    if (scope.error) return scope.error;
    return Response.json({ alerts: scope.alerts }, { headers: { "Cache-Control": "no-store" } });
  }
  const order = z.uuid().safeParse(new URL(request.url).searchParams.get("order"));
  if (!order.success) return new Response(null, { status: 400 });
  const scope = await readPending(order.data);
  if (scope.error) return scope.error;
  return Response.json({ attempts: scope.attempts }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  if (request.headers.get("origin") !== new URL(request.url).origin) return new Response(null, { status: 403 });
  const parsed = action.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const input = parsed.data;
  if (input.action === "handled") {
    const alerts = await readAlerts();
    if (alerts.error) return alerts.error;
    if (!alerts.alerts.some((alert) => alert.payment_id === input.payment_id)) return new Response(null, { status: 404 });
    const { error } = await alerts.service.rpc("wayne_mark_pos_payment_alert_handled", { target_payment_id: input.payment_id, actor_id: alerts.access.profile_id });
    return new Response(null, { status: error ? 503 : 204 });
  }
  const scope = await readPending(input.order_id);
  if (scope.error) return scope.error;
  if (input.action === "acknowledge") {
    const { error } = await scope.service.from("order_events").insert({
      workspace_id: scope.access.workspace_id, order_id: input.order_id, actor_user_id: scope.access.profile_id,
      event_type: "payment.alternative_tender_acknowledged",
      metadata: { unresolved_payment_ids: scope.attempts.map((payment) => payment.id) },
    });
    return new Response(null, { status: error ? 503 : 204 });
  }
  const attempt = scope.attempts.find((payment) => payment.id === input.payment_id);
  if (!attempt) return Response.json({ state: "resolved" });
  if (attempt.provider !== "payarc" || attempt.channel === "other") {
    if (input.action === "cancel") {
      const { error } = await scope.service.from("order_events").insert({
        workspace_id: scope.access.workspace_id, order_id: input.order_id, actor_user_id: scope.access.profile_id,
        event_type: "payment.cancellation_requested", metadata: { payment_id: attempt.id, provider: attempt.provider },
      });
      if (error) return new Response(null, { status: 503 });
      return Response.json({ state: "pending", message: "Cancellation request recorded. Confirm it on the original reader or with the processor." });
    }
    return Response.json({ state: "pending", message: "Check this attempt with its payment provider." });
  }
  if (input.action === "cancel" && attempt.channel === "reader") {
    // Cancel frees the reader right away (owner, 2026-12-11).
    const config = payarcConnectConfig();
    try {
      await notePosPayment(scope.service, attempt.id, "cancel_requested");
      const current = await readPayarcConnectAttempt(scope.service, attempt.id);
      if (!config || !current) throw new Error("Reader unavailable.");
      if (current.status !== "pending") return Response.json({ state: current.status });
      const freed = await releaseReaderAttempt(scope.service, config, payarcConnectAttemptSchema.parse(current), "RELEASED_BY_CASHIER", { cancel: true });
      return Response.json({ state: freed.state, message: freed.reason });
    } catch {
      return Response.json({ state: "pending", message: "The reader could not be freed yet. Take cash or try again." });
    }
  }
  try {
    const cancel = input.action === "cancel";
    if (cancel) await notePosPayment(scope.service, attempt.id, "cancel_requested");
    const state = await recoverPosPayarcPayment(scope.service, attempt.id, cancel);
    return Response.json({ state, message: state === "pending" && cancel
      ? "Cancellation requested. The outcome is still unknown. You can leave this screen."
      : undefined });
  } catch {
    return Response.json({ state: "pending", message: "The outcome could not be verified yet. You can leave this screen." });
  }
}
