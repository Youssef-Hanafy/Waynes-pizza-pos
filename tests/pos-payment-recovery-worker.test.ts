import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recoverPayarcTip } from "@/lib/payments/payarc-tip-operation";
import { POST } from "@/app/api/pos/payment-recovery/worker/route";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/payments/payarc-tip-operation", () => ({ recoverPayarcTip: vi.fn() }));
vi.mock("@/lib/payments/pos-payment-recovery", () => ({
  recoverPosPayarcPayment: vi.fn(),
  recoverPosExcessRefund: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createServiceSupabaseClient: () => db }));

const token = "a".repeat(64);
const write = vi.fn(async () => ({ error: null }));
const query = {
  select: () => query,
  eq: () => query,
  maybeSingle: async () => ({ data: { token } }),
};
const db = {
  from: (table: string) => table === "scheduled_job_tokens" ? query : { upsert: write },
  rpc: vi.fn(async (...args: [string, Record<string, unknown>?]) => { void args; return { data: [] as unknown[], error: null }; }),
};

function request(secret = token) {
  return new Request("https://app.hanafymedia.com/api/pos/payment-recovery/worker", {
    method: "POST", headers: { "x-wayne-job-token": secret },
  });
}

describe("scheduled POS recovery worker", () => {
  beforeEach(() => { vi.clearAllMocks(); db.rpc.mockImplementation(async () => ({ data: [], error: null })); });
  afterEach(() => vi.unstubAllEnvs());

  it("rejects unauthenticated dispatch without touching attempts or writing a heartbeat", async () => {
    expect((await POST(request("wrong"))).status).toBe(401);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("records an authenticated scheduler run even with no outstanding payments", async () => {
    expect((await POST(request())).status).toBe(200);
    expect(db.rpc).toHaveBeenCalledWith("wayne_claim_pos_payment_recovery", { job_token: expect.any(String) });
    expect(write).toHaveBeenCalledWith({
      singleton: true, ran_at: expect.any(String), checked_attempts: 0, checked_refunds: 0, checked_tips: 0,
    });
  });

  it("reconciles claimed Payarc tips in the same scheduled run and records the count", async () => {
    const operation = { id: "saved-tip", state: "needs_review" };
    db.rpc.mockImplementation(async (name) => ({ data: name === "wayne_claim_payarc_tip_recovery" ? [operation] : [], error: null }));
    expect((await POST(request())).status).toBe(200);
    expect(recoverPayarcTip).toHaveBeenCalledWith(db, operation);
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ checked_tips: 1 }));
  });
  it("keeps payment recovery running when automatic refund submissions are paused", async () => {
    vi.stubEnv("POS_EXCESS_REFUNDS_PAUSED", "1");
    expect((await POST(request())).status).toBe(200);
    expect(db.rpc.mock.calls).toEqual([["wayne_claim_pos_payment_recovery", { job_token: expect.any(String) }], ["wayne_claim_payarc_tip_recovery"]]);
    expect(write).toHaveBeenCalledOnce();
  });
});
