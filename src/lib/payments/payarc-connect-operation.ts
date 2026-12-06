import "server-only";

import { setTimeout as wait } from "node:timers/promises";
import { logger } from "@/lib/logging/logger";
import type { CurrentAccess } from "@/lib/auth/permissions";
import { readPaymentConnection } from "@/lib/payments/config";
import { paymentErrorMessage, terminalActionSchema } from "@/lib/payments/schemas";
import { createServiceSupabaseClient } from "@/lib/supabase/server";
import type { z } from "zod";
import {
  cancelPayarcConnectSale, payarcConnectAttemptSchema, payarcConnectConfig, payarcConnectAccessToken,
  payarcConnectNoticeTrace, payarcConnectOutcome, readPayarcConnectSale, sendPayarcConnectSale,
  type PayarcConnectAttempt, type PayarcConnectConfig,
} from "./payarc-connect";

type Service = ReturnType<typeof createServiceSupabaseClient>;
type TerminalRequest = z.infer<typeof terminalActionSchema>;
const attemptFields = "id,terminal_checkout_id,status,amount_cents,created_at,failure_reason,provider_status,metadata";
const readerWindowMs = 30_000;
const reconciliationMessage = "No approval after 30 seconds. Checking the payment with Payarc.";
/** How long a reader attempt must be open before staff may free the reader by hand. */
export const readerReleaseAfterMs = 90_000;

function expired(attempt: PayarcConnectAttempt) {
  return Date.now() - Date.parse(attempt.metadata.payarc_connect_dispatched_at ?? attempt.created_at ?? "") >= readerWindowMs;
}

function canRestart(attempt: PayarcConnectAttempt, state: PayarcConnectAttempt["status"], providerStatus?: string | null) {
  if (attempt.metadata.payarc_connect_manual_cancel_at || !expired(attempt)) return false;
  return (state === "voided" && Boolean(attempt.metadata.payarc_connect_timeout_cancel_at)) ||
    (state === "failed" && providerStatus === "100001 TIMEOUT");
}

const stateResponse = (attempt: PayarcConnectAttempt, state = attempt.status, reason = attempt.failure_reason ?? undefined, providerStatus = attempt.provider_status) =>
  Response.json({
    payment_id: attempt.id, amount_cents: attempt.amount_cents, state, ...(reason ? { reason } : {}),
    ...(state === "pending" && expired(attempt) ? { reconciling: true } : {}),
    ...(canRestart(attempt, state, providerStatus) ? { retry_reader: true } : {}),
  }, { headers: { "Cache-Control": "no-store" } });

export async function getPayarcConnectReader(access: Pick<CurrentAccess, "workspace_id" | "location_id">, loadConnection = false) {
  // A configured counter owns this tender, even if setup is incomplete.
  if (!access.workspace_id || !access.location_id || access.location_id !== process.env.PAYARC_CONNECT_LOCATION_ID) return null;
  const config = payarcConnectConfig();
  if (!config) return { ready: false as const };
  const service = createServiceSupabaseClient();
  const terminal = service.from("payment_terminals").select("id,label")
    .eq("workspace_id", access.workspace_id).eq("location_id", config.locationId)
    .eq("device_id", config.serial).eq("status", "active").eq("terminal_type", "provider_reader").maybeSingle();
  const [{ data, error }, connection] = await Promise.all([
    terminal,
    loadConnection ? readPaymentConnection("online", { workspaceId: access.workspace_id, locationId: config.locationId }) : undefined,
  ]);
  if (error || !data) return { ready: false as const };
  return { ready: true as const, config, connection, reader: { id: data.id as string, label: data.label as string, payarc_connect: true as const } };
}

async function saveState(service: Service, paymentId: string, payload: object): Promise<PayarcConnectAttempt["status"]> {
  const { data, error } = await service.rpc("wayne_settle_payarc_connect_payment", { target_payment_id: paymentId, payload });
  if (error || !data) throw new Error("Could not record the reader result.");
  return data as PayarcConnectAttempt["status"];
}

