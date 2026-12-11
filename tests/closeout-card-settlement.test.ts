import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startTipPostgres, ownerId, workspaceId } from "./helpers/tip-postgres";
import { runPayarcTipOperation } from "@/lib/payments/payarc-tip-operation";
import { cardSettlementSchema, closedAnywayNote, cutoffLabel, unfinishedMessage } from "@/lib/closeout/card-settlement";
import type { PaymentProvider, ProviderPayment } from "@/lib/payments/provider";
vi.mock("server-only", () => ({}));

/**
 * One close out does it all (owner, 2026-12-11): the close out must see a
 * Payarc delivery card whose slip tip is not on it yet, and stop seeing it the
 * moment the tip is confirmed on the card. Real isolated PostgreSQL, full
 * migration chain.
 */
describe("close out card settlement helpers", () => {
  it("labels Payarc's cut-off and names the deliveries still waiting", () => {
    expect(cutoffLabel("23:00")).toBe("11:00 PM");
    expect(cutoffLabel("00:30")).toBe("12:30 AM");
    const card = { order_id: randomUUID(), order_number: "W001900", daily_number: 21, customer_name: "", total_cents: 3512, reason: "not_cashed_out" as const, driver_id: null, driver_name: null };
    expect(unfinishedMessage([card])).toContain("1 delivery card still needs the tip put on before Payarc settles (#21)");
    expect(unfinishedMessage([{ ...card, reason: "tip_not_confirmed" }])).toContain("checks it again");
    expect(closedAnywayNote([card, { ...card, daily_number: null, order_number: "W000123" }])).toBe("Closed out with 2 delivery tips not on the card: #21, #123.");
    expect(unfinishedMessage([])).toBe("");
  });
});

describe("wayne_day_card_settlement (real isolated PostgreSQL)", () => {
  let db: Awaited<ReturnType<typeof startTipPostgres>>;
  let connectionId: string;
  beforeAll(async () => {
    db = await startTipPostgres();
    await db.admin.query("update public.location_payment_configurations set provider='payarc',environment='sandbox',online_card_enabled=true,terminal_card_enabled=false where workspace_id=$1", [workspaceId]);
    connectionId = (await db.admin.query("select id from public.payment_connections where provider='payarc' and status<>'disabled' and workspace_id=$1", [workspaceId])).rows[0].id;
    await db.admin.query("update public.payment_connections set status='connected',verified_at=now() where id=$1", [connectionId]);
  }, 120_000);
  afterAll(async () => { await db?.stop(); });
  afterEach(async () => { await db?.closeTestClients(); });

  async function asOwner(sql: string, args: unknown[]) {
    await db.admin.query("begin;set local role authenticated");
    await db.admin.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerId]);
    try { const result = await db.admin.query(sql, args); await db.admin.query("commit"); return result.rows[0]?.value; }
    catch (error) { await db.admin.query("rollback"); throw error; }
  }
  const settlement = async () => cardSettlementSchema.parse(await asOwner("select public.wayne_day_card_settlement(null) value", []));

  async function payarcOrder(entry: "pos_keyed_card" | "payarc_connect", fulfillment: "delivery" | "pickup", cents = 3500) {
    const f = await db.fixture();
    await db.admin.query("delete from public.payments where id=$1", [f.paymentId]);
    await db.admin.query("update public.orders set is_test=false,source='phone',fulfillment_type=$2,status='ready',payment_status='paid',tip_cents=0,total_cents=$3,placed_at=now() where id=$1", [f.orderId, fulfillment, cents]);
    const chargeId = `pc_${randomUUID()}`;
    await db.admin.query("insert into public.payments(id,order_id,provider,provider_payment_id,method,amount_cents,status,captured_at,metadata) values($1,$2,'payarc',$3,'card',$4,'captured',now(),$5)",
      [f.paymentId, f.orderId, chargeId, cents, { payarc_connection_id: connectionId, entry }]);
    let current: ProviderPayment = { providerPaymentId: chargeId, status: "captured", providerStatus: "submitted_for_settlement", amountCents: cents, tipAmountCents: 0, cardBrand: "V", cardLast4: "4242", receiptUrl: null, failureReason: null };
    const adjust = vi.fn(async (_id: string, input: { tipCents: number }) => { current = { ...current, amountCents: cents + input.tipCents, tipAmountCents: input.tipCents }; return { ...current }; });
    const provider = { code: "payarc", adjustTip: adjust, getPaymentStatus: vi.fn(async () => ({ ...current })) } as unknown as PaymentProvider;
    const { api } = await db.service();
    const tip = (extra: number) => runPayarcTipOperation({ service: api, workspaceId, paymentId: f.paymentId, providerPaymentId: chargeId, extraCents: extra, provider });
    return { ...f, adjust, tip, setCurrent: (patch: Partial<ProviderPayment>) => { current = { ...current, ...patch }; } };
  }

  it("lists a delivery card until its tip is confirmed on the card, then counts the tip in the settlement", async () => {
    const reader = await payarcOrder("payarc_connect", "pickup", 2000);
    const delivery = await payarcOrder("pos_keyed_card", "delivery", 3500);
    let day = await settlement();
    expect(day.provider).toBe("payarc");
    expect(day.unfinished.map((card) => card.order_id)).toContain(delivery.orderId);
    expect(day.unfinished.map((card) => card.order_id)).not.toContain(reader.orderId);
    expect(day.unfinished.find((card) => card.order_id === delivery.orderId)?.reason).toBe("not_cashed_out");
    const before = day.total_cents;

    await delivery.tip(500);
    day = await settlement();
    expect(day.unfinished.map((card) => card.order_id)).not.toContain(delivery.orderId);
    expect(day.total_cents).toBe(before + 500);
    expect(day.groups.find((group) => group.kind === "delivery_keyed")).toMatchObject({ count: expect.any(Number) });
    expect(day.groups.find((group) => group.kind === "reader")).toBeTruthy();
  });

  it("keeps a tip Payarc has not confirmed on the list as tip_not_confirmed", async () => {
    const delivery = await payarcOrder("pos_keyed_card", "delivery", 3000);
    delivery.adjust.mockImplementation(async () => { throw new Error("lost response"); });
    await expect(delivery.tip(300)).rejects.toThrow("has not confirmed");
    let card = (await settlement()).unfinished.find((row) => row.order_id === delivery.orderId);
    expect(card?.reason).toBe("tip_not_confirmed");
    delivery.setCurrent({ amountCents: 3300, tipAmountCents: 300 });
    await delivery.tip(300);
    card = (await settlement()).unfinished.find((row) => row.order_id === delivery.orderId);
    expect(card).toBeUndefined();
    expect(delivery.adjust).toHaveBeenCalledTimes(1);
  });

  it("a zero tip finishes the card without calling Payarc", async () => {
    const delivery = await payarcOrder("pos_keyed_card", "delivery", 2500);
    await delivery.tip(0);
    expect(delivery.adjust).not.toHaveBeenCalled();
    expect((await settlement()).unfinished.map((card) => card.order_id)).not.toContain(delivery.orderId);
  });

  it("is manager-only and never writes", async () => {
    await expect(db.admin.query("begin;set local role anon; select public.wayne_day_card_settlement(null)")).rejects.toThrow();
    await db.admin.query("rollback");
    const fn = (await db.admin.query("select provolatile from pg_proc where proname='wayne_day_card_settlement'")).rows[0];
    expect(fn.provolatile).toBe("s");
  });
});
