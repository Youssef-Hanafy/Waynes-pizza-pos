import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { CurrentAccess } from "@/lib/auth/permissions";
import { paymentConnectionSchema } from "@/lib/payments/capabilities";
import { handlePayarcConnectPayment, readerReleaseAfterMs } from "@/lib/payments/payarc-connect-operation";
import { payarcConnectConfig, type PayarcConnectAttempt } from "@/lib/payments/payarc-connect";
import * as supabaseServer from "@/lib/supabase/server";

vi.mock("server-only", () => ({}));

const locationId = randomUUID();
const workspaceId = randomUUID();
const config = payarcConnectConfig({
  PAYARC_ENVIRONMENT: "sandbox", PAYARC_CONNECT_LOCATION_ID: locationId, PAYARC_CONNECT_TERMINAL_SERIAL: "0123456789",
  PAYARC_CONNECT_MID: "012345678912", PAYARC_CONNECT_EMAIL: "merchant@example.invalid", PAYARC_CONNECT_CLIENT_SECRET: "secret",
  PAYARC_API_TOKEN: "merchant-token", PAYARC_CONNECT_API_TOKEN: "connect-token", PAYARC_CONNECT_CALLBACK_ORIGIN: "https://pos.example.invalid",
})!;
const reader = { id: randomUUID(), label: "PAX A35", payarc_connect: true as const };
const connection = paymentConnectionSchema.parse({
  id: randomUUID(), workspace_id: workspaceId, location_id: locationId, provider: "payarc", connection_mode: "api",
  status: "connected", environment: "sandbox", merchant_reference: null, capabilities: {}, public_configuration: {},
  secret_reference: null, purpose: "counter_and_online",
});
const access = { workspace_id: workspaceId, profile_id: randomUUID(), display_name: "Ehab" } as CurrentAccess;
const stuckOrderId = randomUUID();
const traceId = randomUUID();

function stuckAttempt(ageMs: number, extra: Partial<PayarcConnectAttempt["metadata"]> = {}) {
  const at = new Date(Date.now() - ageMs).toISOString();
  return {
    id: randomUUID(), terminal_checkout_id: traceId, status: "pending" as const, amount_cents: 5404, created_at: at,
    failure_reason: null, provider_status: null, order_id: stuckOrderId,
    metadata: {
      payarc_connect_ref: "b9af6101fc99471c", payarc_connect_tip_cents: 300, payarc_connect_tax_cents: 334,
      payarc_connect_serial: config.serial, environment: "sandbox" as const, payarc_connect_dispatched_at: at,
      payarc_connect_manual_cancel_at: at, ...extra,
    },
  };
}