export async function applyPayarcConnectOutcome(service: Service, attempt: PayarcConnectAttempt, body: unknown) {
  const result = payarcConnectOutcome(body, attempt);
  if (!result) return attempt.status;
  return saveState(service, attempt.id, {
    status: result.status, trace_id: result.traceId, provider_status: result.providerStatus,
    charge_id: result.chargeId, card_brand: result.card?.brand, card_last4: result.card?.last4,
    failure_reason: result.failureReason,
  });
}

export async function reconcilePayarcConnectNotice(service: Service, config: PayarcConnectConfig, attempt: PayarcConnectAttempt, notice: unknown) {
  if (attempt.status !== "pending") return true;
  if (attempt.metadata.environment !== config.environment || attempt.metadata.payarc_connect_serial !== config.serial) return false;
  const traceId = payarcConnectNoticeTrace(notice, attempt);
  if (!traceId) return false;

  // An inbound notification can only prompt a lookup. Payarc Connect's
  // authenticated response establishes the final outcome.
  const token = await payarcConnectAccessToken(config);
  const transaction = await readPayarcConnectSale(config, token, traceId);
  const state = await applyPayarcConnectOutcome(service, { ...attempt, terminal_checkout_id: traceId }, transaction);
  return state !== "pending";
}

export async function readPayarcConnectAttempt(service: Service, paymentId: string) {
  const { data, error } = await service.from("payments").select(attemptFields).eq("id", paymentId)
    .eq("provider", "payarc").eq("metadata->>entry", "payarc_connect").maybeSingle();
  if (error) throw new Error("Could not load the reader payment.");
  return data ? payarcConnectAttemptSchema.parse(data) : null;
}

async function checkReaderPayment(service: Service, config: PayarcConnectConfig, token: string, attempt: PayarcConnectAttempt, traceId: string) {
  const body = await readPayarcConnectSale(config, token, traceId).catch((error: unknown) => {
    if (!expired(attempt)) throw error;
    return null;
  });
  const outcome = payarcConnectOutcome(body, attempt);
  if (outcome) {
    const state = await applyPayarcConnectOutcome(service, attempt, body);
    return {
      state,
      reason: state === outcome.status ? outcome.failureReason : undefined,
      providerStatus: state === outcome.status ? outcome.providerStatus : undefined,
    };
  }
  if (!expired(attempt)) return { state: "pending" as const };

  // An apparent approval with a mismatched amount or reference needs review.
  // Cancellation is only a request; the ledger stays pending until Payarc confirms.
  const reported = body as { status?: unknown; amount?: { approved?: unknown; total?: unknown }; chargeId?: unknown; error?: { code?: unknown } | null } | null;
  const status = typeof reported?.status === "string" ? reported.status.trim().toUpperCase() : "";
  // Record what Payarc actually said (no card data) so an unknown result can be mapped later.
  logger.warn("payarc_connect.unresolved_result", {
    payment_id: attempt.id, found: Boolean(body), status: status.slice(0, 60) || null,
    approved: typeof reported?.amount?.approved === "number" ? reported.amount.approved : null,
    total: typeof reported?.amount?.total === "number" ? reported.amount.total : null,
    has_charge: Boolean(reported?.chargeId), error_code: typeof reported?.error?.code === "string" ? reported.error.code.slice(0, 60) : null,
    manual_cancel: Boolean(attempt.metadata.payarc_connect_manual_cancel_at),
  });
  if (["APPROVED", "SUCCESS"].includes(status) || Number(reported?.amount?.approved) > 0) {
    return { state: "pending" as const, reason: "Payarc reported a possible approval. Check this payment before retrying." };
  }
  const { data: claimed, error } = await service.rpc("wayne_claim_payarc_reader_cancellation", {
    target_payment_id: attempt.id, target_trace_id: traceId,
  });
  if (error) throw error;
  if (claimed) {
    const accepted = await cancelPayarcConnectSale(config, token, traceId, config.serial, traceId);
    return { state: "pending" as const, reason: accepted
      ? "Reader cancellation requested. Waiting for Payarc to confirm."
      : "Payarc has not confirmed cancellation. The POS is checking the original payment." };
  }
  return { state: "pending" as const, reason: reconciliationMessage };
}

