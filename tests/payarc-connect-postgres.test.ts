import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyPayarcConnectOutcome } from "@/lib/payments/payarc-connect-operation";
import { payarcConnectAttemptSchema } from "@/lib/payments/payarc-connect";
import { ownerId, startTipPostgres, workspaceId } from "./helpers/tip-postgres";

vi.mock("server-only", () => ({}));

describe("PAX A35 payment ledger", () => {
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

  it("keeps same-request idempotency and records a terminal approval exactly once", async () => {
    const first = await db.fixture();
    const second = await db.fixture();
    await db.admin.query("delete from public.payments where id in ($1, $2)", [first.paymentId, second.paymentId]);
    await db.admin.query(`update public.orders set payment_status='unpaid', is_test=false,
      tip_cents=500, total_cents=total_cents+500 where id in ($1, $2)`, [first.orderId, second.orderId]);
    const service = await db.service();
    const begin = (orderId: string, amount: number, key = randomUUID()) => service.api.rpc("wayne_begin_payarc_connect_payment", {
      target_connection_id: connectionId, target_order_id: orderId, target_terminal_id: terminalId,
      target_location_id: locationId, terminal_serial: serial, request_key: key, expected_cents: amount,
      split_cents: null, actor_id: ownerId,
    });
    expect((await begin(first.orderId, first.amount)).error?.code).toBe("22023");
    const requestKey = randomUUID();
    const opened = await begin(first.orderId, first.amount + 500, requestKey);
    expect(opened.error).toBeNull();
    expect(opened.data).toMatchObject({ duplicate: false, metadata: { payarc_connect_tip_cents: 500 } });
    const attempt = payarcConnectAttemptSchema.parse(opened.data);
    expect((await begin(first.orderId, first.amount + 500, requestKey)).data).toMatchObject({ id: attempt.id, duplicate: true });
    expect((await begin(second.orderId, second.amount + 500)).error?.code).toBe("55P03");

    const traceId = randomUUID();
    const chargeId = randomUUID();
    const approval = {
      traceId, transactionId: attempt.metadata.payarc_connect_ref, transType: "SALE", status: "SUCCESS", chargeId,
      amount: { total: attempt.amount_cents, approved: attempt.amount_cents, tip: 500, tax: attempt.metadata.payarc_connect_tax_cents, currency: "USD" },
    };
    expect(await applyPayarcConnectOutcome(service.api, attempt, { ...approval, status: "TIMEOUT" })).toBe("pending");
    expect(await applyPayarcConnectOutcome(service.api, attempt, approval)).toBe("captured");
    expect(await applyPayarcConnectOutcome(service.api, attempt, approval)).toBe("captured");
    expect(await applyPayarcConnectOutcome(service.api, attempt, { ...approval, status: "DECLINE", amount: { ...approval.amount, approved: 0 } })).toBe("captured");
    const saved = await db.admin.query(`select o.payment_status, p.provider_payment_id, p.terminal_checkout_id, p.amount_cents,
      (select count(*)::int from public.order_events where order_id=o.id and event_type='payment.captured') captured_events
      from public.orders o join public.payments p on p.order_id=o.id where p.id=$1`, [attempt.id]);
    expect(saved.rows[0]).toEqual({
      payment_status: "paid", provider_payment_id: chargeId, terminal_checkout_id: traceId,
      amount_cents: first.amount + 500, captured_events: 1,
    });
    const next = await begin(second.orderId, second.amount + 500);
    expect(next.error).toBeNull();
    await applyPayarcConnectOutcome(service.api, payarcConnectAttemptSchema.parse(next.data), {
      traceId: randomUUID(), transactionId: next.data.metadata.payarc_connect_ref, status: "ABORTED", amount: { total: 0, approved: 0, currency: "USD" },
    });
  });
  it("W001804: releases the physical reader immediately after repeated 100002 aborts", async () => {
    const { orderId, paymentId, amount } = await db.fixture();
    await db.admin.query("delete from public.payments where id=$1", [paymentId]);
    await db.admin.query("update public.orders set is_test=false,payment_status='unpaid' where id=$1", [orderId]);
    const { api } = await db.service();
    for (let i = 0; i < 3; i++) {
      const result = await api.rpc("wayne_begin_payarc_connect_payment", {
        target_connection_id: connectionId,target_order_id: orderId,target_terminal_id: terminalId,
        target_location_id: locationId,terminal_serial: serial,request_key: randomUUID(),
        expected_cents: amount,split_cents:null,actor_id:ownerId,
      });
      expect(result.error).toBeNull();
      const attempt = payarcConnectAttemptSchema.parse(result.data);
      if (i === 0) {
        const fingerprint = "a".repeat(64);
        const claim = (name: string, value: string) => api.rpc(name, { target_payment_id: attempt.id, sale_fingerprint: value });
        expect((await claim("wayne_claim_pos_reader_submission", fingerprint)).data).toBe(true);
        expect((await api.rpc("wayne_fail_unsent_reader_login", { target_payment_id: attempt.id })).data).toBe(false);
        expect((await claim("wayne_claim_pos_reader_replay", "b".repeat(64))).data).toBe(false);
        expect((await claim("wayne_claim_pos_reader_replay", fingerprint)).data).toBe(true);
        expect((await claim("wayne_claim_pos_reader_replay", fingerprint)).data).toBe(false);
      }
      expect(await applyPayarcConnectOutcome(api, attempt, {
        traceId: randomUUID(), transactionId: attempt.metadata.payarc_connect_ref, status: "100002 ABORTED", amount: { total: 0, approved: 0, currency: "USD" },
      })).toBe("voided");
    }
    expect((await db.admin.query("select 1 from public.pos_reader_dispatch where terminal_id=$1", [terminalId])).rowCount).toBe(0);
  });

  it.each([0, 500])("W001852: cash works while the reader is unresolved and a late approval is reconciled (cash shortfall %i)", async (shortfall) => {
    const first = await db.fixture();
    const second = await db.fixture();
    await db.admin.query("delete from public.payments where id in ($1,$2)", [first.paymentId, second.paymentId]);
    await db.admin.query("update public.orders set is_test=false,payment_status='unpaid' where id in ($1,$2)", [first.orderId, second.orderId]);
    const { api } = await db.service();
    const start = (orderId: string, amount: number) => api.rpc("wayne_begin_payarc_connect_payment", {
      target_connection_id: connectionId,target_order_id: orderId,target_terminal_id: terminalId,
      target_location_id: locationId,terminal_serial: serial,request_key: randomUUID(),
      expected_cents: amount,split_cents:null,actor_id:ownerId,
    });
    const opened = await start(first.orderId, first.amount);
    expect(opened.error).toBeNull();
    const attempt = payarcConnectAttemptSchema.parse(opened.data);
    const traceId = randomUUID();
    await api.rpc("wayne_settle_payarc_connect_payment", { target_payment_id: attempt.id, payload: { status: "pending", trace_id: traceId } });
    await db.admin.query("update public.pos_reader_dispatch set expires_at=now()-interval '1 second' where payment_id=$1", [attempt.id]);
    // Never freeze (2026-12-11, slip 18): the expired attempt is freed for the next sale, not kept as a lock.
    const next = await start(second.orderId, second.amount);
    expect(next.error).toBeNull();
    const freed = await db.admin.query("select p.status,p.provider_status,r.phase from public.payments p join public.pos_payment_recovery r on r.payment_id=p.id where p.id=$1", [attempt.id]);
    expect(freed.rows[0]).toEqual({ status: "voided", provider_status: "RELEASED_UNCONFIRMED", phase: "review" });
    const nextAttempt = payarcConnectAttemptSchema.parse(next.data);
    expect(await applyPayarcConnectOutcome(api, nextAttempt, {
      traceId: randomUUID(), transactionId: nextAttempt.metadata.payarc_connect_ref, status: "100002 ABORTED", amount: { total: 0, approved: 0, currency: "USD" },
    })).toBe("voided");
    for (const order of [first, second]) {
      await db.admin.query("begin; set local role authenticated");
      try {
        await db.admin.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerId]);
        await db.admin.query("select public.wayne_take_cash_payment($1::jsonb)", [JSON.stringify({
          order_id: order.orderId, tendered_cents: order.amount - (order === first ? shortfall : 0),
          amount_cents: order.amount - (order === first ? shortfall : 0), idempotency_key: randomUUID(),
        })]);
        await db.admin.query("commit");
      } catch (error) { await db.admin.query("rollback"); throw error; }
    }
    const approval = {
      traceId, transactionId: attempt.metadata.payarc_connect_ref, status: "APPROVED", chargeId: randomUUID(),
      amount: { total: first.amount, approved: first.amount, currency: "USD", tax: attempt.metadata.payarc_connect_tax_cents },
    };
    expect(await applyPayarcConnectOutcome(api, attempt, approval)).toBe("captured");
    expect(await applyPayarcConnectOutcome(api, attempt, approval)).toBe("captured");
    expect(await applyPayarcConnectOutcome(api, attempt, { ...approval, status: "100002 ABORTED", amount: { ...approval.amount, approved: 0 } })).toBe("captured");
    const recovery = await db.admin.query("select overpaid_cents,code from public.pos_payment_recovery where payment_id=$1", [attempt.id]);
    expect(recovery.rows[0]).toEqual({ overpaid_cents: first.amount - shortfall, code: "OVERPAYMENT" });
    const refund = (await db.admin.query("select id,amount_cents from public.wayne_prepare_pos_excess_refund($1)", [attempt.id])).rows[0];
    expect(refund).toEqual(expect.objectContaining({ amount_cents: first.amount - shortfall }));
    const refundId = refund.id;
    const shared = await db.service();
    const claim = (client: typeof api) => client.rpc("wayne_claim_payarc_refund", { target_refund_id: refundId });
    await db.admin.query("update public.orders set total_cents=total_cents+100 where id=$1", [first.orderId]);
    expect((await claim(api)).data).toBe(false);
    await db.admin.query("update public.orders set total_cents=total_cents-100 where id=$1", [first.orderId]);
    const claims = await Promise.all([claim(api), claim(shared.api)]);
    expect(claims.map((result) => result.data).sort()).toEqual([false, true]);
    const duplicate = (await db.admin.query("select id,amount_cents from public.wayne_prepare_pos_excess_refund($1)", [attempt.id])).rows[0];
    expect(duplicate).toEqual(refund);
    const settled = await api.rpc("wayne_settle_refund", {
      payload: { refund_id: refundId, status: "completed", provider_refund_id: randomUUID() },
    });
    expect(settled.error).toBeNull();
    const order = await db.admin.query("select payment_status,public.wayne_order_paid_cents(id) as paid from public.orders where id=$1", [first.orderId]);
    expect(order.rows[0]).toEqual({ payment_status: "paid", paid: first.amount });
    const event = await db.admin.query("select count(*)::int as count from public.order_events where order_id=$1 and event_type='payment.reader_released'", [first.orderId]);
    expect(event.rows[0].count).toBe(1);
  });

  it("backfills a pre-deployment reader lock and preserves unknown rows through a worker crash", async () => {
    const file = "20270103080000_pos_payment_recovery.sql";
    const legacy = await startTipPostgres({ skipMigration: [file, "20270104080000_pos_reader_never_freeze.sql", "20270107080000_payarc_tip_recovery.sql"] });
    try {
      const original = await legacy.fixture();
      const reader = randomUUID();
      const row = randomUUID();
      await legacy.admin.query("delete from public.payments where id=$1", [original.paymentId]);
      await legacy.admin.query("update public.orders set is_test=false,payment_status='unpaid' where id=$1", [original.orderId]);
      const location = (await legacy.admin.query("select location_id from public.orders where id=$1", [original.orderId])).rows[0].location_id;
      await legacy.admin.query("insert into public.payment_terminals(id, workspace_id, location_id, label, device_id) values($1,$2,$3,'Old reader','1111111111')", [reader, workspaceId, location]);
      await legacy.admin.query(`insert into public.payments(id,order_id,terminal_id,provider,method,amount_cents,status,created_at,metadata)
        values($1,$2,$3,'payarc','card',$4,'pending',now()-interval '10 minutes','{"entry":"payarc_connect"}')`,
      [row,original.orderId,reader,original.amount]);
      await legacy.admin.query(await readFile(`supabase/migrations/${file}`, "utf8"));
      const job = randomUUID();
      const second = randomUUID();
      const claim = (token: string) => legacy.admin.query("select public.wayne_claim_pos_payment_recovery($1) as id", [token]);
      expect((await claim(job)).rows).toEqual([{ id: row }]);
      expect((await claim(second)).rows).toEqual([]);
      await legacy.admin.query("update public.pos_payment_recovery set worker_expires_at=now()-interval '1 second' where payment_id=$1", [row]);
      expect((await claim(second)).rows).toEqual([{ id: row }]);
      await legacy.admin.query("select public.wayne_finish_pos_payment_recovery($1,$2,'STALE_WORKER')", [job,row]);
      const result = await legacy.admin.query(`select p.status,r.phase,r.worker_token,d.expires_at<now() as expired
        from public.payments p join public.pos_payment_recovery r on r.payment_id=p.id
        join public.pos_reader_dispatch d on d.payment_id=p.id where p.id=$1`, [row]);
      expect(result.rows[0]).toEqual({ status: "pending", phase: "unknown", worker_token: second, expired: true });
      expect((await legacy.admin.query("select public.wayne_expire_unsent_pos_reader_attempt($1) as safe", [row])).rows[0].safe).toBe(false);
    } finally { await legacy.stop(); }
  }, 30_000);

});
