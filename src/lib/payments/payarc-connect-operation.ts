import "server-only";

import type { CurrentAccess } from "@/lib/auth/permissions";
import { logger } from "@/lib/logging/logger";
import { readPaymentConnection } from "@/lib/payments/config";
import { paymentErrorMessage, terminalActionSchema } from "@/lib/payments/schemas";
import { createServiceSupabaseClient } from "@/lib/supabase/server";
import type { z } from "zod";
import {
  cancelPayarcConnectSale, payarcConnectAttemptSchema, payarcConnectConfig, payarcConnectAccessToken,
  payarcConnectNoticeTrace, payarcConnectOutcome, payarcSaleFingerprint, readPayarcConnectSale, sendPayarcConnectSale, type PayarcConnectAttempt, type PayarcConnectConfig,
} from "./payarc-connect";

type Service = ReturnType<typeof createServiceSupabaseClient>;
type TerminalRequest = z.infer<typeof terminalActionSchema>;
const attemptFields = "id,terminal_checkout_id,status,amount_cents,metadata";

const stateResponse = (attempt: PayarcConnectAttempt, state = attempt.status, reason?: string) =>
  Response.json({ payment_id: attempt.id, amount_cents: attempt.amount_cents, state, ...(reason ? { reason } : {}) }, { headers: { "Cache-Control": "no-store" } });

export async function getPayarcConnectReader(access: Pick<CurrentAccess, "workspace_id" | "location_id">) {
  // A configured counter owns this tender, even if setup is incomplete.
  if (!access.workspace_id || !access.location_id || access.location_id !== process.env.PAYARC_CONNECT_LOCATION_ID) return null;
  const config = payarcConnectConfig();
  if (!config) return { ready: false as const };
  const service = createServiceSupabaseClient();
  const { data, error } = await service.from("payment_terminals").select("id,label")
    .eq("workspace_id", access.workspace_id).eq("location_id", config.locationId)
    .eq("device_id", config.serial).eq("status", "active").eq("terminal_type", "provider_reader").maybeSingle();
  if (error || !data) return { ready: false as const };
  return { ready: true as const, config, reader: { id: data.id as string, label: data.label as string, payarc_connect: true as const } };
}

async function saveState(service: Service, paymentId: string, payload: object): Promise<PayarcConnectAttempt["status"]> {
  const { data, error } = await service.rpc("wayne_settle_payarc_connect_payment", { target_payment_id: paymentId, payload });
  if (error || !data) throw new Error("Could not record the reader result.");
  return data as PayarcConnectAttempt["status"];
}

export async function notePosPayment(service: Service, id: string, phase: string, code?: string) {
  const { error } = await service.rpc("wayne_note_pos_payment", { target_payment_id: id, next_phase: phase, error_code: code ?? null });
  if (error) logger.warn("pos.payment_recovery_note_failed", { payment_id: id, phase, code: error.code });
}

export async function applyPayarcConnectOutcome(service: Service, attempt: PayarcConnectAttempt, body: unknown) {
  const result = payarcConnectOutcome(body, attempt);
  if (!result) {
    if (attempt.status === "pending") await notePosPayment(service, attempt.id, "unknown", body ? "UNRECOGNIZED_READER_RESULT" : "READER_STATUS_UNAVAILABLE");
    return attempt.status;
  }
  return saveState(service, attempt.id, {
    status: result.status, trace_id: result.traceId, provider_status: result.providerStatus,
    charge_id: result.chargeId, card_brand: result.card?.brand, card_last4: result.card?.last4,
    failure_reason: result.failureReason,
  });
}

export async function reconcilePayarcConnectNotice(service: Service, config: PayarcConnectConfig, attempt: PayarcConnectAttempt, notice: unknown) {
  if (attempt.status === "captured") return true;
  if (attempt.metadata.environment !== config.environment || attempt.metadata.payarc_connect_serial !== config.serial) return false;
  const traceId = payarcConnectNoticeTrace(notice, attempt);
  if (!traceId) return false;

  // An inbound notification can only prompt a lookup. Payarc Connect's
  // authenticated response establishes the final outcome.
  const token = await payarcConnectAccessToken(config);
  const transaction = await readPayarcConnectSale(config, token, traceId);
  if (!attempt.terminal_checkout_id && attempt.status === "pending" && !payarcConnectOutcome(transaction, attempt) && payarcConnectNoticeTrace(transaction, attempt)) {
    await saveState(service, attempt.id, { status: "pending", trace_id: traceId });
  }
  const state = await applyPayarcConnectOutcome(service, { ...attempt, terminal_checkout_id: traceId }, transaction);
  return state !== "pending";
}

