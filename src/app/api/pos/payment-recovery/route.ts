import { z } from "zod";
import { getCurrentAccess } from "@/lib/auth/access";
import { hasPermission } from "@/lib/auth/permissions";
import { notePosPayment } from "@/lib/payments/payarc-connect-operation";
import { recoverPosPayarcPayment } from "@/lib/payments/pos-payment-recovery";
import { createServiceSupabaseClient } from "@/lib/supabase/server";

const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("acknowledge"), order_id: z.uuid() }),
  z.object({ action: z.enum(["check", "cancel"]), order_id: z.uuid(), payment_id: z.uuid() }),
]);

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
