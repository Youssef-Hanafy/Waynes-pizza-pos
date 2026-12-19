import { recoverPayarcTip, type PayarcTipOperation } from "@/lib/payments/payarc-tip-operation";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { logger } from "@/lib/logging/logger";
import { recoverPosExcessRefund, recoverPosPayarcPayment } from "@/lib/payments/pos-payment-recovery";
import { payarcConnectConfig, readPayarcReaderStatus } from "@/lib/payments/payarc-connect";
import { createServiceSupabaseClient } from "@/lib/supabase/server";

export const maxDuration = 60;

export async function POST(request: Request) {
  const service = createServiceSupabaseClient();
  const presented = Buffer.from(request.headers.get("x-wayne-job-token") ?? "");
  const { data: secret } = await service.from("scheduled_job_tokens")
    .select("token").eq("name", "pos_payment_recovery").maybeSingle();
  const expected = Buffer.from(secret?.token ?? "");
  if (expected.length < 32 || presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return new Response(null, { status: 401 });
  }

  const body: unknown = await request.json().catch(() => null);
  if (body && typeof body === "object" && "action" in body && body.action === "reader-status") {
    const config = payarcConnectConfig();
    if (!config) return Response.json({ error: "payarc_connect_configuration_unavailable" }, { status: 503 });
    try {
      return Response.json(await readPayarcReaderStatus(config), { headers: { "Cache-Control": "no-store" } });
    } catch {
      return Response.json({ error: "payarc_connect_authentication_failed" }, { status: 502 });
    }
  }
  const jobToken = randomUUID();
  const { data, error } = await service.rpc("wayne_claim_pos_payment_recovery", { job_token: jobToken });
  if (error) return new Response(null, { status: 503 });
  const ids = (data ?? []) as string[];
  const { data: excess, error: refundError } = process.env.POS_EXCESS_REFUNDS_PAUSED === "1"
    ? { data: [], error: null }
    : await service.rpc("wayne_claim_pos_excess_refunds", { job_token: jobToken });
  if (refundError) logger.warn("pos.payment_excess_claim_failed", { code: refundError.code });
  const refunds = ((excess ?? []) as string[]).map(async (id) => {
    try { await recoverPosExcessRefund(service, id); }
    catch { logger.warn("pos.payment_excess_needs_review", { payment_id: id }); }
  });
  const tips = await service.rpc("wayne_claim_payarc_tip_recovery");
  if (tips.error) logger.warn("pos.tip_recovery_claim_failed", { code: tips.error.code });
  const tipJobs = ((tips.data ?? []) as PayarcTipOperation[]).map(async (op) => {
    try { await recoverPayarcTip(service, op); }
    catch { logger.warn("pos.tip_recovery_failed", { operation_id: op.id }); }
  });
  await Promise.all([...tipJobs, ...refunds, ...ids.map(async (id) => {
    let code: string | null = null;
    try {
      const { data: job, error: lookupError } = await service.from("pos_payment_recovery")
        .select("phase,checks").eq("payment_id", id).maybeSingle();
      if (lookupError) throw new Error("Job state unavailable.");
      const state = await recoverPosPayarcPayment(service, id, job?.phase === "cancel_requested");
      if (state === "pending" && job?.checks === 5) logger.warn("pos.payment_needs_review", { payment_id: id });
    } catch {
      code = "RECOVERY_READ_FAILED";
      logger.warn("pos.payment_recovery_read_failed", { payment_id: id });
    }
    const saved = await service.rpc("wayne_finish_pos_payment_recovery", {
      job_token: jobToken, target_payment_id: id, error_code: code,
    });
    if (saved.error) logger.warn("pos.payment_recovery_save_failed", { payment_id: id, code: saved.error.code });
  })]);
  const heartbeat = await service.from("pos_payment_recovery_heartbeat").upsert({
    singleton: true, ran_at: new Date().toISOString(), checked_attempts: ids.length, checked_refunds: refunds.length, checked_tips: tipJobs.length,
  });
  if (heartbeat.error) return new Response(null, { status: 503 });
  return Response.json({ checked: ids.length, refunds: refunds.length, tips: tipJobs.length });
}
