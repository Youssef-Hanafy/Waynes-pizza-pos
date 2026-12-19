import "server-only";

import { logger } from "@/lib/logging/logger";
import type { createServiceSupabaseClient } from "@/lib/supabase/server";
import { resolvePaymentProvider } from "./config";
import { PaymentProviderError } from "./provider";
import type { TipRetry } from "@/lib/tips/schemas";

import { runTipOperation, TipDeclinedError } from "./tip-operation";
import { reservePayarcTipPreflightFailure, runPayarcTipOperation } from "./payarc-tip-operation";
import { paymentConnectionSchema } from "./capabilities";
import { buildWebhookProvider } from "./registry";

/** Shared durable capture/reconciliation for Tips, driver cash-out and recovery. */

type Service = ReturnType<typeof createServiceSupabaseClient>;

export type TipRequest = { order_id: string; tip_cents: number; /** Recovery targets the saved payment, even if the order has other tenders. */ payment_id?: string; retry_decline_id?: string };

export type TipCapture = {
  order_id: string;
  payment_id: string;
  /** What the card was captured for in total. */
  captured_cents: number;
  /** Tip added by this capture (on top of anything already in the authorised amount). */
  tip_cents: number;
  card_brand: string | null;
  card_last4: string | null;
  is_test?: boolean;
  provider_payment_id?: string | null;
};

export type TipCaptureResult = {
  captures: TipCapture[];
  /** Orders whose card could not be captured — they stay waiting. */
  skipped: string[];
  /** What went wrong or was cut down, in words for the cashier. */
  problems: string[];
  retryable_tips: TipRetry[];
};

/** Room for a tip on a held card: Stripe's limit when known, else 50% or $50 — whichever is greater. */
export function tipRoomCents(authorizedCents: number, maxCaptureCents: number | null | undefined) {
  const max = typeof maxCaptureCents === "number" && maxCaptureCents > 0 ? maxCaptureCents : authorizedCents + Math.max(Math.round(authorizedCents / 2), 5000);
  return Math.max(0, max - authorizedCents);
}

export async function captureHeldCards(options: {
  service: Service;
  workspaceId: string;
  locationId: string | null;
  requests: TipRequest[];
  /** Audit origin only. Never part of a financial idempotency key. */
  keyPrefix: string;
}): Promise<TipCaptureResult> {
  const { service, workspaceId, requests } = options;
  const result: TipCaptureResult = { captures: [], skipped: [], problems: [], retryable_tips: [] };
  if (!requests.length) return result;

  const { data: rows, error } = await service.from("payments")
    .select("id, order_id, provider, provider_payment_id, amount_cents, card_brand, card_last4, metadata, status, order:orders!inner(order_number, daily_number, workspace_id)")
    .in("order_id", requests.map((request) => request.order_id))
    .in("status", ["authorized", "captured", "failed"]).eq("method", "card").in("provider", ["stripe", "test", "payarc"])
    .eq("orders.workspace_id", workspaceId).order("created_at", { ascending: false });
  if (error) throw new PaymentProviderError("The held cards could not be loaded.", "DATABASE", true);

  let resolved: Awaited<ReturnType<typeof resolvePaymentProvider>> | null = null;
  const stripe = async () => (resolved ??= await resolvePaymentProvider("online", { workspaceId, locationId: options.locationId }));

  function paymentFor(request: TipRequest) {
    const candidates = rows?.filter((row) => row.order_id === request.order_id) ?? [];
    return request.payment_id ? candidates.find((row) => row.id === request.payment_id)
      : candidates.find((row) => row.status === "authorized") ?? candidates.find((row) => (row.metadata as Record<string, unknown> | null)?.entry !== "online_extra_charge") ?? candidates[0];
  }

  async function capture(request: TipRequest) {
    const payment = paymentFor(request);
    const orderNumber = (payment?.order as unknown as { order_number?: string } | null)?.order_number ?? "";
    if (!payment) { result.skipped.push(request.order_id); result.problems.push("A card is no longer waiting for a tip (already charged or cancelled)."); return; }
    const daily = (payment.order as unknown as { daily_number?: number | null }).daily_number;
    const label = `#${daily ?? (orderNumber.replace(/^W0*/, "") || payment.order_id.slice(0, 8))}`;
    const wanted = Math.max(0, Math.round(request.tip_cents || 0));
    try {
      if (payment.provider === "payarc") {
        const metadata = payment.metadata as Record<string, unknown> | null;
        const { data: rawConnection, error: connectionError } = await service.from("payment_connections").select("*")
          .eq("id", metadata?.payarc_connection_id ?? "").eq("workspace_id", workspaceId).eq("provider", "payarc").maybeSingle();
        const connection = paymentConnectionSchema.safeParse(rawConnection);
        const provider = !connectionError && connection.success ? buildWebhookProvider(connection.data) : null;
        if (!provider || !payment.provider_payment_id) {
          const problem = new PaymentProviderError("The original Payarc connection is unavailable. Retry or Skip the saved tip.", "NOT_CONFIGURED");
          if (payment.provider_payment_id) await reservePayarcTipPreflightFailure(service, workspaceId, payment.id, wanted, problem);
          throw problem;
        }
        result.captures.push(await runPayarcTipOperation({ service, workspaceId, paymentId: payment.id, providerPaymentId: payment.provider_payment_id, extraCents: wanted, provider }));
        return;
      }
      const completed = await runTipOperation({
        service, workspaceId, wanted, origin: options.keyPrefix, retryDeclineId: request.retry_decline_id,
        payment: { ...payment, metadata: (payment.metadata ?? {}) as Record<string, unknown> },
        testTipRoom: tipRoomCents(payment.amount_cents, (payment.metadata as Record<string, unknown> | null)?.max_capture_cents as number | undefined),
        provider: async () => {
          const resolved = await stripe();
          if (!resolved.ok) throw new PaymentProviderError("Stripe is not configured for this payment.", "NOT_CONFIGURED");
          return resolved.value.provider;
        },
      });
      result.captures.push(completed.capture);
      result.problems.push(...completed.problems.map((problem) => `${label}: ${problem}`));
    } catch (cause) {
      if (cause instanceof TipDeclinedError && cause.declineId) {
        result.retryable_tips.push({ order_id: payment.order_id, payment_id: payment.id, tip_cents: cause.tipCents, retry_decline_id: cause.declineId });
      }
      logger.error("payments.tip_capture_failed", cause, { order_id: payment.order_id, origin: options.keyPrefix });
      result.skipped.push(payment.order_id);
      result.problems.push(`${label}: ${cause instanceof Error ? cause.message : "The payment outcome is unknown. Retry to reconcile; do not charge again."}`);
    }
  }
  // Payarc adjusts independent original charges. Bounded parallelism prevents
  // one slow adjustment from consuming the whole driver's cash-out request.
  const payarcRequests = requests.filter((request) => paymentFor(request)?.provider === "payarc");
  const otherRequests = requests.filter((request) => !payarcRequests.includes(request));
  const deadline = Date.now() + 22_000;
  const payarcWork = async () => {
    for (let index = 0; index < payarcRequests.length; index += 4) {
      if (index > 0 && Date.now() >= deadline) {
        for (const request of payarcRequests.slice(index)) {
          result.skipped.push(request.order_id);
          result.problems.push("A card is still waiting for its tip. Continue cash-out after checking the remaining cards.");
        }
        return;
      }
      await Promise.all(payarcRequests.slice(index, index + 4).map(capture));
    }
  };
  await Promise.all([payarcWork(), (async () => { for (const request of otherRequests) await capture(request); })()]);
  return result;
}
