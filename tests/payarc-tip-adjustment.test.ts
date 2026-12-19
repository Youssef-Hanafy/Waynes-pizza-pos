import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startTipPostgres, ownerId, workspaceId } from "./helpers/tip-postgres";
import { runPayarcTipOperation } from "@/lib/payments/payarc-tip-operation";
import { createPayarcProvider } from "@/lib/payments/payarc";
import { cashoutSummary, type PosDeliveryOrder } from "@/lib/delivery/pos-board";
import { PaymentProviderError, type PaymentProvider, type ProviderPayment } from "@/lib/payments/provider";
vi.mock("server-only", () => ({}));

describe("Payarc tip endpoint", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("updates the existing charge, sends integer cents, and re-reads rather than trusting 200", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ success: true })).mockResolvedValueOnce(Response.json({ data: {
      id: "pc_original", amount: 3800, amount_captured: 3800, tip_amount: 300, captured: 1, status: "submitted_for_settlement",
    } }));
    vi.stubGlobal("fetch", fetcher);
    const result = await createPayarcProvider({ apiToken: "private", environment: "production" }).adjustTip!("pc_original", { tipCents: 300, idempotencyKey: "saved-operation" });
    expect(fetcher.mock.calls[0][0]).toBe("https://api.payarc.net/v1/charges/pc_original/tip_adjustment");
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ tip: 300 });
    expect(fetcher.mock.calls[0][1].headers["Idempotency-Key"]).toBe("saved-operation");
    expect(fetcher.mock.calls[1][0]).toBe("https://api.payarc.net/v1/charges/pc_original");
    expect(result).toMatchObject({ providerPaymentId: "pc_original", amountCents: 3800, tipAmountCents: 300 });
  });
  it("keeps the processor rejection details while omitting sensitive card objects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ code: "TIP_LIMIT", message: "Tip limit exceeded", card: { number: "4111111111111111" } }, { status: 422, headers: { "x-request-id": "processor-123" } })));
    const onResponse = vi.fn(async () => {});
    await expect(createPayarcProvider({ apiToken: "private", environment: "production" }).adjustTip!("pc_original", { tipCents: 500, idempotencyKey: "saved-operation", onResponse })).rejects.toMatchObject({ httpStatus: 422 });
    expect(onResponse).toHaveBeenCalledWith({ http_status: 422, request_id: "processor-123", response: { code: "TIP_LIMIT", message: "Tip limit exceeded" }, reason: "The card is over its limit" });
  });

});

