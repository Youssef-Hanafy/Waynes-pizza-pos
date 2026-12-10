import { getCurrentAccess } from "@/lib/auth/access";
import { hasPermission } from "@/lib/auth/permissions";
import { resolvePaymentProvider } from "@/lib/payments/config";
import { posKeyedCardIntentSchema } from "@/lib/payments/schemas";
import { PaymentProviderError } from "@/lib/payments/provider";
import { executePayarcPayment, reconcilePayarcKeyedAttempt, type PayarcAttempt } from "@/lib/payments/payarc-operation";
import { notePosPayment } from "@/lib/payments/payarc-connect-operation";
import { createServiceSupabaseClient } from "@/lib/supabase/server";
import { z } from "zod";

const chargeSchema = posKeyedCardIntentSchema.extend({ source_id: z.string().min(1).max(4000), expected_amount_cents: z.number().int().positive().max(10_000_000) });
const checkSchema = z.union([
  z.object({ payment_id: z.uuid() }),
  z.object({ action: z.literal("check"), order_id: z.uuid(), idempotency_key: z.string().min(16).max(160) }),
]);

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
    const check = checkSchema.safeParse(body);
    if (check.success) {
      let query = service.from("payments").select("id,provider_payment_id,status,metadata,amount_cents")
        .eq("workspace_id", access.workspace_id).eq("provider", "payarc")
        .eq("metadata->>payarc_connection_id", connection.id).eq("metadata->>entry", "pos_keyed_card");
      query = "payment_id" in check.data ? query.eq("id", check.data.payment_id)
        : query.eq("order_id", check.data.order_id).eq("idempotency_key", check.data.idempotency_key);
      const { data: payment, error } = await query.maybeSingle();
      if (error || !payment) return Response.json({ error: "Payment not found." }, { status: 404 });
      const outcome = await reconcilePayarcKeyedAttempt(service, provider, connection.id, {
        payment_id: payment.id, status: payment.status, provider_payment_id: payment.provider_payment_id,
        amount_cents: payment.amount_cents, reference: payment.metadata?.payarc_reference ?? "",
      });
      return Response.json({ payment_id: outcome.payment_id, payment_status: outcome.status }, { headers: { "Cache-Control": "no-store" } });
    }
    const parsed = chargeSchema.safeParse(body);
    if (!parsed.success) return Response.json({ error: "Invalid Payarc payment request." }, { status: 400 });
    const { data, error } = await service.rpc("wayne_begin_payarc_payment", {
      target_connection_id: connection.id, target_order_id: parsed.data.order_id,
      request_key: parsed.data.idempotency_key, expected_cents: parsed.data.expected_amount_cents,
      split_cents: parsed.data.amount_cents ?? null, actor_id: access.profile_id,
    });
    if (error?.code === "PWA01") {
      return Response.json({ error: "Check the earlier payment warning before taking another payment.", payment_status: "not_started" }, { status: 409 });
    }
    if (error || !data) {
      if (error?.code === "40001" || error?.code === "22023") {
        return Response.json({ error: "The payment could not start. Check the current order balance before paying.", payment_status: "not_started" }, { status: 409 });
      }
      return Response.json({ error: "The register lost the payment response. Check the attempt before charging again.", payment_status: "pending" }, { status: 503 });
    }
    const attempt = data as PayarcAttempt;
    try {
      if (!attempt.duplicate) await notePosPayment(service, attempt.payment_id, "submitted");
      const outcome = await executePayarcPayment(service, provider, connection.id, attempt, parsed.data.source_id, parsed.data.idempotency_key);
      if (outcome.status === "pending") await notePosPayment(service, attempt.payment_id, "processing");
      return Response.json({ payment_id: outcome.payment_id, payment_status: outcome.status }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      if (!(error instanceof PaymentProviderError) || error.retryable) {
        await notePosPayment(service, attempt.payment_id, "unknown", error instanceof PaymentProviderError ? error.code : "KEYED_RESULT_INTERRUPTED");
      }
      return Response.json({ payment_id: attempt.payment_id, payment_status: error instanceof PaymentProviderError && !error.retryable ? "failed" : "pending", error: error instanceof PaymentProviderError ? error.message : "Check this card before paying again." }, { status: error instanceof PaymentProviderError && !error.retryable ? 402 : 502, headers: { "Cache-Control": "no-store" } });
    }
  } catch {
    return Response.json({ error: "Payarc could not be checked. Do not charge again until this payment is reviewed." }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
