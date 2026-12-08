import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Phase 7 — Wayne's two Epson printers and the print station, on the full
 * migration chain: online deliveries queue a receipt-printer slip, every order
 * queues a kitchen ticket, and the print station (a cashier's register) can
 * claim, hand back and finish jobs but not manage them.
 */

const directory = resolve(process.cwd(), "supabase/migrations");
const files = readdirSync(directory).filter((file) => file.endsWith(".sql")).sort();

const ownerId = "65000000-0000-4000-8000-000000000001";
const cashierId = "65000000-0000-4000-8000-000000000002";
const managerId = "65000000-0000-4000-8000-000000000003";
const categoryId = "65000000-0000-4000-8000-000000000020";
const itemId = "65000000-0000-4000-8000-000000000021";

type Role = "anon" | "authenticated" | "service_role";

describe("Phase 7 — store printers and the print station", () => {
  const database = new PGlite({ extensions: { pgcrypto } });

  async function run<T>(role: Role, userId: string | null, sql: string, params: unknown[] = []): Promise<T[]> {
    await database.exec(`begin; set local role ${role}; select set_config('request.jwt.claim.sub','${userId ?? ""}',true);`);
    try {
      const result = await database.query<T>(sql, params);
      await database.exec("commit");
      return result.rows;
    } catch (error) {
      await database.exec("rollback");
      throw error;
    }
  }
  const call = async <T>(role: Role, userId: string | null, expression: string, params: unknown[] = []) =>
    (await run<{ result: T }>(role, userId, `select ${expression} as result`, params))[0]!.result;
  beforeAll(async () => {
    await database.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create schema auth; create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$; create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}'::jsonb,last_sign_in_at timestamptz); create schema storage; create table storage.buckets(id text primary key,name text not null,public boolean not null default false,file_size_limit bigint,allowed_mime_types text[]); create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text references storage.buckets(id),name text not null);`);
    await database.exec("grant usage on schema public to anon, authenticated, service_role;");
    for (const file of files) await database.exec(readFileSync(resolve(directory, file), "utf8"));
    await database.exec(`
      insert into auth.users(id,email,raw_user_meta_data) values
        ('${ownerId}','owner@p7.test','{"display_name":"Owner"}'),
        ('${cashierId}','cashier@p7.test','{"display_name":"Maria"}'),
        ('${managerId}','manager@p7.test','{"display_name":"Joe"}');
      update public.profiles set active=true, role_id=(select id from public.roles where code='owner') where id='${ownerId}';
      update public.profiles set active=true, role_id=(select id from public.roles where code='cashier') where id='${cashierId}';
      update public.profiles set active=true, role_id=(select id from public.roles where code='manager') where id='${managerId}';
      update public.store_settings set test_ordering_enabled=true, pickup_minimum_cents=0;
      insert into public.menu_categories(id,name) values('${categoryId}','Pizza');
      insert into public.menu_items(id,category_id,name,base_price_cents,pos_visible) values('${itemId}','${categoryId}','Cheese Pizza',1500,true);
    `);
  }, 120_000);
  afterAll(async () => database.close());

  type Job = { id: string; order_id: string; destination: string; job_type: string; status: string; lease_token: string | null; last_error: string | null; payload: Record<string, unknown> };
  const claim = (destination: string) => call<Job | null>("authenticated", cashierId, "public.wayne_claim_print_job($1, 'station-test')", [destination]);
  let onlineNumber = 0;
  async function onlineOrder(status = "placed", source = "online", fulfillment = "pickup") {
    onlineNumber += 1;
    const rows = await database.query<{ id: string }>(
      `insert into public.orders(order_number, source, fulfillment_type, status, payment_status, payment_method, customer_name_snapshot, customer_phone_snapshot, placed_at, idempotency_key, pricing_snapshot, subtotal_cents, total_cents)
       values ($1, $4, $5, $2, 'paid', 'card', 'Rita', '5085550100', now(), $3, '{}'::jsonb, 1500, 1605) returning id`,
      [`WEB-${onlineNumber}`, status, `online-print-station-key-${onlineNumber}`, source, fulfillment]);
    return rows.rows[0]!.id;
  }
  const receiptJobs = async (orderId: string) =>
    (await database.query<Job>("select * from public.print_jobs where order_id = $1 and destination = 'receipt' order by created_at", [orderId])).rows;

  it("seeds the two Epson printers switched off, with the drawer on the receipt printer", async () => {
    const rows = await database.query<{ receipt: Record<string, unknown>; kitchen: Record<string, unknown>[]; drawer: Record<string, unknown> }>(
      "select receipt_printer receipt, kitchen_printers kitchen, cash_drawer drawer from public.pos_hardware_settings");
    const { receipt, kitchen, drawer } = rows.rows[0]!;
    expect(receipt).toMatchObject({ model_key: "epson-tm-t20iii", protocol: "escpos", port: 9100, enabled: false, paper_width_mm: 80, online_order_slips: true, tip_slip: "always" });
    expect(kitchen[0]).toMatchObject({ model_key: "epson-tm-u220b", protocol: "escpos", port: 9100, enabled: false, paper_width_mm: 76 });
    expect(drawer).toMatchObject({ connection: "receipt_printer" });
  });

  it("queues one receipt-printer slip per online delivery, once it is placed", async () => {
    const waiting = await onlineOrder("payment_pending", "online", "delivery");
    expect((await database.query("select 1 from public.print_jobs where order_id = $1", [waiting])).rows).toHaveLength(0);
    await database.query("update public.orders set status = 'placed' where id = $1", [waiting]);
    await database.query("update public.orders set status = 'accepted' where id = $1", [waiting]);
    const jobs = await database.query<Job>("select * from public.print_jobs where order_id = $1", [waiting]);
    expect(jobs.rows).toEqual([expect.objectContaining({ destination: "receipt", job_type: "online_order", status: "pending" })]);
  });

  it("queues only the kitchen ticket when an online pickup is placed", async () => {
    const pickup = await onlineOrder("payment_pending");
    await database.query(
      `insert into public.order_items(order_id, menu_item_id, item_name_snapshot, unit_price_cents, quantity, line_total_cents)
       values ($1, $2, 'Cheese Pizza', 1500, 1, 1500)`,
      [pickup, itemId],
    );
    await database.query("update public.orders set status = 'placed' where id = $1", [pickup]);
    await database.query("update public.orders set status = 'accepted' where id = $1", [pickup]);
    const { rows } = await database.query<Job>("select * from public.print_jobs where order_id = $1", [pickup]);
    expect(rows.map((job) => `${job.destination}/${job.job_type}`)).toEqual(["kitchen/kitchen_ticket"]);
  });

  it("queues a kitchen ticket but no slip for a register order", async () => {
    const order = await call<{ id: string }>("authenticated", cashierId, "public.wayne_create_pos_order($1::jsonb)", [JSON.stringify({
      idempotency_key: "print-station-pos-order-0001", customer_mode: "walk_in", customer_id: "", source: "pos", fulfillment_type: "pickup", payment_method: "test_manual",
      first_name: "", last_name: "", phone: "", email: "", address_id: "", address: { address1: "", address2: "", city: "", state: "", postal_code: "", delivery_instructions: "" },
      promo_code: "", manual_discount_type: "", manual_discount_value: 0, manual_discount_reason: "", tip_cents: 0, special_instructions: "",
      items: [{ menu_item_id: itemId, variant_id: null, quantity: 1, special_instructions: "", modifiers: [] }],
    })]);
    const jobs = await database.query<Job>("select * from public.print_jobs where order_id = $1", [order.id]);
    expect(jobs.rows.map((job) => `${job.destination}/${job.job_type}`)).toEqual(["kitchen/kitchen_ticket"]);
  });

  it("lets the print station claim, hand back while the printer is off, and finish", async () => {
    const visible = await run<Job>("authenticated", cashierId, "select * from public.print_jobs where destination = 'receipt'");
    expect(visible.length).toBeGreaterThan(0);
    const first = (await claim("receipt"))!;
    expect(first).toMatchObject({ destination: "receipt", status: "processing" });
    await expect(call("anon", null, "public.wayne_release_print_job($1::uuid, $2::uuid, 'x')", [first.id, first.lease_token])).rejects.toThrow();
    await expect(call("authenticated", cashierId, "public.wayne_release_print_job($1::uuid, gen_random_uuid(), 'x')", [first.id])).rejects.toThrow(/Stale print lease/);
    await call("authenticated", cashierId, "public.wayne_release_print_job($1::uuid, $2::uuid, $3)", [first.id, first.lease_token, "Printer 192.168.88.20:9100 is not answering."]);
    const released = await database.query<Job>("select * from public.print_jobs where id = $1", [first.id]);
    expect(released.rows[0]).toMatchObject({ status: "pending", lease_token: null, last_error: "Printer 192.168.88.20:9100 is not answering." });
    const again = (await claim("receipt"))!;
    expect(again.id).toBe(first.id);
    await call("authenticated", cashierId, "public.wayne_finish_print_job($1::uuid, $2::uuid, true, null)", [again.id, again.lease_token]);
    expect((await database.query<Job>("select * from public.print_jobs where id = $1", [first.id])).rows[0]).toMatchObject({ status: "printed", last_error: null });
    await expect(call("authenticated", cashierId, "public.wayne_retry_print_job($1::uuid, 'reprint please')", [first.id])).rejects.toThrow(/management permission/);
  });

  it("queues automatic receipts for phone delivery but skips phone pickup and counter orders", async () => {
    const delivery = await onlineOrder("placed", "phone", "delivery");
    expect((await receiptJobs(delivery)).map((job) => job.job_type)).toEqual(["delivery_receipt"]);
    for (const [source, fulfillment] of [["phone", "pickup"], ["pos", "pickup"], ["pos", "delivery"]]) {
      expect(await receiptJobs(await onlineOrder("placed", source, fulfillment))).toEqual([]);
    }
  });

  it("queues a separate authorization slip only for phone deliveries", async () => {
    for (const [source, fulfillment, expected] of [
      ["phone", "delivery", ["delivery_receipt", "tip_slip"]],
      ["phone", "pickup", []],
      ["pos", "delivery", []],
      ["pos", "pickup", []],
      ["online", "pickup", []],
      ["online", "delivery", ["online_order"]],
    ] as const) {
      const order = await onlineOrder("placed", source, fulfillment);
      await database.query(
        `insert into public.payments(order_id, provider, method, amount_cents, status)
         values ($1, 'manual', 'card', 1605, 'authorized')`,
        [order],
      );
      expect((await receiptJobs(order)).map((job) => job.job_type).sort()).toEqual(expected);
    }
  });

  it("queues a manual online pickup receipt once at a time and again after it printed", async () => {
    const pickup = await onlineOrder();
    expect(await call<{ status: string }>("authenticated", cashierId, "public.wayne_request_receipt_print($1::uuid)", [pickup])).toMatchObject({ status: "queued" });
    expect(await call<{ status: string }>("authenticated", cashierId, "public.wayne_request_receipt_print($1::uuid)", [pickup])).toMatchObject({ status: "already_queued" });
    expect((await receiptJobs(pickup)).map((job) => `${job.job_type}/${job.status}`)).toEqual(["receipt_request/pending"]);
    await database.query("update public.print_jobs set status = 'printed', printed_at = now() where order_id = $1", [pickup]);
    expect(await call<{ status: string }>("authenticated", cashierId, "public.wayne_request_receipt_print($1::uuid)", [pickup])).toMatchObject({ status: "queued" });
    expect((await receiptJobs(pickup)).map((job) => job.status)).toEqual(["pending"]);
    await expect(call("anon", null, "public.wayne_request_receipt_print($1::uuid)", [pickup])).rejects.toThrow();
  });

  it.each(["online", "phone"])("removes pending automatic slips when a %s delivery changes to pickup", async (source) => {
    const order = await onlineOrder("placed", source, "delivery");
    await database.query("insert into public.payments(order_id, provider, method, amount_cents, status) values ($1, 'manual', 'card', 1605, 'authorized')", [order]);
    await call("authenticated", cashierId, "public.wayne_request_receipt_print($1::uuid)", [order]);
    await database.query("update public.orders set fulfillment_type = 'pickup' where id = $1", [order]);
    expect((await receiptJobs(order)).map((job) => job.job_type)).toEqual(["receipt_request"]);
  });

  it("prints a revised delivery receipt after POS item changes, even when a prior copy is in flight", async () => {
    const order = await onlineOrder("placed", "phone", "delivery");
    const add = async (key: string) => call<{ total_cents: number; duplicate: boolean }>("authenticated", cashierId,
      "public.wayne_pos_add_items($1, $2)", [order, JSON.stringify({
        idempotency_key: key, items: [{ menu_item_id: itemId, quantity: 1, modifiers: [] }],
      })]);
    const first = await add("delivery-receipt-add-01");
    expect(await receiptJobs(order)).toEqual([expect.objectContaining({ job_type: "delivery_receipt", status: "pending" })]);
    await database.query("update public.print_jobs set status = 'printed', printed_at = now() where order_id = $1 and destination = 'receipt'", [order]);

    const second = await add("delivery-receipt-add-02");
    expect(second.total_cents).toBeGreaterThan(first.total_cents);
    const [firstUpdate] = (await receiptJobs(order)).filter(job => job.job_type === "delivery_receipt_update");
    const [newLine] = (await database.query<{ id: string }>("select id from public.order_items where order_id = $1 order by created_at desc limit 1", [order])).rows;
    expect(firstUpdate).toMatchObject({ status: "pending", payload: { item_quantities: { [newLine!.id]: 1 } } });
    expect(await add("delivery-receipt-add-02")).toMatchObject({ duplicate: true, total_cents: second.total_cents });
    expect((await receiptJobs(order)).filter(job => job.job_type === "delivery_receipt_update")).toHaveLength(1);

    await database.query("update public.print_jobs set created_at = now() - interval '59 minutes' where id = $1", [firstUpdate!.id]);
    expect(await claim("receipt")).toMatchObject({
      id: firstUpdate!.id, job_type: "receipt_request", payload: { delivery_receipt_update: true }, status: "processing",
    });
    const [item] = (await database.query<{ id: string }>("select id from public.order_items where order_id = $1 limit 1", [order])).rows;
    const edited = await call<{ total_cents: number }>("authenticated", cashierId, "public.wayne_pos_edit_items($1, $2)", [order, JSON.stringify({
      idempotency_key: "delivery-receipt-edit-01", quantities: [{ id: item!.id, quantity: 2 }],
    })]);
    expect(edited.total_cents).toBeGreaterThan(second.total_cents);
    const [inFlight] = (await receiptJobs(order)).filter(job => job.job_type === "delivery_receipt_update");
    expect(inFlight).toMatchObject({ id: firstUpdate!.id, status: "processing", lease_token: expect.any(String), payload: {
      item_quantities: { [newLine!.id]: 1 }, next_item_quantities: { [item!.id]: 1 },
    } });
    await call("authenticated", cashierId, "public.wayne_finish_print_job($1, $2, true)", [firstUpdate!.id, inFlight!.lease_token]);
    const [followUp] = (await receiptJobs(order)).filter(job => job.job_type === "delivery_receipt_update");
    expect(followUp).toMatchObject({ id: firstUpdate!.id, status: "pending", lease_token: null, payload: {
      item_quantities: { [item!.id]: 1 },
    } });
    expect(followUp?.payload.next_item_quantities).toBeUndefined();
    await database.query("update public.orders set fulfillment_type = 'pickup' where id = $1", [order]);
    expect((await receiptJobs(order)).filter(job => job.status === "pending")).toEqual([]);
  });

  it("queues additions for online and register deliveries, while skipping pickup and all tip-only changes", async () => {
    for (const [source, fulfillment, expected] of [
      ["online", "delivery", true], ["pos", "delivery", true], ["phone", "pickup", false],
    ] as const) {
      const order = await onlineOrder("placed", source, fulfillment);
      await database.query("update public.print_jobs set status = 'printed' where order_id = $1 and destination = 'receipt'", [order]);
      for (const status of ["placed", "completed"]) {
        await database.query("update public.orders set status = $2, tip_cents = tip_cents + 100, total_cents = total_cents + 100 where id = $1", [order, status]);
        expect((await receiptJobs(order)).some(job => job.job_type === "delivery_receipt_update")).toBe(false);
      }
      await database.query("update public.orders set subtotal_cents = subtotal_cents + 200, total_cents = total_cents + 200 where id = $1", [order]);
      expect((await receiptJobs(order)).some(job => job.job_type === "delivery_receipt_update")).toBe(false);
      await call("authenticated", cashierId, "public.wayne_pos_add_items($1, $2)", [order, JSON.stringify({
        idempotency_key: `delivery-add-check-${source}`, items: [{ menu_item_id: itemId, quantity: 1, modifiers: [] }],
      })]);
      expect((await receiptJobs(order)).some(job => job.job_type === "delivery_receipt_update")).toBe(expected);
    }
  });

  it("clears old pending pickup slips during migration and preserves manual requests and print history", async () => {
    const pickup = await onlineOrder();
    await call("authenticated", cashierId, "public.wayne_request_receipt_print($1::uuid)", [pickup]);
    await database.query(
      `insert into public.print_jobs(order_id, destination, job_type, status, payload) values
       ($1, 'receipt', 'online_order', 'pending', '{}'), ($1, 'receipt', 'tip_slip', 'pending', '{}'),
       ($1, 'receipt', 'delivery_receipt', 'printed', '{}')`,
      [pickup],
    );
    await database.exec("begin");
    try {
      await database.exec(readFileSync(resolve(directory, "20261218080000_phone_and_online_delivery_receipts_only.sql"), "utf8"));
      expect((await receiptJobs(pickup)).map((job) => `${job.job_type}/${job.status}`).sort()).toEqual([
        "delivery_receipt/printed", "receipt_request/pending",
      ]);
    } finally {
      await database.exec("rollback");
    }
  });

  it("stops queueing online delivery slips when the setting is switched off", async () => {
    await database.exec("update public.pos_hardware_settings set receipt_printer = receipt_printer || '{\"online_order_slips\": false}'::jsonb");
    const id = await onlineOrder("placed", "online", "delivery");
    expect((await database.query("select 1 from public.print_jobs where order_id = $1", [id])).rows).toHaveLength(0);
  });
});
