import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { recoverOrderReaderAttempts } from "@/lib/payments/payarc-connect-operation";
import type { PayarcConnectAttempt } from "@/lib/payments/payarc-connect";

vi.mock("server-only", () => ({}));

function pending(): PayarcConnectAttempt {
  return { id: randomUUID(), terminal_checkout_id: randomUUID(), status: "pending", amount_cents: 1200,
    metadata: { payarc_connect_ref: "0123456789abcdef", payarc_connect_tip_cents: 0, payarc_connect_tax_cents: 0,
      payarc_connect_serial: "0123456789", environment: "sandbox" } };
}

describe("same-order reader ownership", () => {
  it("verifies several attempts but only cancels or replays the physical reader owner", async () => {
    const prior = pending();
    const current = pending();
    const recover = vi.fn(async () => "voided" as const);
    const result = await recoverOrderReaderAttempts([prior, current], { payment_id: current.id, expires_at: new Date(Date.now() + 10_000).toISOString() }, recover);
    expect(result.resolved).toEqual([prior.id, current.id]);
    expect(recover).toHaveBeenCalledWith(prior, false, false, expect.any(AbortSignal), expect.any(Function));
    expect(recover).toHaveBeenCalledWith(current, true, true, expect.any(AbortSignal), expect.any(Function));
  });

  it("preserves an unresolved attempt after a processor failure", async () => {
    const prior = pending();
    const current = pending();
    const result = await recoverOrderReaderAttempts([current, prior], null, async (attempt) => {
      if (attempt.id === prior.id) throw new Error("network");
      return "voided";
    });
    expect(result.result.state).toBe("pending");
    expect(result.resolved).toEqual([current.id]);
  });
});
