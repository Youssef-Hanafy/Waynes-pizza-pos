import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { reconcilePayarcConnectNotice } from "@/lib/payments/payarc-connect-operation";
import {
  checkPayarcConnectReader, readPayarcReaderStatus, payarcConnectCallbackAuthorized, payarcConnectConfig, payarcConnectAccessToken, payarcConnectOutcome,
  payarcReplyForRecord, readPayarcConnectReply, sendPayarcConnectSale, type PayarcConnectAttempt,
} from "@/lib/payments/payarc-connect";

vi.mock("server-only", () => ({}));

const locationId = randomUUID();
const env = {
  PAYARC_ENVIRONMENT: "sandbox",
  PAYARC_CONNECT_LOCATION_ID: locationId,
  PAYARC_CONNECT_TERMINAL_SERIAL: "0123456789",
  PAYARC_CONNECT_MID: "012345678912",
  PAYARC_CONNECT_EMAIL: "merchant@example.invalid",
  PAYARC_CONNECT_CLIENT_SECRET: "test-client-secret",
  PAYARC_API_TOKEN: "test-merchant-token",
  PAYARC_CONNECT_CALLBACK_ORIGIN: "https://pos.example.invalid",
};
const traceId = randomUUID();
const attempt: PayarcConnectAttempt = {
  id: randomUUID(), terminal_checkout_id: null, status: "pending", amount_cents: 2700,
  metadata: {
    payarc_connect_ref: "12345678abcdef90", payarc_connect_tip_cents: 500, payarc_connect_tax_cents: 200,
    payarc_connect_serial: env.PAYARC_CONNECT_TERMINAL_SERIAL, environment: "sandbox",
  },
};
const approval = {
  traceId, transactionId: attempt.metadata.payarc_connect_ref, transType: "SALE", status: "APPROVED", chargeId: "example-charge",
  amount: { total: 2700, approved: 2700, currency: "USD", tip: 500, tax: 200 },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Payarc Connect V3", () => {
  it("uses a dedicated V3 bearer credential without exchanging the merchant gateway token", async () => {
    const fetchApi = vi.fn();
    vi.stubGlobal("fetch", fetchApi);
    const config = payarcConnectConfig({ ...env, PAYARC_CONNECT_API_TOKEN: "verified-connect-token" })!;
    expect(await payarcConnectAccessToken(config)).toBe("verified-connect-token");
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it("checks reader connectivity with the same V3 credential used for sales", async () => {
    const fetchApi = vi.fn().mockResolvedValue(Response.json({ serialNumber: env.PAYARC_CONNECT_TERMINAL_SERIAL, online: true }));
    vi.stubGlobal("fetch", fetchApi);
    const config = payarcConnectConfig({ ...env, PAYARC_CONNECT_API_TOKEN: "verified-connect-token" })!;
    expect(await checkPayarcConnectReader(config)).toBe(true);
    expect(fetchApi).toHaveBeenCalledWith(
      `https://testpayarcconnectapi.payarc.net/v3/terminals/${config.serial}/connectivity`,
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer verified-connect-token" }) }),
    );
  });

  it("distinguishes an online PAXSTORE device from a disconnected Connect session", async () => {
    const config = payarcConnectConfig({ ...env, PAYARC_CONNECT_API_TOKEN: "verified-connect-token" })!;
    const mock = vi.fn()
      .mockResolvedValueOnce(Response.json({ serialNumber: config.serial, online: false }))
      .mockResolvedValueOnce(Response.json({ serialNumber: config.serial, online: true, payarcConnectOnline: false }));
    vi.stubGlobal("fetch", mock);
    await expect(readPayarcReaderStatus(config)).resolves.toMatchObject({
      paxstoreOnline: true, connectOnline: false, reportedConnectOnline: false, serialMismatch: false,
    });
    expect(mock.mock.calls[0][0]).toMatch(/\/connectivity$/);
    expect(mock.mock.calls[1][0]).toMatch(/\/status$/);
  });

  it("keeps the merchant profile MID for Login separate from the V3 tenant ID", async () => {
    const config = payarcConnectConfig({ ...env, PAYARC_CONNECT_LOGIN_MID: "0709900000098856" })!;
    const send = vi.fn().mockResolvedValue(Response.json({
      ErrorCode: 0,
      BearerTokenInfo: { AccessToken: "connect-access-token" },
    }));
    vi.stubGlobal("fetch", send);
    expect(await payarcConnectAccessToken(config)).toBe("connect-access-token");
    expect(JSON.parse(send.mock.calls[0]![1].body).MID).toBe("0709900000098856");
    expect(config.mid).toBe(env.PAYARC_CONNECT_MID);
    expect(payarcConnectConfig(env)?.loginMid).toBe(env.PAYARC_CONNECT_MID);
  });

  it("posts the tip-inclusive amount and suppresses the reader tip prompt", async () => {
    const send = vi.fn().mockResolvedValue(Response.json({ traceId, response: { status: "SUCCESS" } }));
    vi.stubGlobal("fetch", send);
    expect(await sendPayarcConnectSale(payarcConnectConfig(env)!, "connect-session-token", attempt)).toEqual({ traceId });
    const [url, request] = send.mock.calls[0]!;
    expect(url).toBe("https://testpayarcconnectapi.payarc.net/v3/transactions/sale");
    expect(request.headers).toMatchObject({ Authorization: "Bearer connect-session-token", "X-Idempotency-Key": attempt.id });
    const { callbackURL, ...sale } = JSON.parse(request.body);
    const callback = new URL(callbackURL);
    const key = callback.searchParams.get("key");
    expect(callback.origin + callback.pathname).toBe(`https://pos.example.invalid/api/payments/payarc-connect/${attempt.id}`);
    expect(payarcConnectCallbackAuthorized(payarcConnectConfig(env)!, attempt.id, key)).toBe(true);
    expect(payarcConnectCallbackAuthorized(payarcConnectConfig(env)!, randomUUID(), key)).toBe(false);
    expect(sale).toEqual({
      tenantId: env.PAYARC_CONNECT_MID, terminalId: env.PAYARC_CONNECT_TERMINAL_SERIAL,
      transactionId: attempt.metadata.payarc_connect_ref, tenderType: "CREDIT",
      amount: { total: 2700, subtotal: 2000, currency: "USD", tip: 500, tax: 200 },
      printReceipt: 0, tipRequestFlag: false,
    });
  });

  it("only releases a definitive pre-dispatch rejection", async () => {
    const send = vi.fn()
      .mockResolvedValueOnce(Response.json({ response: { status: "FAILURE", error: { code: "TERMINAL_OFFLINE" } } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({}, { status: 502 }))
      .mockResolvedValueOnce(Response.json({}, { status: 502 }));
    vi.stubGlobal("fetch", send);
    expect(await sendPayarcConnectSale(payarcConnectConfig(env)!, "token", attempt)).toEqual({ rejected: "TERMINAL_OFFLINE" });
    expect(await sendPayarcConnectSale(payarcConnectConfig(env)!, "token", attempt)).toEqual({});
  });

  it("recovers one missing acknowledgement with the original Payarc request", async () => {
    const send = vi.fn()
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce(Response.json({ traceId, response: { status: "SUCCESS" } }));
    vi.stubGlobal("fetch", send);
    expect(await sendPayarcConnectSale(payarcConnectConfig(env)!, "token", attempt)).toEqual({ traceId });
    expect(send).toHaveBeenCalledTimes(2);
    const [first, second] = send.mock.calls.map((call) => call[1]);
    expect(first.headers["X-Idempotency-Key"]).toBe(attempt.id);
    expect(second.headers["X-Idempotency-Key"]).toBe(attempt.id);
    expect(second.body).toBe(first.body);
  });

  it("keeps a sale pending if the first acknowledgement was lost before a retry reported offline", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("connection dropped after dispatch"))
      .mockResolvedValueOnce(Response.json({ response: { error: { code: "TERMINAL_OFFLINE" } } }, { status: 409 }));
    vi.stubGlobal("fetch", send);
    expect(await sendPayarcConnectSale(payarcConnectConfig(env)!, "token", attempt)).toEqual({});
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("retries a temporary connectivity check failure with the same payment identity", async () => {
    const send = vi.fn()
      .mockResolvedValueOnce(Response.json({ response: { error: { code: "TERMINAL_STATUS_UNAVAILABLE" } } }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ traceId, response: { status: "SUCCESS" } }));
    vi.stubGlobal("fetch", send);
    expect(await sendPayarcConnectSale(payarcConnectConfig(env)!, "token", attempt)).toEqual({ traceId });
    expect(send.mock.calls[1]?.[1]).toMatchObject({ body: send.mock.calls[0]?.[1].body, headers: { "X-Idempotency-Key": attempt.id } });
  });

  it("closes a zero-value timeout only when Payarc confirms the transaction failed", () => {
    const timedOut = {
      ...approval, status: "100001 TIMEOUT", error: { code: "TRANSACTION_FAILED" },
      amount: { total: 0, approved: 0, currency: "USD", tip: 0, tax: 0 },
    };
    expect(payarcConnectOutcome(timedOut, attempt)).toMatchObject({ status: "failed", providerStatus: "100001 TIMEOUT" });
    expect(payarcConnectOutcome({ ...timedOut, error: null }, attempt)).toBeNull();
    expect(payarcConnectOutcome({ ...timedOut, amount: { ...timedOut.amount, approved: 100 } }, attempt)).toBeNull();
  });

  it("releases a matched Payarc 100003 decline with no approval", () => {
    const declined = {
      ...approval, status: "100003 DECLINE / 48-General Error", error: { code: "TRANSACTION_FAILED" },
      amount: { total: 0, approved: 0, currency: "USD" },
    };
    expect(payarcConnectOutcome(declined, { ...attempt, terminal_checkout_id: traceId }))
      .toMatchObject({ status: "failed", traceId, providerStatus: "100003 DECLINE / 48-GENERAL ERROR" });
    expect(payarcConnectOutcome({ ...declined, amount: { ...declined.amount, approved: 1 } }, attempt)).toBeNull();
    // A decline is a decline: no amount or no error code no longer leaves the reader locked.
    expect(payarcConnectOutcome({ ...declined, amount: undefined }, attempt)).toMatchObject({ status: "failed" });
    expect(payarcConnectOutcome({ ...declined, error: null }, attempt)).toMatchObject({ status: "failed" });
    expect(payarcConnectOutcome({ ...declined, transactionId: "other" }, attempt)).toBeNull();
    expect(payarcConnectOutcome(declined, { ...attempt, terminal_checkout_id: randomUUID() })).toBeNull();
  });

  it("accepts a matching approval before a trace has been written and rejects mismatched or ambiguous results", () => {
    expect(payarcConnectOutcome(approval, attempt)).toMatchObject({ status: "captured", traceId, chargeId: "example-charge" });
    for (const change of [
      { transactionId: "other" }, { transType: "REFUND" }, { status: "TIMEOUT" }, { status: "DUP TRANSACTION" },
      { amount: { ...approval.amount, approved: 2600 } }, { amount: { ...approval.amount, currency: "CAD" } },
    ]) expect(payarcConnectOutcome({ ...approval, ...change }, attempt)).toBeNull();
    // The full amount was approved: a different tip/tax split or a missing charge id is noted, and the order is paid.
    expect(payarcConnectOutcome({ ...approval, amount: { ...approval.amount, tip: 400 } }, attempt)).toMatchObject({ status: "captured", flag: "SPLIT_DIFFERS" });
    expect(payarcConnectOutcome({ ...approval, chargeId: undefined }, attempt)).toMatchObject({ status: "captured", chargeId: `trace:${traceId}`, flag: "NO_CHARGE_ID" });
    expect(payarcConnectOutcome(approval, { ...attempt, terminal_checkout_id: randomUUID() })).toBeNull();
    const unapproved = { ...approval, amount: { ...approval.amount, total: 0, approved: 0, tip: 0, tax: 0 } };
    expect(payarcConnectOutcome({ ...unapproved, status: "DECLINE" }, attempt)).toMatchObject({ status: "failed" });
    expect(payarcConnectOutcome({ ...unapproved, status: "CANCELLED" }, attempt)).toMatchObject({ status: "voided" });
  });

  it("closes a Payarc 100002 ABORTED result only when the verified sale approved zero", () => {
    const aborted = {
      ...approval,
      status: "100002 ABORTED",
      amount: { total: 0, approved: 0, currency: "USD", tip: 0, tax: 0 },
      error: { code: "TRANSACTION_FAILED" },
    };
    expect(payarcConnectOutcome(aborted, attempt)).toEqual({ status: "voided", traceId, providerStatus: "100002 ABORTED" });
    expect(payarcConnectOutcome({ ...aborted, amount: { ...aborted.amount, approved: 100 } }, attempt)).toBeNull();
    expect(payarcConnectOutcome({ ...aborted, amount: undefined }, attempt)).toBeNull();
    expect(payarcConnectOutcome({ ...aborted, transactionId: "other" }, attempt)).toBeNull();
  });

  it("settles only the authenticated Payarc lookup, even when the callback claims approval", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: "captured", error: null });
    const service = { rpc } as unknown as Parameters<typeof reconcilePayarcConnectNotice>[0];
    const login = () => Response.json({ ErrorCode: 0, BearerTokenInfo: { AccessToken: "connect-access" } });
    const request = vi.fn()
      .mockResolvedValueOnce(login())
      .mockResolvedValueOnce(Response.json({ ...approval, transactionId: "other" }))
      .mockResolvedValueOnce(login())
      .mockResolvedValueOnce(Response.json(approval));
    vi.stubGlobal("fetch", request);
    const config = payarcConnectConfig(env)!;
    expect(await reconcilePayarcConnectNotice(service, config, attempt, approval)).toBe(false);
    expect(rpc).not.toHaveBeenCalledWith("wayne_settle_payarc_connect_payment", expect.anything());
    expect(await reconcilePayarcConnectNotice(service, config, attempt, { ...approval, chargeId: "wrong-charge" })).toBe(true);
    expect(rpc).toHaveBeenCalledWith("wayne_settle_payarc_connect_payment", expect.objectContaining({
      target_payment_id: attempt.id, payload: expect.objectContaining({ charge_id: approval.chargeId }),
    }));
  });

  it("refuses an environment or host mismatch", () => {
    expect(payarcConnectConfig({ ...env, PAYARC_ENVIRONMENT: "production" })).toBeNull();
    expect(payarcConnectConfig({ ...env, PAYARC_CONNECT_API_ORIGIN: "https://testpayarcconnectapi.payarc.net.example.invalid" })).toBeNull();
    expect(payarcConnectConfig({ ...env, PAYARC_CONNECT_CALLBACK_ORIGIN: "http://pos.example.invalid" })).toBeNull();
  });
});