/** A tiny chainable stand-in for the Supabase query builder. */
function chain(result: () => unknown) {
  const query: Record<string, unknown> = {};
  for (const name of ["select", "eq", "in", "order", "limit", "insert"]) query[name] = vi.fn(() => query);
  query.maybeSingle = vi.fn(async () => result());
  query.then = (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(result()).then(resolve, reject);
  return query;
}

function mockService(options: { holds: () => unknown[]; rpc: ReturnType<typeof vi.fn> }) {
  const inserts: unknown[] = [];
  const from = vi.fn((table: string) => {
    if (table === "orders") return chain(() => ({ data: [{ id: stuckOrderId, daily_number: 14 }], error: null }));
    if (table === "order_events") {
      const query = chain(() => ({ data: null, error: null }));
      query.insert = vi.fn((row: unknown) => { inserts.push(row); return query; });
      return query;
    }
    return chain(() => {
      const holds = options.holds();
      return { data: holds.length ? holds : [], error: null, single: holds[0] };
    });
  });
  // maybeSingle on payments returns the first hold.
  const wrapped = vi.fn((table: string) => {
    const query = from(table) as Record<string, unknown>;
    if (table === "payments") query.maybeSingle = vi.fn(async () => ({ data: options.holds()[0] ?? null, error: null }));
    return query;
  });
  vi.spyOn(supabaseServer, "createServiceSupabaseClient").mockReturnValue({ from: wrapped, rpc: options.rpc } as unknown as ReturnType<typeof supabaseServer.createServiceSupabaseClient>);
  return { inserts };
}

const busy = { data: null, error: { code: "22023", message: "A payment is already in progress on this order or reader" } };

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("PAX reader left holding an unsettled payment", () => {
  it("asks Payarc about the earlier attempt and sends the new sale once Payarc closes it", async () => {
    let holds = [stuckAttempt(5 * 60_000)];
    const newAttempt = { ...stuckAttempt(0), id: randomUUID(), terminal_checkout_id: null, amount_cents: 2033,
      metadata: { payarc_connect_ref: "953bb77caa2adfba", payarc_connect_tip_cents: 0, payarc_connect_tax_cents: 133, payarc_connect_serial: config.serial, environment: "sandbox" } };
    const rpc = vi.fn(async (name: string, args?: { payload?: { status?: string } }) => {
      if (name === "wayne_begin_payarc_connect_payment") return holds.length ? busy : { data: newAttempt, error: null };
      if (name === "wayne_settle_payarc_connect_payment" && args?.payload?.status === "voided") { holds = []; return { data: "voided", error: null }; }
      return { data: "pending", error: null };
    });
    mockService({ holds: () => holds, rpc });
    const fetchApi = vi.fn(async (url: string) => url.endsWith(`/transactions/${traceId}`)
      ? Response.json({ traceId, transactionId: "b9af6101fc99471c", status: "CANCELLED", amount: { total: 0, approved: 0, currency: "USD" } })
      : Response.json({ traceId: randomUUID(), response: { status: "SUCCESS" } }));
    vi.stubGlobal("fetch", fetchApi);

    const response = await handlePayarcConnectPayment(access, {
      action: "start", terminal_id: reader.id, order_id: randomUUID(), idempotency_key: randomUUID(), expected_amount_cents: 2033,
    }, { ready: true, config, reader, connection }, performance.now(), vi.fn());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ state: "pending", payment_id: newAttempt.id });
    expect(rpc).toHaveBeenCalledWith("wayne_settle_payarc_connect_payment", expect.objectContaining({ payload: expect.objectContaining({ status: "voided" }) }));
    expect(fetchApi).toHaveBeenCalledWith(`${config.apiOrigin}/v3/transactions/sale`, expect.anything());
  });

  it("names the order holding the reader when Payarc still has no final answer", async () => {
    const holds = [stuckAttempt(5 * 60_000)];
    const rpc = vi.fn(async (name: string) => name === "wayne_begin_payarc_connect_payment" ? busy : { data: false, error: null });
    mockService({ holds: () => holds, rpc });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ traceId, transactionId: "b9af6101fc99471c", status: "SOMETHING NEW" })));

    const response = await handlePayarcConnectPayment(access, {
      action: "start", terminal_id: reader.id, order_id: randomUUID(), idempotency_key: randomUUID(), expected_amount_cents: 2033,
    }, { ready: true, config, reader, connection }, performance.now(), vi.fn());

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toContain("order #14");
    expect(body.reader_hold).toMatchObject({ payment_id: holds[0]!.id, daily_number: 14, amount_cents: 5404, can_release: true });
    expect(rpc).not.toHaveBeenCalledWith("wayne_settle_payarc_connect_payment", expect.anything());
  });

  it("does not offer a release for an attempt that was only just sent", async () => {
    const holds = [stuckAttempt(10_000)];
    mockService({ holds: () => holds, rpc: vi.fn(async () => busy) });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ traceId, transactionId: "b9af6101fc99471c", status: "PENDING" })));
    const response = await handlePayarcConnectPayment(access, {
      action: "start", terminal_id: reader.id, order_id: randomUUID(), idempotency_key: randomUUID(), expected_amount_cents: 2033,
    }, { ready: true, config, reader, connection }, performance.now(), vi.fn());
    expect((await response.json()).reader_hold.can_release).toBe(false);
  });

  it("frees the reader only after Payarc shows no approval, cancelling on the reader first", async () => {
    const holds = [stuckAttempt(readerReleaseAfterMs + 1000)];
    const rpc = vi.fn(async () => ({ data: "voided", error: null }));
    const { inserts } = mockService({ holds: () => holds, rpc });
    const fetchApi = vi.fn(async () => Response.json({ traceId, transactionId: "b9af6101fc99471c", status: "SOMETHING NEW" }));
    vi.stubGlobal("fetch", fetchApi);

    const response = await handlePayarcConnectPayment(access, {
      action: "release", terminal_id: reader.id, order_id: randomUUID(), idempotency_key: randomUUID(), payment_id: holds[0]!.id,
    }, { ready: true, config, reader, connection });

    await expect(response.json()).resolves.toMatchObject({ state: "voided" });
    expect(fetchApi).toHaveBeenCalledWith(`${config.apiOrigin}/v3/transactions/${traceId}/cancel`, expect.anything());
    expect(rpc).toHaveBeenCalledWith("wayne_settle_payarc_connect_payment", expect.objectContaining({
      payload: expect.objectContaining({ status: "voided", provider_status: "RELEASED_BY_STAFF" }),
    }));
    expect(inserts).toEqual([expect.objectContaining({ event_type: "payment.reader_released", order_id: stuckOrderId })]);
  });

  it("refuses to free the reader when Payarc reports an approval", async () => {
    const holds = [stuckAttempt(readerReleaseAfterMs + 1000)];
    const rpc = vi.fn(async () => ({ data: "voided", error: null }));
    mockService({ holds: () => holds, rpc });
    // An approval whose amount doesn't match cannot be recorded automatically — it must not be released either.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ traceId, transactionId: "b9af6101fc99471c", status: "APPROVED", chargeId: "x",
      amount: { total: 9999, approved: 9999, currency: "USD" } })));
    const response = await handlePayarcConnectPayment(access, {
      action: "release", terminal_id: reader.id, order_id: randomUUID(), idempotency_key: randomUUID(), payment_id: holds[0]!.id,
    }, { ready: true, config, reader, connection });
    expect(response.status).toBe(409);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses to free a reader payment that was only just sent", async () => {
    const holds = [stuckAttempt(5_000)];
    const rpc = vi.fn();
    mockService({ holds: () => holds, rpc });
    vi.stubGlobal("fetch", vi.fn());
    const response = await handlePayarcConnectPayment(access, {
      action: "release", terminal_id: reader.id, order_id: randomUUID(), idempotency_key: randomUUID(), payment_id: holds[0]!.id,
    }, { ready: true, config, reader, connection });
    expect(response.status).toBe(409);
    expect(rpc).not.toHaveBeenCalled();
  });
});
