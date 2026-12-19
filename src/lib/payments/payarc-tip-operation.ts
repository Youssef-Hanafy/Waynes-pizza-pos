import "server-only";
import type { createServiceSupabaseClient } from "@/lib/supabase/server";
import { PaymentProviderError, type PaymentProvider, type ProviderPayment } from "./provider";
import type { TipCapture } from "./tip-capture";
import { paymentConnectionSchema } from "./capabilities";
import { buildWebhookProvider } from "./registry";
import { logger } from "@/lib/logging/logger";

type Service = ReturnType<typeof createServiceSupabaseClient>;
export type PayarcTipOperation = {
  id: string; payment_id: string; order_id: string; workspace_id: string; connection_id: string;
  provider_payment_id: string; extra_tip_cents: number; original_amount_cents: number; original_tip_cents: number | null;
  target_amount_cents: number; target_tip_cents: number | null; state: "pending" | "succeeded" | "failed" | "needs_review";
  attempt_number: number; submitted_at: string | null; skipped_at: string | null; created_at: string;
};
const observation = (p: ProviderPayment) => ({ provider_payment_id: p.providerPaymentId, status: p.status, provider_status: p.providerStatus, amount_cents: p.amountCents, tip_amount: p.tipAmountCents });
const matches = (op: PayarcTipOperation, p: ProviderPayment) => op.target_tip_cents !== null && p.providerPaymentId === op.provider_payment_id && p.status === "captured" && p.amountCents === op.target_amount_cents && p.tipAmountCents === op.target_tip_cents;
const unchanged = (op: PayarcTipOperation, p: ProviderPayment) => p.providerPaymentId === op.provider_payment_id && p.status === "captured" && p.amountCents === op.original_amount_cents && p.tipAmountCents === op.original_tip_cents;

async function note(service: Service, op: PayarcTipOperation, event: string, details: Record<string, unknown>, outcome: string | null = null) {
  const saved = await service.rpc("wayne_note_payarc_tip_check", { target_operation_id: op.id, target_attempt: op.attempt_number, event_name: event, details, outcome });
  if (saved.error) {
    logger.warn("payments.payarc_tip_audit_save_failed", { operation_id: op.id, attempt: op.attempt_number, event, details: JSON.stringify(details), code: saved.error.code });
    throw new PaymentProviderError("The tip check could not be saved. Check the same request again.", "DATABASE", true);
  }
}

async function complete(service: Service, op: PayarcTipOperation, current: ProviderPayment) {
  const completed = await service.rpc("wayne_complete_payarc_tip", { target_operation_id: op.id, observed: observation(current) });
  if (completed.error) throw new PaymentProviderError("Payarc answered, but the tip receipt needs recovery. Check this same request again before paying the driver.", "DATABASE", true);
}

async function check(service: Service, op: PayarcTipOperation, current: ProviderPayment, rejected = false) {
  if (matches(op, current)) {
    await note(service, op, "readback", observation(current));
    await complete(service, op, current);
    return true;
  }
  // An old amount alone is inconclusive. Only a documented rejection or a
  // settled charge with the exact original amount and tip proves no adjustment.
  const failed = unchanged(op, current) && (rejected || current.providerStatus === "settled");
  await note(service, op, "readback", { ...observation(current), code: failed ? "TIP_NOT_APPLIED" : "TIP_UNCONFIRMED" }, failed ? "failed" : "pending");
  return false;
}