async function checkAfterReaderDeadline(service: Service, config: PayarcConnectConfig, paymentId: string) {
  await wait(readerWindowMs);
  for (const delay of [0, 2_000, 5_000]) {
    if (delay) await wait(delay);
    try {
      const attempt = await readPayarcConnectAttempt(service, paymentId);
      if (attempt?.status !== "pending" || !attempt.terminal_checkout_id ||
          attempt.metadata.environment !== config.environment || attempt.metadata.payarc_connect_serial !== config.serial) return;
      const result = await checkReaderPayment(service, config, await payarcConnectAccessToken(config), attempt, attempt.terminal_checkout_id);
      if (result.state !== "pending") return;
    } catch {
      logger.warn("payarc_connect.background_check_failed", { payment_id: paymentId });
    }
  }
}

function openedAt(attempt: PayarcConnectAttempt) {
  return Date.parse(attempt.metadata.payarc_connect_dispatched_at ?? attempt.created_at ?? "") || Date.now();
}

type ReaderHold = { attempt: PayarcConnectAttempt; orderId: string; dailyNumber: number | null };

/** Reader payments still open on this reader, oldest first. */
async function readerHolds(service: Service, workspaceId: string, config: PayarcConnectConfig, readerId: string): Promise<ReaderHold[]> {
  const { data, error } = await service.from("payments").select(`${attemptFields},order_id`)
    .eq("workspace_id", workspaceId).eq("location_id", config.locationId).eq("terminal_id", readerId)
    .eq("provider", "payarc").eq("status", "pending").eq("metadata->>entry", "payarc_connect")
    .order("created_at", { ascending: true }).limit(5);
  if (error || !data?.length) return [];
  const orderIds = [...new Set(data.map((row) => row.order_id as string))];
  const { data: orders } = await service.from("orders").select("id,daily_number").in("id", orderIds);
  const numbers = new Map((orders ?? []).map((row) => [row.id as string, (row.daily_number as number | null) ?? null]));
  return data.map((row) => ({ attempt: payarcConnectAttemptSchema.parse(row), orderId: row.order_id as string, dailyNumber: numbers.get(row.order_id as string) ?? null }));
}

/**
 * A reader payment left open (the cashier pressed Cancel or "Continue with other
 * orders" before Payarc answered) blocks every later reader sale. Ask Payarc
 * for its result before refusing the next customer.
 */
async function settleReaderHolds(service: Service, config: PayarcConnectConfig, token: string | null, holds: ReaderHold[]) {
  let settled = 0;
  for (const { attempt } of holds) {
    if (!token || !attempt.terminal_checkout_id || attempt.metadata.environment !== config.environment ||
        attempt.metadata.payarc_connect_serial !== config.serial) continue;
    try {
      const result = await checkReaderPayment(service, config, token, attempt, attempt.terminal_checkout_id);
      if (result.state !== "pending") settled += 1;
    } catch {
      logger.warn("payarc_connect.hold_check_failed", { payment_id: attempt.id });
    }
  }
  return settled;
}