describe("reopening a reader payment after a lost response", () => {
  it("replays a recent unknown sale with the identical idempotency key and never sends a fresh sale", async () => {
    const { recoverReaderForCheckout } = await import("@/lib/payments/payarc-connect-operation");
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ ErrorCode: 0, BearerTokenInfo: { AccessToken: "access" } }))
      .mockResolvedValueOnce(Response.json({ traceId, response: { status: "SUCCESS" } }))
      .mockResolvedValueOnce(Response.json({ ...approval, status: "TIMEOUT" }));
    vi.stubGlobal("fetch", fetcher);
    const rpc = vi.fn(async (name: string) => ({ data: name === "wayne_claim_pos_reader_replay" ? true : name.includes("settle") ? "pending" : false, error: null }));
    expect(await recoverReaderForCheckout({ rpc } as never, payarcConnectConfig(env)!, attempt, false, true)).toBe("pending");
    const sales = fetcher.mock.calls.filter(([url]) => url.endsWith("/sale"));
    expect(sales).toHaveLength(1);
    expect(sales[0]?.[1].headers["X-Idempotency-Key"]).toBe(attempt.id);
    expect(JSON.parse(sales[0]?.[1].body).transactionId).toBe(attempt.metadata.payarc_connect_ref);
  });

  it("checks and cancels a stale reader command without requiring the original response", async () => {
    const { recoverReaderForCheckout } = await import("@/lib/payments/payarc-connect-operation");
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ ErrorCode: 0, BearerTokenInfo: { AccessToken: "access" } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ traceId, response: { status: "SUCCESS" } }));
    vi.stubGlobal("fetch", fetcher);
    const rpc = vi.fn(async (name: string) => ({ data: name.includes("settle") ? "voided" : true, error: null }));
    expect(await recoverReaderForCheckout({ rpc } as never, payarcConnectConfig(env)!, { ...attempt, terminal_checkout_id: traceId }, true, false)).toBe("voided");
    expect(fetcher.mock.calls[2]?.[0]).toContain(`/${traceId}/cancel`);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls.some(([url]) => url.endsWith("/sale"))).toBe(false);
  });

  it("stops waiting when Payarc never answers and does not mark the attempt failed", async () => {
    const { recoverReaderForCheckout } = await import("@/lib/payments/payarc-connect-operation");
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ ErrorCode: 0, BearerTokenInfo: { AccessToken: "access" } }))
      .mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
      }));
    vi.stubGlobal("fetch", fetcher);
    const rpc = vi.fn();
    await expect(recoverReaderForCheckout({ rpc } as never, payarcConnectConfig(env)!,
      { ...attempt, terminal_checkout_id: traceId }, true, false, AbortSignal.timeout(50))).resolves.toBe("pending");
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("same-order recovery with multiple pending attempts", () => {
  it("checks all attempts in parallel and retries when all are confirmed unsuccessful", async () => {
    const { recoverOrderReaderAttempts } = await import("@/lib/payments/payarc-connect-operation");
    const previous = { ...attempt, id: randomUUID(), terminal_checkout_id: randomUUID() };
    const owner = { ...attempt, id: randomUUID(), terminal_checkout_id: randomUUID() };
    const recover = vi.fn(async (item: PayarcConnectAttempt) => item.id === owner.id ? "voided" as const : "failed" as const);
    const lease = { payment_id: owner.id, expires_at: new Date(Date.now() + 30_000).toISOString() };
    const answer = await recoverOrderReaderAttempts([owner, previous], lease, recover);
    expect(answer.resolved).toEqual([owner.id, previous.id]);
    expect(answer.result).toMatchObject({ state: "voided", attempt: owner });
    expect(recover.mock.calls).toHaveLength(2);
    expect(recover).toHaveBeenCalledWith(owner, true, true, expect.any(AbortSignal), expect.any(Function));
    expect(recover).toHaveBeenCalledWith(previous, false, false, expect.any(AbortSignal), expect.any(Function));
  });

  it("honors an older approval and preserves an unverified prior charge", async () => {
    const { recoverOrderReaderAttempts } = await import("@/lib/payments/payarc-connect-operation");
    const earlier = { ...attempt, id: randomUUID(), terminal_checkout_id: randomUUID() };
    const owner = { ...attempt, id: randomUUID(), terminal_checkout_id: randomUUID() };
    for (const state of ["captured", "pending"] as const) {
      const answer = await recoverOrderReaderAttempts([owner, earlier], null,
        async (item) => item.id === owner.id ? "failed" : state);
      expect(answer.result.state).toBe(state);
      expect(answer.resolved.includes(earlier.id)).toBe(state === "captured");
    }
  });
});