export async function readPayarcConnectAttempt(service: Service, paymentId: string) {
  const { data, error } = await service.from("payments").select(attemptFields).eq("id", paymentId)
    .eq("provider", "payarc").eq("metadata->>entry", "payarc_connect").maybeSingle();
  if (error) throw new Error("Could not load the reader payment.");
  return data ? payarcConnectAttemptSchema.parse(data) : null;
}

export async function reconcilePayarcConnectAttempt(service: Service, config: NonNullable<ReturnType<typeof payarcConnectConfig>>, attempt: PayarcConnectAttempt, cancel = false) {
  if (attempt.status !== "pending") return attempt.status;
  if (attempt.metadata.environment !== config.environment || attempt.metadata.payarc_connect_serial !== config.serial) throw new Error("Reader configuration changed.");
  if (!attempt.terminal_checkout_id) {
    const stale = await service.rpc("wayne_expire_unsent_pos_reader_attempt", { target_payment_id: attempt.id });
    if (stale.data === true) return "failed";
    return attempt.status;
  }
  const token = await payarcConnectAccessToken(config);
  if (cancel) {
    try {
      if (await cancelPayarcConnectSale(config, token, attempt.terminal_checkout_id, config.serial)) {
        return saveState(service, attempt.id, { status: "voided", trace_id: attempt.terminal_checkout_id, provider_status: "CANCELLED" });
      }
    }
    catch { await notePosPayment(service, attempt.id, "cancel_requested", "CANCEL_NOT_CONFIRMED"); }
  }
  return applyPayarcConnectOutcome(service, attempt, await readPayarcConnectSale(config, token, attempt.terminal_checkout_id));
}

/**
 * Reopen a stuck attempt on explicit reader selection. Keep a shared deadline
 * across Payarc reads and cancellation so the register can move on promptly.
 */
export async function recoverReaderForCheckout(
  service: Service, config: NonNullable<ReturnType<typeof payarcConnectConfig>>,
  attempt: PayarcConnectAttempt, stale: boolean, permitReplay: boolean,
  signal = AbortSignal.timeout(8_000),
  onTrace?: () => void,
  getToken = () => payarcConnectAccessToken(config, signal),
): Promise<PayarcConnectAttempt["status"]> {
  if (attempt.metadata.environment !== config.environment || attempt.metadata.payarc_connect_serial !== config.serial) return "pending";
  let trace = attempt.terminal_checkout_id;
  if (!trace) {
    const expired = await service.rpc("wayne_expire_unsent_pos_reader_attempt", { target_payment_id: attempt.id });
    if (expired.data === true) return "failed";
    if (!permitReplay) return "pending";
  }
  const token = await getToken();
  if (!trace) {
    const intent = { target_payment_id: attempt.id, sale_fingerprint: payarcSaleFingerprint(config, attempt) };
    // If the old request is still signing in, take over its unsent attempt.
    // If it already claimed dispatch, use at most one exact-payload replay.
    const replay = await service.rpc("wayne_claim_pos_reader_replay", intent);
    if (replay.error) return "pending";
    if (replay.data !== true) {
      const takeover = await service.rpc("wayne_claim_pos_reader_submission", intent);
      if (takeover.error || takeover.data !== true) return "pending";
    }
    // Same persisted attempt, request payload and X-Idempotency-Key. Never
    // replay old unknown submissions outside this short dispatch lease.
    const answer = await sendPayarcConnectSale(config, token, attempt, signal);
    if (!answer.traceId) return "pending";
    trace = answer.traceId;
    const observed = await saveState(service, attempt.id, { status: "pending", trace_id: trace });
    if (observed !== "pending") return observed;
    onTrace?.();
  }
  const current = { ...attempt, terminal_checkout_id: trace };
  const readBudget = stale || !attempt.terminal_checkout_id ? AbortSignal.any([signal, AbortSignal.timeout(2_500)]) : signal;
  // A stuck status request must leave time for the separately authenticated
  // cancellation endpoint to confirm whether the old sale can be released.
  const first = await readPayarcConnectSale(config, token, trace, readBudget).catch(() => null);
  const known = payarcConnectOutcome(first, current);
  if (known) return applyPayarcConnectOutcome(service, current, first);
  const reportedStatus = first && typeof first === "object" && "status" in first ? first.status : null;
  if (typeof reportedStatus === "string" && ["PROCESSING", "PIN ENTRY", "AWAITING CUSTOMER"].includes(reportedStatus.trim().toUpperCase())) return "pending";
  if (signal.aborted || !stale || !attempt.terminal_checkout_id) return "pending";
  await notePosPayment(service, attempt.id, "cancel_requested");
  try {
    if (await cancelPayarcConnectSale(config, token, trace, config.serial, trace, signal)) {
      return saveState(service, attempt.id, { status: "voided", trace_id: trace, provider_status: "CANCELLED" });
    }
  } catch { /* A request without a confirmed result does not release the reader. */ }
  return applyPayarcConnectOutcome(service, current, await readPayarcConnectSale(config, token, trace, signal));
}