function readerBusyResponse(hold: ReaderHold, requestedOrderId: string) {
  const label = hold.dailyNumber ? `order #${hold.dailyNumber}` : "another order";
  const sameOrder = hold.orderId === requestedOrderId;
  const canRelease = Date.now() - openedAt(hold.attempt) >= readerReleaseAfterMs;
  const amount = `$${(hold.attempt.amount_cents / 100).toFixed(2)}`;
  return Response.json({
    error: sameOrder
      ? `A ${amount} reader payment is still open on this order. ${canRelease ? "If the PAX did not approve it, free the reader and charge again." : "Wait a moment, then try again."}`
      : `The card reader is still busy with ${label} (${amount}). ${canRelease ? "If the PAX did not approve it, free the reader." : "Wait a moment, then try again."}`,
    retryable_start: true,
    reader_hold: {
      payment_id: hold.attempt.id, order_id: hold.orderId, daily_number: hold.dailyNumber,
      amount_cents: hold.attempt.amount_cents, can_release: canRelease,
    },
  }, { status: 409 });
}

/**
 * Free a reader stuck on an attempt Payarc never settled. Only after a final
 * Payarc lookup shows no approval; the reader is told to cancel first so a
 * late tap cannot be approved.
 */
async function releaseReaderHold(service: Service, access: CurrentAccess, config: PayarcConnectConfig, readerId: string, paymentId: string) {
  const { data, error } = await service.from("payments").select(`${attemptFields},order_id`)
    .eq("id", paymentId).eq("workspace_id", access.workspace_id!).eq("location_id", config.locationId)
    .eq("terminal_id", readerId).eq("provider", "payarc").eq("metadata->>entry", "payarc_connect").maybeSingle();
  if (error) return Response.json({ error: "The reader payment could not be loaded." }, { status: 503 });
  if (!data) return Response.json({ error: "No matching reader payment was found." }, { status: 404 });
  const attempt = payarcConnectAttemptSchema.parse(data);
  if (attempt.status !== "pending") return stateResponse(attempt);
  if (Date.now() - openedAt(attempt) < readerReleaseAfterMs) {
    return Response.json({ error: "That payment was just sent. Give the reader a moment, then try again." }, { status: 409 });
  }

  const token = await payarcConnectAccessToken(config).catch(() => null);
  const traceId = attempt.terminal_checkout_id;
  if (token && traceId) {
    const body = await readPayarcConnectSale(config, token, traceId).catch(() => null);
    if (payarcConnectOutcome(body, attempt)) {
      // Payarc has a final answer after all: record that instead of releasing.
      const state = await applyPayarcConnectOutcome(service, attempt, body);
      return stateResponse(attempt, state);
    }
    const reported = body as { status?: unknown; amount?: { approved?: unknown } } | null;
    const status = typeof reported?.status === "string" ? reported.status.trim().toUpperCase() : "";
    if (["APPROVED", "SUCCESS"].includes(status) || Number(reported?.amount?.approved) > 0) {
      logger.warn("payarc_connect.release_refused_possible_approval", { payment_id: attempt.id, status: status.slice(0, 60) });
      return Response.json({ error: "Payarc shows this card may have been approved. Do not charge again — check the Payarc portal first." }, { status: 409 });
    }
    // Make sure the reader is not still waiting for a card.
    await cancelPayarcConnectSale(config, token, traceId, config.serial).catch(() => false);
  }

  const state = await saveState(service, attempt.id, {
    status: "voided", provider_status: "RELEASED_BY_STAFF",
    failure_reason: `Reader freed by ${access.display_name} — not approved on the reader.`,
  });
  await service.from("order_events").insert({
    workspace_id: access.workspace_id, order_id: data.order_id, event_type: "payment.reader_released",
    actor_user_id: access.profile_id, metadata: { payment_id: attempt.id, amount_cents: attempt.amount_cents, payarc_checked: Boolean(token && traceId) },
  });
  logger.warn("payarc_connect.reader_released", { payment_id: attempt.id, payarc_checked: Boolean(token && traceId) });
  return stateResponse(attempt, state);
}