describe("reading every Payarc answer (slip 18, 2026-12-11)", () => {
  const sent = { ...attempt, terminal_checkout_id: traceId };
  const base = { traceId, transactionId: attempt.metadata.payarc_connect_ref, transType: "SALE" };

  it("knows when the PAX is still waiting for the card", () => {
    for (const status of ["PROCESSING", "Pending", "AWAITING CUSTOMER", "awaiting_card", "PIN ENTRY", "IN PROGRESS", "SENT TO TERMINAL"]) {
      expect(readPayarcConnectReply({ ...base, status }, sent)).toMatchObject({ kind: "working" });
    }
  });

  it("matches the sale whatever letter case or nesting Payarc uses", () => {
    const nested = { traceId: traceId.toUpperCase(), transactionId: attempt.metadata.payarc_connect_ref.toUpperCase(),
      response: { ...approval, traceId: undefined, transactionId: undefined } };
    expect(readPayarcConnectReply(nested, sent)).toMatchObject({ kind: "final", status: "captured", traceId });
  });

  it("closes a timed-out sale that approved nothing, whatever total Payarc lists", () => {
    const timedOut = { ...base, status: "100001 TIMEOUT", error: { code: "TRANSACTION_FAILED" }, amount: { total: 2700, approved: 0, currency: "USD" } };
    expect(readPayarcConnectReply(timedOut, sent)).toMatchObject({ kind: "final", status: "failed", failureReason: "The reader timed out before a card was used." });
  });

  it("never treats money that was approved as not charged", () => {
    expect(readPayarcConnectReply({ ...approval, status: "TIMEOUT" }, sent)).toMatchObject({ kind: "unclear", check: "CHECK_PARTIAL_APPROVAL" });
    expect(readPayarcConnectReply({ ...approval, amount: { ...approval.amount, approved: 2600 } }, sent)).toMatchObject({ kind: "unclear", check: "CHECK_APPROVED_AMOUNT_DIFFERS" });
    expect(readPayarcConnectReply({ ...base, status: "DUP TRANSACTION" }, sent)).toMatchObject({ kind: "unclear", check: "CHECK_DUPLICATE" });
    expect(readPayarcConnectReply({ ...base, status: "SOMETHING NEW" }, sent)).toMatchObject({ kind: "unclear" });
  });

  it("keeps a safe copy of the reply for the order history", () => {
    expect(payarcReplyForRecord({ status: "X", card: { cardNumber: "4111111111111111", last4: "1111" }, token: "secret", long: "a".repeat(500) }))
      .toEqual({ status: "X", card: { last4: "1111" }, long: "a".repeat(200) });
  });
});