type ReaderRecoveryLease = { payment_id: string; expires_at: string };

export async function recoverOrderReaderAttempts(
  attempts: PayarcConnectAttempt[],
  lease: ReaderRecoveryLease | null,
  recover: (attempt: PayarcConnectAttempt, stale: boolean, replay: boolean, signal: AbortSignal, onTrace: () => void) => Promise<PayarcConnectAttempt["status"]>,
  signal = AbortSignal.timeout(8_000),
) {
  const expires = lease ? Date.parse(lease.expires_at) : 0;
  const results = await Promise.all(attempts.map(async (attempt) => {
    const ownsReader = lease?.payment_id === attempt.id;
    let readerReady = false;
    let state: PayarcConnectAttempt["status"] = "pending";
    try {
      state = await recover(attempt, ownsReader, ownsReader && expires > Date.now(), signal, () => { readerReady = true; });
    } catch {
      logger.warn("pos.reader_resume_unconfirmed", { payment_id: attempt.id });
    }
    return { attempt, state, readerReady };
  }));
  const resolved = results.filter(({ state }) => state !== "pending").map(({ attempt }) => attempt.id);
  // An older approved charge still counts, even when the newest attempt failed.
  const result = results.find(({ state }) => state === "captured")
    ?? results.find(({ state }) => state === "pending") ?? results[0];
  return { result, resolved };
}

