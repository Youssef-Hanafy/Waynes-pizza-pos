import { afterEach, describe, expect, it, vi } from "vitest";
import { createPayarcProvider, payarcDeclineReason } from "@/lib/payments/payarc";
import { executePayarcPayment } from "@/lib/payments/payarc-operation";
import type { createServiceSupabaseClient } from "@/lib/supabase/server";

vi.mock("server-only", () => ({}));

const charge = { sourceId: "token", amountCents: 4180, idempotencyKey: "stable-key-123456", referenceId: "WAYNES 706599d95439466a8a", note: "Order" };
const provider = () => createPayarcProvider({ apiToken: "private", environment: "production" });

afterEach(() => vi.unstubAllGlobals());

describe("Payarc card refusals", () => {
  it("treats a declined card as final, with a short reason and no processor text", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status: "error", message: "Insufficient Funds", card_number: "4111111111111111" }, { status: 402 })));
    const error = await provider().createOnlinePayment(charge).catch((caught: unknown) => caught) as { retryable: boolean; code: string; message: string };
    expect(error).toMatchObject({ retryable: false, code: "PAYARC_DECLINED_402" });
    expect(error.message).toContain("Insufficient funds");
    expect(error.message).toContain("Nothing was charged");
    expect(error.message).not.toContain("4111");
  });

  it.each([400, 422])("treats a %i refusal as final", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ message: "Card declined" }, { status })));
    await expect(provider().createOnlinePayment(charge)).rejects.toMatchObject({ retryable: false, code: `PAYARC_DECLINED_${status}` });
  });

  it.each([408, 409, 429, 500, 502, 503])("keeps a %i answer uncertain, so the card is checked before another charge", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ message: "Insufficient funds" }, { status })));
    await expect(provider().createOnlinePayment(charge)).rejects.toMatchObject({ retryable: true, code: `PAYARC_HTTP_${status}` });
  });

  it("keeps a network failure uncertain", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("socket hang up")));
    await expect(provider().createOnlinePayment(charge)).rejects.toMatchObject({ retryable: true, code: "NETWORK" });
  });

  it("does not change status reads, refunds or tip adjustments", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ message: "declined" }, { status: 402 })));
    await expect(provider().getPaymentStatus("charge")).rejects.toMatchObject({ retryable: true, code: "PAYARC_HTTP_402" });
  });

  it("closes the attempt as failed so the order is not left frozen", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ message: "Insufficient funds" }, { status: 402 })));
    const rpc = vi.fn().mockResolvedValue({ data: { status: "failed" }, error: null });
    const service = { rpc } as unknown as ReturnType<typeof createServiceSupabaseClient>;
    await expect(executePayarcPayment(service, provider(), "connection", {
      payment_id: "706599d9-5439-466a-8aa3-1f0cfd3a37b8", amount_cents: 4180, reference: charge.referenceId, duplicate: false, status: "pending",
    }, "token", "stable-key-123456")).rejects.toMatchObject({ retryable: false });
    expect(rpc).toHaveBeenCalledWith("wayne_settle_payment", { payload: expect.objectContaining({
      payment_id: "706599d9-5439-466a-8aa3-1f0cfd3a37b8", status: "failed", provider_status: "PAYARC_DECLINED_402",
    }) });
  });

  it("maps common decline wording to a short reason", () => {
    expect(payarcDeclineReason({ message: "INSUFFICIENT FUNDS" })).toBe("Insufficient funds");
    expect(payarcDeclineReason({ error: "Expired card" })).toBe("The card is expired");
    expect(payarcDeclineReason({ message: "CVV mismatch" })).toBe("The security code did not match");
    expect(payarcDeclineReason({ message: "Do Not Honor" })).toBe("The bank declined it (do not honor)");
    expect(payarcDeclineReason({ message: "something else" })).toBeNull();
    expect(payarcDeclineReason(null)).toBeNull();
  });
});
