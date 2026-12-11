import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyPayarcConnectOutcome } from "@/lib/payments/payarc-connect-operation";
import { payarcConnectAttemptSchema } from "@/lib/payments/payarc-connect";
import { ownerId, startTipPostgres, workspaceId } from "./helpers/tip-postgres";

vi.mock("server-only", () => ({}));

/** Slip 18 (2026-12-11): a reader sale Payarc never answered clearly must not lock the PAX. */
describe("card reader never freezes", () => {
  let db: Awaited<ReturnType<typeof startTipPostgres>>;
  let locationId: string;
  const connectionId = randomUUID();
  const terminalId = randomUUID();
  const serial = "0123456789";

  beforeAll(async () => {
    db = await startTipPostgres();
    locationId = (await db.admin.query("select id from public.locations where workspace_id=$1 limit 1", [workspaceId])).rows[0].id;
    await db.admin.query("update public.payment_connections set status='disabled' where workspace_id=$1 and location_id=$2 and purpose='online'", [workspaceId, locationId]);
    await db.admin.query(`insert into public.payment_connections(id, workspace_id, location_id, purpose, provider, connection_mode, status, verified_at)
      values($1, $2, $3, 'online', 'payarc', 'api', 'connected', now())`, [connectionId, workspaceId, locationId]);
    await db.admin.query(`insert into public.payment_terminals(id, workspace_id, location_id, label, device_id, status)
      values($1, $2, $3, 'Front counter', $4, 'active')`, [terminalId, workspaceId, locationId, serial]);
  }, 180_000);

  afterAll(async () => { await db?.stop(); });

  async function openOrder() {
    const order = await db.fixture();
    await db.admin.query("delete from public.payments where id=$1", [order.paymentId]);
    await db.admin.query("update public.orders set is_test=false,payment_status='unpaid' where id=$1", [order.orderId]);
    return order;
  }

  async function start(orderId: string, amount: number) {
    const { api } = await db.service();
    return api.rpc("wayne_begin_payarc_connect_payment", {
      target_connection_id: connectionId, target_order_id: orderId, target_terminal_id: terminalId,
      target_location_id: locationId, terminal_serial: serial, request_key: randomUUID(),
      expected_cents: amount, split_cents: null, actor_id: ownerId,
    });
  }

  it("keeps a live sale, frees an expired one for the next sale, and keeps watching it", async () => {
    const { api } = await db.service();
    const slip18 = await openOrder();
    const slip19 = await openOrder();
    const opened = await start(slip18.orderId, slip18.amount);
    expect(opened.error).toBeNull();
    const attempt = payarcConnectAttemptSchema.parse(opened.data);
    const traceId = randomUUID();
    await api.rpc("wayne_settle_payarc_connect_payment", { target_payment_id: attempt.id, payload: { status: "pending", trace_id: traceId } });

    // Inside its 45-second window the sale is really on the reader: a second sale waits.
    expect((await start(slip19.orderId, slip19.amount)).error?.code).toBe("55P03");

    // Payarc's unclear answer is kept, once per status.
    const unclear = { traceId, transactionId: attempt.metadata.payarc_connect_ref, status: "SOMETHING NEW" };
    const sent = { ...attempt, terminal_checkout_id: traceId };
    expect(await applyPayarcConnectOutcome(api, sent, unclear)).toBe("pending");
    expect(await applyPayarcConnectOutcome(api, sent, unclear)).toBe("pending");
    const replies = await db.admin.query("select metadata from public.order_events where order_id=$1 and event_type='payment.payarc_reply'", [slip18.orderId]);
    expect(replies.rows).toHaveLength(1);
    expect(replies.rows[0].metadata).toMatchObject({ status: "SOMETHING NEW", payarc_said: { status: "SOMETHING NEW" } });

    // Window over: the next sale frees the reader on its own. No lock, no acknowledgement needed.
    await db.admin.query("update public.pos_reader_dispatch set expires_at=now()-interval '1 second' where payment_id=$1", [attempt.id]);
    const next = await start(slip19.orderId, slip19.amount);
    expect(next.error).toBeNull();
    const freed = await db.admin.query(`select p.status,p.provider_status,r.phase,r.code,o.payment_status
      from public.payments p join public.pos_payment_recovery r on r.payment_id=p.id join public.orders o on o.id=p.order_id where p.id=$1`, [attempt.id]);
    expect(freed.rows[0]).toEqual({ status: "voided", provider_status: "RELEASED_UNCONFIRMED", phase: "review", code: "RELEASED_FOR_NEXT_SALE", payment_status: "unpaid" });

    // Slip 18 can be charged again on the reader straight away once slip 19 is done.
    const nextAttempt = payarcConnectAttemptSchema.parse(next.data);
    await applyPayarcConnectOutcome(api, nextAttempt, { traceId: randomUUID(), transactionId: nextAttempt.metadata.payarc_connect_ref,
      status: "CANCELLED", amount: { total: 0, approved: 0, currency: "USD" } });
    const retry = await start(slip18.orderId, slip18.amount);
    expect(retry.error).toBeNull();
    const retryAttempt = payarcConnectAttemptSchema.parse(retry.data);
    const retryTrace = randomUUID();
    expect(await applyPayarcConnectOutcome(api, retryAttempt, { traceId: retryTrace, transactionId: retryAttempt.metadata.payarc_connect_ref,
      status: "APPROVED", chargeId: randomUUID(), amount: { total: slip18.amount, approved: slip18.amount, currency: "USD", tax: retryAttempt.metadata.payarc_connect_tax_cents } })).toBe("captured");

    // The worker still checks the freed attempt...
    await db.admin.query("update public.pos_payment_recovery set next_check_at=now()-interval '1 second' where payment_id=$1", [attempt.id]);
    const claimed = await db.admin.query("select public.wayne_claim_pos_payment_recovery($1) as id", [randomUUID()]);
    expect(claimed.rows.map((row) => row.id)).toContain(attempt.id);

    // ...and a late approval is recorded and flagged as a double charge for the counter.
    expect(await applyPayarcConnectOutcome(api, sent, { traceId, transactionId: attempt.metadata.payarc_connect_ref, status: "APPROVED",
      chargeId: randomUUID(), amount: { total: slip18.amount, approved: slip18.amount, currency: "USD", tax: attempt.metadata.payarc_connect_tax_cents } })).toBe("captured");
    const flagged = await db.admin.query("select overpaid_cents,code from public.pos_payment_recovery where payment_id=$1", [attempt.id]);
    expect(flagged.rows[0]).toEqual({ overpaid_cents: slip18.amount, code: "OVERPAYMENT" });

    // Handled clears the alert.
    expect((await api.rpc("wayne_mark_pos_payment_alert_handled", { target_payment_id: attempt.id, actor_id: ownerId })).data).toBe(true);
    const handled = await db.admin.query("select overpaid_cents,code from public.pos_payment_recovery where payment_id=$1", [attempt.id]);
    expect(handled.rows[0]).toEqual({ overpaid_cents: 0, code: "HANDLED_BY_STAFF" });
  });

  it("closes the review when Payarc later confirms nothing was charged", async () => {
    const { api } = await db.service();
    const order = await openOrder();
    const opened = await start(order.orderId, order.amount);
    const attempt = payarcConnectAttemptSchema.parse(opened.data);
    await api.rpc("wayne_settle_payarc_connect_payment", { target_payment_id: attempt.id, payload: { status: "pending", trace_id: randomUUID() } });
    expect((await api.rpc("wayne_release_pos_reader_attempt", { target_payment_id: attempt.id, reason_code: "RELEASED_BY_CASHIER", payarc_said: null })).data).toBe("voided");
    expect((await db.admin.query("select count(*)::int n from public.pos_reader_dispatch where payment_id=$1", [attempt.id])).rows[0].n).toBe(0);
    expect((await api.rpc("wayne_close_released_reader_attempt", { target_payment_id: attempt.id, final_status: "100001 TIMEOUT" })).data).toBe(true);
    const closed = await db.admin.query("select p.status,p.provider_status,r.phase from public.payments p join public.pos_payment_recovery r on r.payment_id=p.id where p.id=$1", [attempt.id]);
    expect(closed.rows[0]).toEqual({ status: "voided", provider_status: "100001 TIMEOUT", phase: "resolved" });
    // Cash on the same order needs no "earlier payment" acknowledgement any more.
    await db.admin.query("begin; set local role authenticated");
    try {
      await db.admin.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerId]);
      await db.admin.query("select public.wayne_take_cash_payment($1::jsonb)", [JSON.stringify({
        order_id: order.orderId, tendered_cents: order.amount, amount_cents: order.amount, idempotency_key: randomUUID() })]);
      await db.admin.query("commit");
    } catch (error) { await db.admin.query("rollback"); throw error; }
  });

  it("frees an expired lock left over from before this release", async () => {
    const order = await openOrder();
    const opened = await start(order.orderId, order.amount);
    const attempt = payarcConnectAttemptSchema.parse(opened.data);
    await db.admin.query("update public.pos_reader_dispatch set expires_at=now()-interval '1 minute' where payment_id=$1", [attempt.id]);
    const { readFile } = await import("node:fs/promises");
    const migration = await readFile("supabase/migrations/20270104080000_pos_reader_never_freeze.sql", "utf8");
    const backfill = migration.slice(migration.indexOf("do $backfill$"));
    await db.admin.query(backfill);
    const row = await db.admin.query("select status,provider_status from public.payments where id=$1", [attempt.id]);
    expect(row.rows[0]).toEqual({ status: "voided", provider_status: "RELEASED_UNCONFIRMED" });
    expect((await db.admin.query("select count(*)::int n from public.pos_reader_dispatch")).rows[0].n).toBe(0);
  });
});