describe("Payarc adjustment and driver payout (real isolated PostgreSQL)", () => {
  let db: Awaited<ReturnType<typeof startTipPostgres>>;
  let connectionId: string;
  const driverId = randomUUID();
  beforeAll(async () => {
    db = await startTipPostgres();
    await db.admin.query("update public.location_payment_configurations set provider='payarc',environment='sandbox',online_card_enabled=true,terminal_card_enabled=false where workspace_id=$1", [workspaceId]);
    connectionId = (await db.admin.query("select id from public.payment_connections where provider='payarc' and status<>'disabled' and workspace_id=$1", [workspaceId])).rows[0].id;
    await db.admin.query("update public.payment_connections set status='connected',verified_at=now() where id=$1", [connectionId]);
    await db.admin.query("insert into auth.users(id,email) values($1,'payarc-driver@example.invalid')", [driverId]);
    await db.admin.query("update public.profiles set active=true,display_name='Payarc driver' where id=$1", [driverId]);
  }, 120_000);
  afterAll(async () => { await db?.stop(); });
  afterEach(async () => { await db?.closeTestClients(); });

  async function owner(sql: string, args: unknown[]) {
    await db.admin.query("begin;set local role authenticated");
    await db.admin.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerId]);
    try { const result = await db.admin.query(sql, args); await db.admin.query("commit"); return result.rows[0]?.value; }
    catch (error) { await db.admin.query("rollback"); throw error; }
  }
  async function fixture(extraCents = 300) {
    const f = await db.fixture();
    await db.admin.query("delete from public.payments where id=$1", [f.paymentId]);
    await db.admin.query("update public.orders set is_test=false,source='phone',fulfillment_type='delivery',status='out_for_delivery',payment_status='paid',tip_cents=500,total_cents=3500 where id=$1", [f.orderId]);
    const chargeId = `pc_${randomUUID()}`;
    await db.admin.query("insert into public.payments(id,order_id,provider,provider_payment_id,method,amount_cents,status,captured_at,metadata) values($1,$2,'payarc',$3,'card',3500,'captured',now(),$4)", [f.paymentId, f.orderId, chargeId, { payarc_connection_id: connectionId, payarc_reference: `WAYNES ${f.paymentId.replaceAll("-", "").slice(0, 18)}` }]);
    let current: ProviderPayment = { providerPaymentId: chargeId, status: "captured", providerStatus: "submitted_for_settlement", amountCents: 3500, tipAmountCents: 0, cardBrand: "V", cardLast4: "5439", receiptUrl: null, failureReason: null };
    const adjust = vi.fn(async (_id: string, input: { tipCents: number }) => {
      current = { ...current, amountCents: current.amountCents! + input.tipCents - current.tipAmountCents!, tipAmountCents: input.tipCents };
      return { ...current };
    });
    const provider = { code: "payarc", adjustTip: adjust, getPaymentStatus: vi.fn(async () => ({ ...current })) } as unknown as PaymentProvider;
    const { api, failNextRpc, loseNextRpcResponse } = await db.service();
    const run = (extra = extraCents) => runPayarcTipOperation({ service: api, workspaceId, paymentId: f.paymentId, providerPaymentId: chargeId, extraCents: extra, provider });
    const row = async () => (await db.admin.query("select o.total_cents,o.tip_cents,p.amount_cents,p.metadata from public.orders o join public.payments p on p.order_id=o.id where p.id=$1", [f.paymentId])).rows[0];
    return { ...f, chargeId, api, run, row, adjust, provider, setCurrent: (patch: Partial<ProviderPayment>) => { current = { ...current, ...patch }; }, failNextRpc, loseNextRpcResponse };
  }
  it("adds only the $3 slip extra to a $35 payment already including a $5 phone tip, once", async () => {
    const f = await fixture();
    expect(await f.run()).toMatchObject({ captured_cents: 3800, tip_cents: 300 });
    expect(await f.row()).toMatchObject({ total_cents: 3800, tip_cents: 800, amount_cents: 3800 });
    await f.run();
    expect(f.adjust).toHaveBeenCalledTimes(1);
    expect(await f.row()).toMatchObject({ total_cents: 3800, tip_cents: 800 });
    expect((await db.admin.query("select count(*)::int n from public.payments where order_id=$1", [f.orderId])).rows[0].n).toBe(1);
  });
  it("finalizes no extra tip without calling the adjustment API, even if already settled", async () => {
    const f = await fixture(0); f.setCurrent({ providerStatus: "settled" });
    await f.run();
    expect(f.adjust).not.toHaveBeenCalled();
    expect(await f.row()).toMatchObject({ total_cents: 3500, tip_cents: 500 });
  });
  it("does not submit an adjustment after the batch has settled", async () => {
    const f = await fixture(); f.setCurrent({ providerStatus: "settled" });
    await expect(f.run()).rejects.toThrow("no longer eligible");
    expect(f.adjust).not.toHaveBeenCalled();
  });
  it("recovers a lost database receipt without another adjustment", async () => {
    const f = await fixture(); f.failNextRpc("wayne_complete_payarc_tip");
    await expect(f.run()).rejects.toThrow("receipt needs recovery");
    expect(await f.row()).toMatchObject({ total_cents: 3500, tip_cents: 500 });
    await f.run();
    expect(f.adjust).toHaveBeenCalledTimes(1);
    expect(await f.row()).toMatchObject({ total_cents: 3800, tip_cents: 800 });
  });
  it("never repeats a submitted but unconfirmed adjustment, and freezes its extra amount", async () => {
    const f = await fixture(); f.adjust.mockImplementation(async () => { throw new Error("lost response"); });
    await expect(f.run()).rejects.toThrow("has not confirmed");
    await expect(f.run()).rejects.toThrow("has not confirmed");
    expect(f.adjust).toHaveBeenCalledTimes(1);
    await expect(f.run(400)).rejects.toThrow("saved tip request");
    expect(await f.row()).toMatchObject({ total_cents: 3500, tip_cents: 500 });
    f.setCurrent({ amountCents: 3800, tipAmountCents: 300 });
    await f.run();
    expect(f.adjust).toHaveBeenCalledTimes(1);
  });
  it("ticket #26: never releases an uncertain $5 after five reads, then allows an explicit skip and records a late payout once", async () => {
    const f = await fixture(500);
    await db.admin.query("update public.orders set total_cents=2554,tip_cents=0 where id=$1", [f.orderId]);
    await db.admin.query("update public.payments set amount_cents=2554 where id=$1", [f.paymentId]);
    f.setCurrent({ amountCents: 2554 });
    await db.admin.query("insert into public.delivery_assignments(order_id,driver_id,status,picked_up_at) values($1,$2,'picked_up',now())", [f.orderId, driverId]);
    f.adjust.mockImplementation(async () => { throw new Error("lost response"); });
    for (let i = 0; i < 5; i++) await expect(f.run()).rejects.toThrow("has not confirmed");
    const op = (await db.admin.query("select * from public.payarc_tip_operations where payment_id=$1", [f.paymentId])).rows[0];
    expect(op).toMatchObject({ state: "needs_review", extra_tip_cents: 500, checks: 5 });
    expect(f.adjust).toHaveBeenCalledTimes(1);
    const refused = await f.api.rpc("wayne_claim_payarc_tip", { target_payment_id: f.paymentId, target_workspace_id: workspaceId, extra_tip: 0, observed: { provider_payment_id: f.chargeId, status: "captured", amount_cents: 2554, tip_amount: 0, provider_status: "submitted_for_settlement" } });
    expect(refused.error?.code).toBe("22023");
    const skipped = await f.api.rpc("wayne_skip_payarc_tip", { target_operation_id: op.id, target_workspace_id: workspaceId, actor_id: ownerId });
    expect(skipped.data).toBe(true);
    const board = (await db.admin.query("select public.wayne_pos_delivery_order_json($1) value", [f.orderId])).rows[0].value;
    expect(board).toMatchObject({ paid_by: "card", payarc_tip_recovery: { id: op.id, amount_cents: 500, skipped: true } });
    const cashout = await owner("select public.wayne_pos_driver_cashout($1,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'') value", [driverId]);
    expect(cashout.card_tips_cents).toBe(0);
    expect(await f.row()).toMatchObject({ total_cents: 2554, tip_cents: 0, amount_cents: 2554 });
    const observed = { provider_payment_id: f.chargeId, status: "captured", provider_status: "submitted_for_settlement", amount_cents: 3054, tip_amount: 500 };
    for (let i = 0; i < 2; i++) expect((await f.api.rpc("wayne_complete_payarc_tip", { target_operation_id: op.id, observed })).error).toBeNull();
    expect(await f.row()).toMatchObject({ total_cents: 3054, tip_cents: 500, amount_cents: 3054 });
    const owed = (await db.admin.query("select * from public.payarc_late_tip_payouts where operation_id=$1", [op.id])).rows;
    expect(owed).toHaveLength(1);
    expect(owed[0]).toMatchObject({ driver_id: driverId, cashout_id: cashout.cashout_id, amount_cents: 500, paid_at: null });
    expect(f.adjust).toHaveBeenCalledTimes(1);
    await db.admin.query("update public.register_shifts set opening_cash_cents=10000 where id=(select shift_id from public.driver_cashouts where id=$1)", [cashout.cashout_id]);
    expect(await owner("select public.wayne_pay_late_payarc_tip($1) value", [op.id])).toBe(true);
    expect(await owner("select public.wayne_pay_late_payarc_tip($1) value", [op.id])).toBe(false);
    const paid = (await db.admin.query("select p.paid_at,m.amount_cents,m.kind from public.payarc_late_tip_payouts p join public.cash_movements m on m.id=p.cash_movement_id where p.operation_id=$1", [op.id])).rows;
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({ amount_cents: 500, kind: "paid_out" });
    expect(paid[0].paid_at).not.toBeNull();
  });
  it("keeps the slip amount when the original charge cannot be read before submission", async () => {
    const f = await fixture(500);
    vi.mocked(f.provider.getPaymentStatus).mockRejectedValueOnce(new PaymentProviderError("Network error", "NETWORK", true));
    await expect(f.run()).rejects.toThrow("could not verify");
    const op = (await db.admin.query("select * from public.payarc_tip_operations where payment_id=$1", [f.paymentId])).rows[0];
    expect(op).toMatchObject({ state: "failed", extra_tip_cents: 500, submitted_at: null, original_tip_cents: null, target_tip_cents: null });
    expect(f.adjust).not.toHaveBeenCalled();
    const observed = { provider_payment_id: f.chargeId, status: "captured", provider_status: "submitted_for_settlement", amount_cents: 3500, tip_amount: 0 };
    expect((await f.api.rpc("wayne_retry_payarc_tip", { target_operation_id: op.id, target_workspace_id: workspaceId, observed })).data).toBe(true);
    expect(await f.run()).toMatchObject({ captured_cents: 4000, tip_cents: 500 });
    expect(f.adjust).toHaveBeenCalledTimes(1);
    await expect(db.admin.query("delete from public.payarc_tip_operations where id=$1", [op.id])).rejects.toThrow("foreign key");
  });
  it("a definite Payarc rejection records failure and allows a single new generation with the same saved tip", async () => {
    const f = await fixture(500);
    f.adjust.mockImplementationOnce(async () => { throw Object.assign(new PaymentProviderError("Rejected", "PAYARC_HTTP_422", true), { httpStatus: 422, declineReason: "Insufficient funds" }); });
    await expect(f.run()).rejects.toThrow("has not confirmed");
    const op = (await db.admin.query("select * from public.payarc_tip_operations where payment_id=$1", [f.paymentId])).rows[0];
    expect(op).toMatchObject({ state: "failed", attempt_number: 1 });
    const observed = { provider_payment_id: f.chargeId, status: "captured", provider_status: "submitted_for_settlement", amount_cents: 3500, tip_amount: 0 };
    const retry = await f.api.rpc("wayne_retry_payarc_tip", { target_operation_id: op.id, target_workspace_id: workspaceId, observed });
    expect(retry.data).toBe(true);
    expect((await f.api.rpc("wayne_submit_payarc_tip_attempt", { target_operation_id: op.id, target_attempt: 1 })).data).toBe(false);
    expect(await f.run()).toMatchObject({ captured_cents: 4000, tip_cents: 500 });
    expect(f.adjust).toHaveBeenCalledTimes(2);
    expect(f.adjust.mock.calls[1][1]).toMatchObject({ idempotencyKey: `payarc-tip-${op.id}-2` });
    expect((await db.admin.query("select state,attempt_number from public.payarc_tip_operations where id=$1", [op.id])).rows[0]).toMatchObject({ state: "succeeded", attempt_number: 2 });
    const events = (await db.admin.query("select event,details from public.payarc_tip_attempt_events where operation_id=$1 order by id", [op.id])).rows;
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ event: "processor_error", details: expect.objectContaining({ http_status: 422 }) }), expect.objectContaining({ event: "retry_requested" })]));
  });
  it("removes application-generated serialization refusals from all installed functions", async () => {
    const result = await db.admin.query("select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and prosrc ~* $$errcode\\s*=\\s*'40001'$$");
    expect(result.rows).toEqual([]);
  });
  it("refuses a mismatched total or identity and never marks a driver tip paid", async () => {
    const f = await fixture();
    f.adjust.mockImplementation(async () => ({ providerPaymentId: f.chargeId, status: "captured", providerStatus: "submitted_for_settlement", amountCents: 3900, tipAmountCents: 300, cardBrand: "V", cardLast4: "5439", receiptUrl: null, failureReason: null }));
    await expect(f.run()).rejects.toThrow("has not confirmed");
    expect(await f.row()).toMatchObject({ total_cents: 3500, tip_cents: 500 });
    await expect(owner("select public.wayne_prepare_payment_void($1,$2) value", [f.paymentId, f.orderId])).rejects.toThrow("pending Payarc tip");
  });
  it("serializes concurrent cash-out/tips submissions into one processor adjustment", async () => {
    const f = await fixture();
    const { api } = await db.service();
    await Promise.allSettled([f.run(), runPayarcTipOperation({ service: api, workspaceId, paymentId: f.paymentId, providerPaymentId: f.chargeId, extraCents: 300, provider: f.provider })]);
    await f.run();
    expect(f.adjust).toHaveBeenCalledTimes(1);
    expect(await f.row()).toMatchObject({ total_cents: 3800, tip_cents: 800 });
  });
  it("an authoritative webhook readback recovers the pending adjustment before checking the new total", async () => {
    const f = await fixture(); f.failNextRpc("wayne_complete_payarc_tip");
    await expect(f.run()).rejects.toThrow("receipt needs recovery");
    const payload = { provider_payment_id: f.chargeId, status: "captured", provider_status: "submitted_for_settlement", amount_cents: 3800, tip_amount: 300 };
    const result = await f.api.rpc("wayne_settle_payarc_payment", { target_connection_id: connectionId, payload });
    expect(result.error).toBeNull();
    expect(await f.row()).toMatchObject({ total_cents: 3800, tip_cents: 800, amount_cents: 3800 });
    await f.api.rpc("wayne_settle_payarc_payment", { target_connection_id: connectionId, payload });
    expect(await f.row()).toMatchObject({ total_cents: 3800, tip_cents: 800 });
  });
  it("browser roles cannot forge tip completion or bypass pending-tip refund fences", async () => {
    const f = await fixture(); f.adjust.mockImplementation(async () => { throw new Error("lost response"); });
    await expect(f.run()).rejects.toThrow("has not confirmed");
    await expect(owner("select public.wayne_complete_payarc_tip($1,$2) value", [randomUUID(), "{}"])).rejects.toThrow("permission denied");
    await expect(owner("select public.wayne_begin_allocated_refund($1) value", [JSON.stringify({ payment_id: f.paymentId, order_id: f.orderId, amount_cents: 100, tip_cents: 0, reason: "Wrong item", idempotency_key: randomUUID() })])).rejects.toThrow("pending Payarc tip");
  });
  it("refuses another workspace and payments split across cards", async () => {
    const f = await fixture();
    const current = await f.provider.getPaymentStatus(f.chargeId);
    const claimed = await f.api.rpc("wayne_claim_payarc_tip", { target_payment_id: f.paymentId, target_workspace_id: randomUUID(), extra_tip: 300, observed: { ...current, provider_payment_id: f.chargeId, amount_cents: 3500, tip_amount: 0 } });
    expect(claimed.error).not.toBeNull();
    await db.admin.query("insert into public.payments(order_id,provider,provider_payment_id,method,amount_cents,status,captured_at) values($1,'cash',gen_random_uuid()::text,'cash',100,'captured',now())", [f.orderId]);
    await expect(f.run()).rejects.toThrow("Split or changed payments");
    expect(f.adjust).not.toHaveBeenCalled();
  });
  it("puts the $9.50 delivery tip on the original keyed charge and pays it out once", async () => {
    const f = await fixture(950);
    const extraId = randomUUID();
    const extraChargeId = `pc_${randomUUID()}`;
    await db.admin.query("update public.payments set metadata=metadata||'{\"entry\":\"pos_keyed_card\"}' where id=$1", [f.paymentId]);
    await db.admin.query("update public.orders set total_cents=5318,tip_cents=0 where id=$1", [f.orderId]);
    await db.admin.query(
      "insert into public.payments(id,order_id,provider,provider_payment_id,method,amount_cents,status,captured_at,metadata,created_at) values($1,$2,'payarc',$3,'card',1818,'captured',now(),$4,now()+interval '1 second')",
      [extraId, f.orderId, extraChargeId, { entry: "pos_keyed_card", payarc_connection_id: connectionId }],
    );
    await db.admin.query("insert into public.delivery_assignments(order_id,driver_id,status,picked_up_at) values($1,$2,'picked_up',now())", [f.orderId, driverId]);

    const delivery = async () => (await db.admin.query("select public.wayne_pos_delivery_order_json($1) value", [f.orderId])).rows[0].value;
    const queue = async () => ((await owner("select public.wayne_pos_tip_queue() value", [])) as { order_id: string; payment_id: string }[])
      .filter((card) => card.order_id === f.orderId).map((card) => card.payment_id);
    const claimExtra = () => f.api.rpc("wayne_claim_payarc_tip", {
      target_payment_id: extraId, target_workspace_id: workspaceId, extra_tip: 950,
      observed: { provider_payment_id: extraChargeId, status: "captured", amount_cents: 1818, tip_amount: 0, provider_status: "submitted_for_settlement" },
    });
    expect(await delivery()).toMatchObject({ paid_by: "card_adjustable", tip_payment_id: f.paymentId });
    expect(await queue()).toEqual([f.paymentId]);
    expect((await claimExtra()).error).not.toBeNull();
    await f.run();
    await f.run();
    expect(f.adjust).toHaveBeenCalledExactlyOnceWith(f.chargeId, expect.objectContaining({ tipCents: 950 }));
    expect(await f.row()).toMatchObject({ total_cents: 6268, tip_cents: 950, amount_cents: 4450 });
    expect((await db.admin.query("select amount_cents from public.payments where id=$1", [extraId])).rows[0].amount_cents).toBe(1818);
    expect(await delivery()).toMatchObject({ paid_by: "card", tip_cents: 950 });
    expect(await queue()).toEqual([]);
    expect((await claimExtra()).error).not.toBeNull();

    const cashout = await owner("select public.wayne_pos_driver_cashout($1,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'') value", [driverId]);
    expect(cashout.card_tips_cents).toBe(950);
  });
  it("driver cash-out cannot bypass the adjustment, then pays the confirmed $8 exactly once", async () => {
    const f = await fixture();
    await db.admin.query("insert into public.delivery_assignments(order_id,driver_id,status,picked_up_at) values($1,$2,'picked_up',now())", [f.orderId, driverId]);
    const before = (await db.admin.query("select public.wayne_pos_delivery_order_json($1) value", [f.orderId])).rows[0].value as PosDeliveryOrder;
    expect(before.paid_by).toBe("card_adjustable");
    expect(cashoutSummary([before], { [f.orderId]: 300 }).cardTips).toBe(800);
    const cashout = () => owner("select public.wayne_pos_driver_cashout($1,$2,'[]'::jsonb,'[]'::jsonb,'') value", [driverId, JSON.stringify([{ order_id: f.orderId, tip_cents: 300 }])]);
    await expect(cashout()).rejects.toThrow("Confirm the Payarc tip");
    await f.run();
    const result = await cashout();
    expect(result.card_tips_cents).toBe(800);
    expect(result.detail[0]).toMatchObject({ tip_cents: 800, total_cents: 3800 });
    const assigned = (await db.admin.query("select tip_cents,cashout_id from public.delivery_assignments where order_id=$1", [f.orderId])).rows[0];
    expect(assigned.tip_cents).toBe(800); expect(assigned.cashout_id).not.toBeNull();
  });
});
