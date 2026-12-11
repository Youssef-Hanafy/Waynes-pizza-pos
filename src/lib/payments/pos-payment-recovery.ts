import "server-only";

import { resolvePaymentProvider } from "./config";
import { payarcConnectAccessToken, payarcConnectAttemptSchema, payarcConnectConfig, readPayarcConnectReply, readPayarcConnectSale } from "./payarc-connect";
import { applyPayarcConnectOutcome, reconcilePayarcConnectAttempt, recordPayarcReply, releaseReaderAttempt } from "./payarc-connect-operation";
import { reconcilePayarcKeyedAttempt } from "./payarc-operation";
import { reconcilePayarcRefunds } from "./payarc-refund";
import type { createServiceSupabaseClient } from "@/lib/supabase/server";

type Service = ReturnType<typeof createServiceSupabaseClient>;

const RELEASED = ["RELEASED_UNCONFIRMED", "UNCONFIRMED_RELEASED"];
/** A reader sale older than this with no final answer is freed by the worker. */
const READER_WAIT_MS = 60_000;

export async function recoverPosPayarcPayment(service: Service, paymentId: string, cancel = false) {
  const { data, error } = await service.from("payments")
    .select("id,status,provider,provider_status,failure_reason,created_at,captured_at,workspace_id,location_id,amount_cents,terminal_checkout_id,provider_payment_id,metadata")
    .eq("id", paymentId).eq("provider", "payarc").maybeSingle();
  if (error || !data) throw new Error("Payment recovery record unavailable.");
  if (data.metadata?.entry === "payarc_connect" && data.status !== "pending" && !data.captured_at && RELEASED.includes(data.provider_status ?? "")) {
    return recheckReleasedReaderAttempt(service, data);
  }
  if (data.status !== "pending") return data.status as string;
  if (data.metadata?.entry === "payarc_connect") {
    const config = payarcConnectConfig();
    if (!config || config.locationId !== data.location_id) throw new Error("Reader recovery configuration unavailable.");
    const attempt = payarcConnectAttemptSchema.parse(data);
    const state = await reconcilePayarcConnectAttempt(service, config, attempt, cancel);
    if (state !== "pending") return state;
    // Never freeze: an attempt past the reader's wait with no final answer is
    // freed, unless it is still the live sale on the reader.
    const sentAt = Date.parse(attempt.metadata.payarc_connect_dispatched_at ?? data.created_at);
    if (Date.now() - sentAt < READER_WAIT_MS) return state;
    const { data: lease } = await service.from("pos_reader_dispatch").select("expires_at").eq("payment_id", attempt.id).maybeSingle();
    if (lease && Date.parse(lease.expires_at) > Date.now()) return state;
    return (await releaseReaderAttempt(service, config, attempt, "RELEASED_BY_WORKER", { cancel: true })).state;
  }
  if (data.metadata?.entry !== "pos_keyed_card") throw new Error("Payment does not belong to POS recovery.");
  const resolved = await resolvePaymentProvider("online", { workspaceId: data.workspace_id, locationId: data.location_id });
  if (!resolved.ok || resolved.value.provider.code !== "payarc" ||
    resolved.value.connection.id !== data.metadata.payarc_connection_id ||
    resolved.value.connection.environment !== data.metadata.environment) {
    throw new Error("Keyed recovery configuration unavailable.");
  }
  const result = await reconcilePayarcKeyedAttempt(service, resolved.value.provider, resolved.value.connection.id, {
    payment_id: data.id, status: data.status, provider_payment_id: data.provider_payment_id,
    amount_cents: data.amount_cents, reference: data.metadata.payarc_reference ?? "",
  });
  return result.status;
}

/**
 * A freed reader attempt is checked again for 2 days. Payarc approving it
 * later records the charge (the order shows paid, or a double charge is
 * flagged); Payarc confirming no charge closes the review.
 */
async function recheckReleasedReaderAttempt(service: Service, data: Record<string, unknown> & { id: string; location_id: string; terminal_checkout_id: string | null }) {
  const config = payarcConnectConfig();
  if (!config || config.locationId !== data.location_id) throw new Error("Reader recovery configuration unavailable.");
  const attempt = payarcConnectAttemptSchema.parse(data);
  if (!attempt.terminal_checkout_id) return "pending";
  const said = await readPayarcConnectSale(config, await payarcConnectAccessToken(config), attempt.terminal_checkout_id);
  const reply = readPayarcConnectReply(said, attempt);
  if (reply?.kind === "final" && reply.status === "captured") return applyPayarcConnectOutcome(service, attempt, said);
  if (reply?.kind === "final") {
    await service.rpc("wayne_close_released_reader_attempt", { target_payment_id: attempt.id, final_status: reply.providerStatus });
    return reply.status;
  }
  if (said) await recordPayarcReply(service, attempt.id, said, reply?.providerStatus ?? "NOT_THIS_SALE");
  return "pending";
}

/** Refund only when the confirmed remaining tenders cover the entire order. */
export async function recoverPosExcessRefund(service: Service, paymentId: string) {
  const { data: payment, error } = await service.from("payments")
    .select("workspace_id,location_id,provider_payment_id,amount_cents,metadata")
    .eq("id", paymentId).eq("provider", "payarc").eq("status", "captured").maybeSingle();
  if (error || !payment?.provider_payment_id) return;
  const resolved = await resolvePaymentProvider("online", { workspaceId: payment.workspace_id, locationId: payment.location_id });
  if (!resolved.ok || resolved.value.provider.code !== "payarc" ||
    resolved.value.connection.id !== payment.metadata?.payarc_connection_id ||
    resolved.value.connection.environment !== payment.metadata?.environment) return;

  const provider = resolved.value.provider;
  const verified = await provider.getPaymentStatus(payment.provider_payment_id);
  if (verified.status !== "captured" || verified.amountCents !== payment.amount_cents ||
    !["settled", "partially_refunded", "refunded"].includes(verified.providerStatus)) return;
  const { data: existing, error: existingError } = await service.from("refunds").select("*")
    .eq("payment_id", paymentId).eq("idempotency_key", `pos-excess-${paymentId}`).maybeSingle();
  if (existingError) throw new Error("The refund record could not be loaded.");
  if (!existing && verified.providerStatus !== "settled") return;
  const { data: reservations, error: reservationError } = existing ? { data: [existing], error: null }
    : await service.rpc("wayne_prepare_pos_excess_refund", { target_payment_id: paymentId });
  if (reservationError) throw new Error("Excess could not be reserved.");
  const refund = reservations?.[0];
  if (!refund) return;
  if (refund.status === "pending") {
    await reconcilePayarcRefunds(service, provider, [{ ...refund, provider_payment_id: payment.provider_payment_id }]);
  }
}