export async function handlePayarcConnectPayment(access: CurrentAccess, request: TerminalRequest, setup: NonNullable<Awaited<ReturnType<typeof getPayarcConnectReader>>>, startedAt = performance.now(), defer?: (task: () => Promise<void>) => void) {
  if (!setup.ready) return Response.json({ error: "The PAX reader setup is incomplete." }, { status: 503 });
  const { config, reader } = setup;
  if (request.terminal_id !== reader.id) return Response.json({ error: "That reader is unavailable at this counter." }, { status: 404 });
  const service = createServiceSupabaseClient();
  if (request.action === "release") {
    if (!request.payment_id) return Response.json({ error: "Choose the reader payment to release." }, { status: 400 });
    return releaseReaderHold(service, access, config, reader.id, request.payment_id);
  }
  if (request.action === "start") {
    if (!request.expected_amount_cents) return Response.json({ error: "Review the total before sending it to the reader." }, { status: 400 });
    const connection = setup.connection;
    if (connection?.provider !== "payarc" || connection.status !== "connected" || connection.environment !== config.environment) {
      return Response.json({ error: "The Payarc merchant account is not ready for this reader." }, { status: 503 });
    }
    // Sign in while reserving the payment. Only send the sale once the
    // database has confirmed the amount and created a new attempt.
    const tokenStartedAt = performance.now();
    const tokenResult = payarcConnectAccessToken(config)
      .catch(() => null)
      .then((token) => ({ token, loginMs: Math.round(performance.now() - tokenStartedAt) }));
    const reserve = () => service.rpc("wayne_begin_payarc_connect_payment", {
      target_connection_id: connection.id, target_order_id: request.order_id, target_terminal_id: reader.id,
      target_location_id: config.locationId, terminal_serial: config.serial, request_key: request.idempotency_key,
      expected_cents: request.expected_amount_cents, split_cents: request.amount_cents ?? null, actor_id: access.profile_id,
    });
    let { data, error } = await reserve();
    if (error || !data) {
      // The reader may still be held by an earlier attempt nobody finished.
      const holds = await readerHolds(service, access.workspace_id!, config, reader.id);
      if (holds.length) {
        if (await settleReaderHolds(service, config, (await tokenResult).token, holds)) ({ data, error } = await reserve());
        if (error || !data) {
          const remaining = await readerHolds(service, access.workspace_id!, config, reader.id);
          if (remaining[0]) return readerBusyResponse(remaining[0], request.order_id);
        }
      }
    }
    if (error || !data) return Response.json({ error: error ? paymentErrorMessage(error) : "The reader payment could not be opened.", retryable_start: true }, { status: 409 });
    const attempt = payarcConnectAttemptSchema.parse(data);
    if (data.duplicate) return stateResponse(attempt);

    const prepareMs = Math.round(performance.now() - startedAt);
    const { token, loginMs } = await tokenResult;
    if (!token) {
      const reason = "Payarc Connect could not sign in. Check the reader configuration.";
      logger.warn("payarc_connect.login_failed", { payment_id: attempt.id, prepare_ms: prepareMs, login_ms: loginMs });
      const state = await saveState(service, attempt.id, { status: "failed", provider_status: "LOGIN_FAILED", failure_reason: reason });
      return stateResponse(attempt, state, reason);
    }
    try {
      const dispatchStartedAt = performance.now();
      const sale = await sendPayarcConnectSale(config, token, attempt);
      logger.info("payarc_connect.dispatch_timing", {
        payment_id: attempt.id, prepare_ms: prepareMs, login_ms: loginMs,
        dispatch_ms: Math.round(performance.now() - dispatchStartedAt),
        outcome: sale.traceId ? "accepted" : sale.rejected ?? "unconfirmed",
      });
      if (sale.rejected) {
        const reason = sale.rejected === "TERMINAL_NOT_ON_V3" ? "The reader needs Payarc Connect V3."
          : sale.rejected === "TERMINAL_OFFLINE" ? "The reader is offline. Check its connection, then try again."
          : "Payarc could not verify the reader connection. Try again in a moment.";
        logger.warn("payarc_connect.sale_not_dispatched", { payment_id: attempt.id, code: sale.rejected });
        const state = await saveState(service, attempt.id, { status: "failed", provider_status: sale.rejected, failure_reason: reason });
        return stateResponse(attempt, state, reason);
      }
      if (sale.traceId) {
        const state = await saveState(service, attempt.id, { status: "pending", trace_id: sale.traceId });
        if (state === "pending") defer?.(() => checkAfterReaderDeadline(service, config, attempt.id));
        else return stateResponse(attempt, state);
      } else logger.warn("payarc_connect.sale_unconfirmed", { payment_id: attempt.id });
    } catch (error) {
      logger.error("payarc_connect.sale_result_not_saved", error, { payment_id: attempt.id });
      // The sale may already be on the reader. The callback can bind the trace
      // even if the original API response or saving that trace was interrupted.
    }
    return stateResponse(attempt);
  }

  let query = service.from("payments").select(attemptFields).eq("workspace_id", access.workspace_id!)
    .eq("location_id", config.locationId).eq("order_id", request.order_id).eq("terminal_id", reader.id)
    .eq("provider", "payarc").eq("metadata->>entry", "payarc_connect");
  if (request.action === "resume") {
    const { data, error } = await query.eq("status", "pending").maybeSingle();
    if (error) return Response.json({ error: "Existing reader payments could not be checked." }, { status: 503 });
    return data ? stateResponse(payarcConnectAttemptSchema.parse(data)) : Response.json({ state: "none" });
  }
  query = request.payment_id ? query.eq("id", request.payment_id) : query.eq("idempotency_key", request.idempotency_key);
  const { data, error } = await query.maybeSingle();
  if (error || !data) return Response.json({ error: "No matching reader attempt could be loaded." }, { status: error ? 503 : 404 });
  const attempt = payarcConnectAttemptSchema.parse(data);
  if (attempt.status !== "pending") return stateResponse(attempt);
  const cancelling = request.action === "cancel";
  if (!attempt.terminal_checkout_id || attempt.metadata.environment !== config.environment ||
      attempt.metadata.payarc_connect_serial !== config.serial) {
    return cancelling
      ? Response.json({ error: "Payarc has not confirmed the request on this reader. The POS cannot send a cancellation yet." }, { status: 409 })
      : stateResponse(attempt, "pending", "Waiting for Payarc to confirm the request on this reader…");
  }

  try {
    const token = await payarcConnectAccessToken(config);
    if (cancelling) {
      const { data: claimed, error } = await service.rpc("wayne_claim_payarc_reader_cancellation", {
        target_payment_id: attempt.id, target_trace_id: attempt.terminal_checkout_id, manual_request: true,
      });
      if (error) throw error;
      if (!claimed) {
        const latest = await readPayarcConnectAttempt(service, attempt.id);
        return stateResponse(latest ?? attempt);
      }
      const accepted = await cancelPayarcConnectSale(config, token, attempt.terminal_checkout_id, config.serial);
      if (accepted) return stateResponse(attempt, "pending", "Cancellation requested. Waiting for the reader to confirm.");
      return Response.json({ error: "Payarc could not cancel the reader payment. The POS is still checking its result." }, { status: 409 });
    }
    const { state, reason, providerStatus } = await checkReaderPayment(service, config, token, attempt, attempt.terminal_checkout_id);
    if (state === "failed" || state === "voided") {
      // A simultaneous manual cancellation must take precedence over auto-retry.
      const latest = await readPayarcConnectAttempt(service, attempt.id);
      return stateResponse(latest ?? attempt, state, reason, providerStatus);
    }
    return stateResponse(attempt, state, reason, providerStatus);
  } catch {
    if (cancelling) return Response.json({ error: "The POS could not confirm the cancellation with Payarc." }, { status: 503 });
    // Polling remains available while a callback or later lookup resolves the attempt.
    return stateResponse(attempt, "pending", expired(attempt) ? reconciliationMessage : undefined);
  }
}
