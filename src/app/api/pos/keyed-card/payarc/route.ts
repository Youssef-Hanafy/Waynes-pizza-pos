import { getCurrentAccess } from "@/lib/auth/access";
import { hasPermission } from "@/lib/auth/permissions";
import { resolvePaymentProvider } from "@/lib/payments/config";
import { posKeyedCardIntentSchema } from "@/lib/payments/schemas";
import { PaymentProviderError } from "@/lib/payments/provider";
import { executePayarcPayment, settlePayarcPayment, type PayarcAttempt } from "@/lib/payments/payarc-operation";
import { createServiceSupabaseClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logging/logger";
import { z } from "zod";

const chargeSchema = posKeyedCardIntentSchema.extend({ source_id: z.string().min(1).max(4000), expected_amount_cents: z.number().int().positive().max(10_000_000) });
const checkSchema = z.object({ payment_id: z.uuid() });
const releaseSchema = z.object({ release_payment_id: z.uuid() });
/** A keyed card Payarc never answered may be released by staff after this long. */
const keyedReleaseAfterMs = 120_000;

type OpenKeyed = { id: string; amount_cents: number; provider_payment_id: string | null; created_at: string };

/** The keyed card attempt still open on an order, if any. */
async function openKeyedPayment(service: ReturnType<typeof createServiceSupabaseClient>, workspaceId: string, orderId: string) {
  const { data } = await service.from("payments").select("id,amount_cents,provider_payment_id,created_at")
    .eq("workspace_id", workspaceId).eq("order_id", orderId).eq("provider", "payarc").eq("status", "pending")
    .eq("metadata->>entry", "pos_keyed_card").order("created_at", { ascending: true }).limit(1).maybeSingle();
  return (data as OpenKeyed | null) ?? null;
}

export async function POST(request: Request) {
  const access = await getCurrentAccess();
  if (!access?.workspace_id || !hasPermission(access, "pos.access")) return Response.json({ error: "POS access required." }, { status: 403 });
  if (request.headers.get("origin") !== new URL(request.url).origin) return Response.json({ error: "Invalid request origin." }, { status: 403 });
  const body: unknown = await request.json().catch(() => null);
  const resolved = await resolvePaymentProvider("online", { workspaceId: access.workspace_id, locationId: access.location_id ?? null });
  if (!resolved.ok || resolved.value.provider.code !== "payarc") return Response.json({ error: "Payarc keyed payments are not available." }, { status: 503 });
  const { provider, connection } = resolved.value;
  const service = createServiceSupabaseClient();
  try {
    const release = releaseSchema.safeParse(body);
    if (release.success) {
      // Staff confirmed in the Payarc portal that this card was NOT charged.
      const { data: payment } = await service.from("payments").select("id,order_id,amount_cents,provider_payment_id,created_at,status")
        .eq("id", release.data.release_payment_id).eq("workspace_id", access.workspace_id).eq("provider", "payarc")
        .eq("metadata->>entry", "pos_keyed_card").eq("metadata->>payarc_connection_id", connection.id).maybeSingle();
      if (!payment) return Response.json({ error: "Payment not found." }, { status: 404 });
      if (payment.status !== "pending") return Response.json({ payment_id: payment.id, payment_status: payment.status }, { headers: { "Cache-Control": "no-store" } });
      if (payment.provider_payment_id) {
        // Payarc has a charge for it: its answer decides, never a manual release.
        const outcome = await settlePayarcPayment(service, connection.id, await provider.getPaymentStatus(payment.provider_payment_id));
        return Response.json({ payment_id: outcome.payment_id, payment_status: outcome.status }, { headers: { "Cache-Control": "no-store" } });
      }
      if (Date.now() - Date.parse(payment.created_at) < keyedReleaseAfterMs) {
        return Response.json({ error: "That card was just sent. Give Payarc a moment, then check again." }, { status: 409 });
      }
      const failed = await service.rpc("wayne_settle_payment", { payload: { payment_id: payment.id, status: "failed", provider_status: "RELEASED_BY_STAFF",
        failure_reason: `Unlocked by ${access.display_name} — not charged in Payarc.` } });
      if (failed.error) return Response.json({ error: "The payment could not be unlocked. Try again." }, { status: 503 });
      await service.from("order_events").insert({ workspace_id: access.workspace_id, order_id: payment.order_id, event_type: "payment.keyed_released",
        actor_user_id: access.profile_id, metadata: { payment_id: payment.id, amount_cents: payment.amount_cents } });
      logger.warn("payarc_keyed.released", { payment_id: payment.id });
      return Response.json({ payment_id: payment.id, payment_status: "failed" }, { headers: { "Cache-Control": "no-store" } });
    }
    const check = checkSchema.safeParse(body);
    if (check.success) {
      const { data: payment, error } = await service.from("payments").select("id,provider_payment_id,status,metadata,amount_cents,created_at")
        .eq("id", check.data.payment_id).eq("workspace_id", access.workspace_id).eq("provider", "payarc")
        .eq("metadata->>payarc_connection_id", connection.id).maybeSingle();
      if (error || !payment) return Response.json({ error: "Payment not found." }, { status: 404 });
      if (!payment.provider_payment_id) {
        const canRelease = payment.status === "pending" && payment.metadata?.entry === "pos_keyed_card" && Date.now() - Date.parse(payment.created_at) >= keyedReleaseAfterMs;
        return Response.json({ payment_id: payment.id, payment_status: payment.status,
          ...(payment.status === "pending" ? { error: canRelease ? "Payarc never answered for this card. Check the Payarc portal; if it was not charged, unlock the order." : "Payarc has not answered yet. Check again in a moment.",
            open_payment: { payment_id: payment.id, amount_cents: payment.amount_cents, can_release: canRelease } } : {}) }, { headers: { "Cache-Control": "no-store" } });
      }
      const outcome = await settlePayarcPayment(service, connection.id, await provider.getPaymentStatus(payment.provider_payment_id));
      return Response.json({ payment_id: outcome.payment_id, payment_status: outcome.status }, { headers: { "Cache-Control": "no-store" } });
    }
    const parsed = chargeSchema.safeParse(body);
    if (!parsed.success) return Response.json({ error: "Invalid Payarc payment request." }, { status: 400 });
    const { data, error } = await service.rpc("wayne_begin_payarc_payment", {
      target_connection_id: connection.id, target_order_id: parsed.data.order_id,
      request_key: parsed.data.idempotency_key, expected_cents: parsed.data.expected_amount_cents,
      split_cents: parsed.data.amount_cents ?? null, actor_id: access.profile_id,
    });
    if (error || !data) {
      const open = await openKeyedPayment(service, access.workspace_id, parsed.data.order_id);
      if (open) {
        // An earlier keyed card on this order is still open. Ask Payarc first if it has a charge.
        if (open.provider_payment_id) {
          const outcome = await settlePayarcPayment(service, connection.id, await provider.getPaymentStatus(open.provider_payment_id)).catch(() => null);
          if (outcome?.status === "captured") return Response.json({ error: "An earlier card on this order was approved. The order is paid — do not charge again." }, { status: 409 });
        }
        const still = await openKeyedPayment(service, access.workspace_id, parsed.data.order_id);
        if (still) {
          const canRelease = !still.provider_payment_id && Date.now() - Date.parse(still.created_at) >= keyedReleaseAfterMs;
          return Response.json({
            error: `An earlier ${`$${(still.amount_cents / 100).toFixed(2)}`} card on this order never got an answer from Payarc. ${canRelease ? "Check the Payarc portal; if it was not charged, unlock the order." : "Wait a moment, then try again."}`,
            open_payment: { payment_id: still.id, amount_cents: still.amount_cents, can_release: canRelease },
          }, { status: 409 });
        }
        return Response.json({ error: "The earlier card on this order was closed. Tap Charge again." }, { status: 409 });
      }
      return Response.json({ error: "The order total changed or a payment is already open. Refresh and check the ticket before paying." }, { status: 409 });
    }
    const attempt = data as PayarcAttempt;
    try {
      const outcome = await executePayarcPayment(service, provider, connection.id, attempt, parsed.data.source_id, parsed.data.idempotency_key);
      return Response.json({ payment_id: outcome.payment_id, payment_status: outcome.status }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      logger.warn("payarc_keyed.charge_not_completed", { payment_id: attempt.payment_id, code: error instanceof PaymentProviderError ? error.code : "UNKNOWN", retryable: error instanceof PaymentProviderError ? error.retryable : null });
      return Response.json({ payment_id: attempt.payment_id, payment_status: error instanceof PaymentProviderError && !error.retryable ? "failed" : "pending", error: error instanceof PaymentProviderError ? error.message : "Check this card before paying again." }, { status: error instanceof PaymentProviderError && !error.retryable ? 402 : 502, headers: { "Cache-Control": "no-store" } });
    }
  } catch {
    return Response.json({ error: "Payarc could not be checked. Do not charge again until this payment is reviewed." }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