export async function handlePayarcConnectPayment(access: CurrentAccess, request: TerminalRequest, setup: NonNullable<Awaited<ReturnType<typeof getPayarcConnectReader>>>) {
  if (!setup.ready) return Response.json({ error: "The PAX reader setup is incomplete." }, { status: 503 });
  const { config, reader } = setup;
  if (request.terminal_id !== reader.id) return Response.json({ error: "That reader is unavailable at this counter." }, { status: 404 });
  const service = createServiceSupabaseClient();
  if (request.action === "release") return Response.json({ error: "Check or cancel the earlier payment from the recovery controls." }, { status: 409 });
  if (request.action === "start") {
    if (!request.expected_amount_cents) return Response.json({ error: "Review the total before sending it to the reader." }, { status: 400 });
    const connection = await readPaymentConnection("online", { workspaceId: access.workspace_id!, locationId: config.locationId });
    if (connection?.provider !== "payarc" || connection.status !== "connected" || connection.environment !== config.environment) {
      return Response.json({ error: "The Payarc merchant account is not ready for this reader." }, { status: 503 });
    }
    const { data: dispatch } = await service.from("pos_reader_dispatch").select("payment_id,expires_at").eq("terminal_id", reader.id).maybeSingle();
    if (dispatch && Date.parse(dispatch.expires_at) <= Date.now()) {
      // Expiry permits a status check. It does not prove the reader is idle.
      try {
        const previous = await readPayarcConnectAttempt(service, dispatch.payment_id);
        if (previous) await reconcilePayarcConnectAttempt(service, config, previous);
      } catch {
        logger.warn("pos.reader_prior_check_failed", { terminal_id: reader.id, payment_id: dispatch.payment_id });
      }
    }
    const { data, error } = await service.rpc("wayne_begin_payarc_connect_payment", {
      target_connection_id: connection.id, target_order_id: request.order_id, target_terminal_id: reader.id,
      target_location_id: config.locationId, terminal_serial: config.serial, request_key: request.idempotency_key,
      expected_cents: request.expected_amount_cents, split_cents: request.amount_cents ?? null, actor_id: access.profile_id,
    });
    if (error || !data) return Response.json({ error: error?.code === "55P03"
      ? "This reader is finishing an earlier payment. You can take cash or use another method."
      : error ? paymentErrorMessage(error) : "The reader payment could not be opened.", retryable_start: ["55P03", "40001", "22023", "PWA01"].includes(error?.code ?? "") }, { status: 409 });
    const attempt = payarcConnectAttemptSchema.parse(data);
    if (data.duplicate) return stateResponse(attempt);

    let token: string;
    try { token = await payarcConnectAccessToken(config); }
    catch {
      const reason = "Payarc Connect could not sign in. Check the reader configuration.";
      const failed = await service.rpc("wayne_fail_unsent_reader_login", { target_payment_id: attempt.id });
      return failed.data === true ? stateResponse(attempt, "failed", reason) : stateResponse(attempt);
    }
    try {
      const claim = await service.rpc("wayne_claim_pos_reader_submission", { target_payment_id: attempt.id, sale_fingerprint: payarcSaleFingerprint(config, attempt) });
      if (claim.error || claim.data !== true) return stateResponse(attempt);
      const sale = await sendPayarcConnectSale(config, token, attempt);
      if (sale.rejected) {
        const reason = sale.rejected === "TERMINAL_NOT_ON_V3" ? "The reader needs Payarc Connect V3."
          : sale.rejected === "TERMINAL_OFFLINE" ? "Payarc Connect V3 is disconnected. Open Payarc Connect on the PAX." : "Payarc could not verify the reader connection.";
        const state = await saveState(service, attempt.id, { status: "failed", provider_status: sale.rejected, failure_reason: reason });
        return stateResponse(attempt, state, reason);
      }
      if (sale.traceId) {
        const state = await saveState(service, attempt.id, { status: "pending", trace_id: sale.traceId });
        await notePosPayment(service, attempt.id, "awaiting_customer");
        return stateResponse(attempt, state);
      }
      await notePosPayment(service, attempt.id, "unknown", "READER_START_RESULT_UNKNOWN");
    } catch {
      // The sale may already be on the reader. The callback can bind the trace
      // even if the original API response or saving that trace was interrupted.
      await notePosPayment(service, attempt.id, "unknown", "READER_START_INTERRUPTED");
    }
    return stateResponse(attempt);
  }

  let query = service.from("payments").select(attemptFields).eq("workspace_id", access.workspace_id!)
    .eq("location_id", config.locationId).eq("order_id", request.order_id).eq("terminal_id", reader.id)
    .eq("provider", "payarc").eq("metadata->>entry", "payarc_connect");
  if (request.action === "resume") {
    const [open, dispatch] = await Promise.all([
      query.eq("status", "pending").order("created_at", { ascending: false }).limit(9),
      service.from("pos_reader_dispatch").select("payment_id,expires_at").eq("terminal_id", reader.id).maybeSingle(),
    ]);
    if (open.error || dispatch.error) return Response.json({ error: "Existing reader payments could not be checked." }, { status: 503 });
    if (!open.data?.length) {
      // A callback or worker may have released the lease before the cashier
      // pressed Card reader. Reuse the same retry shortcut in that case.
      const { data: last, error } = await service.from("payments").select(attemptFields)
        .eq("workspace_id", access.workspace_id!).eq("location_id", config.locationId).eq("order_id", request.order_id)
        .eq("terminal_id", reader.id).eq("provider", "payarc").eq("metadata->>entry", "payarc_connect")
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) return Response.json({ error: "Earlier reader payments could not be checked." }, { status: 503 });
      if (!last || last.status === "captured") return Response.json({ state: "none" });
      return stateResponse(payarcConnectAttemptSchema.parse(last));
    }
    // Fan out bounded checks. Eight simultaneous processor reads share a
    // deadline. Older records remain owned by the durable worker.
    const pending = open.data.slice(0, 8).flatMap((row) => {
      const attempt = payarcConnectAttemptSchema.safeParse(row);
      if (attempt.success) return [attempt.data];
      logger.warn("pos.reader_attempt_shape_unrecognized", { payment_id: row.id });
      return [];
    });
    if (!pending.length) return Response.json({ state: "pending" });
    let login: ReturnType<typeof payarcConnectAccessToken> | undefined;
    const { result, resolved } = await recoverOrderReaderAttempts(pending, dispatch.data,
      (attempt, stale, replay, signal, onTrace) => recoverReaderForCheckout(service, config, attempt, stale, replay, signal, onTrace,
        () => login ??= payarcConnectAccessToken(config, signal)));
    const incomplete = pending.length !== open.data.length && result.state !== "captured";
    return Response.json({
      state: incomplete ? "pending" : result.state,
      payment_id: result.attempt.id, amount_cents: result.attempt.amount_cents,
      resolved_payment_ids: resolved, reader_ready: result.readerReady && !incomplete,
    }, { headers: { "Cache-Control": "no-store" } });
  }
  query = request.payment_id ? query.eq("id", request.payment_id) : query.eq("idempotency_key", request.idempotency_key);
  const { data, error } = await query.maybeSingle();
  if (error || !data) return Response.json({ error: "No matching reader attempt could be loaded." }, { status: error ? 503 : 404 });
  const attempt = payarcConnectAttemptSchema.parse(data);
  if (attempt.status !== "pending") return stateResponse(attempt);
  const cancel = request.action === "cancel";
  if (cancel) await notePosPayment(service, attempt.id, "cancel_requested");
  try {
    const current = cancel ? (await readPayarcConnectAttempt(service, attempt.id)) ?? attempt : attempt;
    return stateResponse(current, await reconcilePayarcConnectAttempt(service, config, current, cancel));
  } catch {
    await notePosPayment(service, attempt.id, cancel ? "cancel_requested" : "unknown", "READER_STATUS_INTERRUPTED");
    return stateResponse(attempt);
  }
}