/** A submitted, uncertain operation is read-only until its outcome is known. */
export async function runPayarcTipOperation(options: {
  service: Service; workspaceId: string; paymentId: string; providerPaymentId: string; extraCents: number; provider: PaymentProvider;
}): Promise<TipCapture> {
  const { service, provider } = options;
  if (provider.code !== "payarc" || !provider.adjustTip) throw new PaymentProviderError("Payarc tip adjustment is not configured.", "NOT_CONFIGURED");
  let current: ProviderPayment;
  try { current = await provider.getPaymentStatus(options.providerPaymentId, { timeoutMs: 7_000 }); }
  catch (cause) {
    await reservePayarcTipPreflightFailure(service, options.workspaceId, options.paymentId, options.extraCents, cause);
    throw new PaymentProviderError("Payarc could not verify the original card. Retry or Skip the saved tip.", "TIP_PREFLIGHT_FAILED", true);
  }
  const claim = await service.rpc("wayne_claim_payarc_tip", { target_payment_id: options.paymentId, target_workspace_id: options.workspaceId, extra_tip: options.extraCents, observed: observation(current) });
  if (claim.error || !claim.data) throw new PaymentProviderError(claim.error?.message ?? "The Payarc tip request could not be saved.", "TIP_RESERVATION", true);
  const op = claim.data as PayarcTipOperation;
  if (op.state === "succeeded" && !matches(op, current)) throw new PaymentProviderError("The completed Payarc tip no longer matches the charge. Review this payment before cash-out.", "TIP_CONFLICT", true);
  if (op.state !== "succeeded") {
    let rejected = false;
    if (!matches(op, current) && op.extra_tip_cents > 0 && op.state === "pending" && op.target_tip_cents !== null) {
      const submission = await service.rpc("wayne_submit_payarc_tip_attempt", { target_operation_id: op.id, target_attempt: op.attempt_number });
      if (submission.error) throw new PaymentProviderError("The Payarc tip reservation could not be checked. Check this same request again.", "DATABASE", true);
      if (submission.data === true) {
        try {
          current = await provider.adjustTip(op.provider_payment_id, {
            tipCents: op.target_tip_cents, idempotencyKey: `payarc-tip-${op.id}${op.attempt_number === 1 ? "" : `-${op.attempt_number}`}`,
            onResponse: async (details) => note(service, op, "processor_response", details),
          });
        } catch (error) {
          const problem = error as PaymentProviderError & { httpStatus?: number; declineReason?: string | null };
          rejected = problem.httpStatus === 422 && Boolean(problem.declineReason);
          await note(service, op, "processor_error", { code: problem.code ?? "UNKNOWN", http_status: problem.httpStatus ?? null, reason: problem.declineReason ?? null });
          current = await provider.getPaymentStatus(op.provider_payment_id, { timeoutMs: 7_000 });
        }
      } else current = await provider.getPaymentStatus(op.provider_payment_id, { timeoutMs: 7_000 });
    }
    if (!await check(service, op, current, rejected)) {
      const message = unchanged(op, current) && current.providerStatus === "settled"
        ? "Payarc charge is no longer eligible for tip adjustment. The batch is closed. You can skip the saved tip."
        : "Payarc has not confirmed the saved extra tip and total. Use Retry or Skip on Deliveries.";
      throw new PaymentProviderError(message, "TIP_UNCONFIRMED", true);
    }
  }
  return { order_id: op.order_id, payment_id: op.payment_id, captured_cents: op.target_amount_cents, tip_cents: op.extra_tip_cents,
    provider_payment_id: op.provider_payment_id, card_brand: current.cardBrand, card_last4: current.cardLast4 };
}

/** Save the amount even if the processor could not be read before submission. */
export async function reservePayarcTipPreflightFailure(service: Service, workspaceId: string, paymentId: string, extraCents: number, error: unknown) {
  const claim = await service.rpc("wayne_claim_payarc_tip", { target_payment_id: paymentId, target_workspace_id: workspaceId, extra_tip: extraCents, observed: null });
  if (claim.error || !claim.data) throw new PaymentProviderError(claim.error?.message ?? "The tip request could not be saved. Check the card and try again.", "TIP_RESERVATION", true);
  const op = claim.data as PayarcTipOperation;
  await note(service, op, "preflight_error", { code: error instanceof PaymentProviderError ? error.code : "PREFLIGHT_READ_FAILED" });
}

async function originalProvider(service: Service, op: PayarcTipOperation) {
  const { data, error } = await service.from("payment_connections").select("*").eq("id", op.connection_id).eq("workspace_id", op.workspace_id).eq("provider", "payarc").maybeSingle();
  const connection = paymentConnectionSchema.safeParse(data);
  const provider = !error && connection.success ? buildWebhookProvider(connection.data) : null;
  if (!provider) throw new PaymentProviderError("The original Payarc connection is unavailable.", "NOT_CONFIGURED", true);
  return provider;
}

export async function recoverPayarcTip(service: Service, op: PayarcTipOperation, retryActorId?: string) {
  try {
    const provider = await originalProvider(service, op);
    const current = await provider.getPaymentStatus(op.provider_payment_id, { timeoutMs: 7_000 });
    if (matches(op, current)) { await check(service, op, current); return "succeeded"; }
    if (retryActorId && op.state === "failed" && !op.skipped_at) {
      const reset = await service.rpc("wayne_retry_payarc_tip", { target_operation_id: op.id, target_workspace_id: op.workspace_id, observed: observation(current), actor_id: retryActorId });
      if (reset.error || !reset.data) return "failed";
      await runPayarcTipOperation({ service, provider, workspaceId: op.workspace_id, paymentId: op.payment_id, providerPaymentId: op.provider_payment_id, extraCents: op.extra_tip_cents });
      return "succeeded";
    }
    if (!op.submitted_at && unchanged(op, current)) {
      // A reservation may have survived a crash before submission. The RPC
      // verifies the current generation is still unsubmitted before freeing it.
      await note(service, op, "readback", { ...observation(current), code: "NOT_SUBMITTED" }, "unsubmitted");
      return "failed";
    }
    await check(service, op, current);
    return "pending";
  } catch (error) {
    await note(service, op, "recovery_error", { code: error instanceof PaymentProviderError ? error.code : "RECOVERY_READ_FAILED" }, "pending");
    return "pending";
  }
}