describe("freeing the reader when there is no final answer", () => {
  const sent = { ...attempt, terminal_checkout_id: traceId };
  const login = () => Response.json({ ErrorCode: 0, BearerTokenInfo: { AccessToken: "access" } });
  const rpcMock = () => vi.fn(async (name: string) => ({ data: name === "wayne_release_pos_reader_attempt" ? "voided" : name.includes("settle") ? "voided" : true, error: null }));

  it("cancels on Payarc first and is done when Payarc confirms", async () => {
    const { releaseReaderAttempt } = await import("@/lib/payments/payarc-connect-operation");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(login()).mockResolvedValueOnce(Response.json({ traceId, response: { status: "SUCCESS" } })));
    const rpc = rpcMock();
    expect(await releaseReaderAttempt({ rpc } as never, payarcConnectConfig(env)!, sent, "RELEASED_BY_CASHIER", { cancel: true })).toEqual({ state: "voided" });
    expect(rpc).not.toHaveBeenCalledWith("wayne_release_pos_reader_attempt", expect.anything());
  });

  it("frees the reader and keeps Payarc's reply when the answer is unclear", async () => {
    const { releaseReaderAttempt, READER_FREED } = await import("@/lib/payments/payarc-connect-operation");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(login())
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...base(), status: "DUP TRANSACTION" })));
    const rpc = rpcMock();
    expect(await releaseReaderAttempt({ rpc } as never, payarcConnectConfig(env)!, sent, "RELEASED_BY_CASHIER", { cancel: true }))
      .toEqual({ state: "voided", reason: READER_FREED });
    expect(rpc).toHaveBeenCalledWith("wayne_record_payarc_reply", expect.objectContaining({ reply_status: "DUP TRANSACTION" }));
    expect(rpc).toHaveBeenCalledWith("wayne_release_pos_reader_attempt", expect.objectContaining({
      target_payment_id: attempt.id, reason_code: "CHECK_DUPLICATE", payarc_said: expect.objectContaining({ status: "DUP TRANSACTION" }),
    }));
  });

  it("frees the reader even when Payarc does not answer at all", async () => {
    const { releaseReaderAttempt } = await import("@/lib/payments/payarc-connect-operation");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const rpc = rpcMock();
    expect((await releaseReaderAttempt({ rpc } as never, payarcConnectConfig(env)!, sent, "RELEASED_AFTER_WAIT", { cancel: true })).state).toBe("voided");
    expect(rpc).toHaveBeenCalledWith("wayne_release_pos_reader_attempt", expect.objectContaining({ reason_code: "RELEASED_AFTER_WAIT", payarc_said: null }));
  });

  it("records an approval it finds instead of freeing", async () => {
    const { releaseReaderAttempt } = await import("@/lib/payments/payarc-connect-operation");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(login()).mockResolvedValueOnce(Response.json(approval)));
    const rpc = vi.fn(async (name: string) => ({ data: name.includes("settle") ? "captured" : true, error: null }));
    expect(await releaseReaderAttempt({ rpc } as never, payarcConnectConfig(env)!, sent, "RELEASED_AFTER_WAIT")).toEqual({ state: "captured" });
    expect(rpc).not.toHaveBeenCalledWith("wayne_release_pos_reader_attempt", expect.anything());
  });

  function base() { return { traceId, transactionId: attempt.metadata.payarc_connect_ref, transType: "SALE" }; }
});
