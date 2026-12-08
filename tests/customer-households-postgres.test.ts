import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ownerId, startTipPostgres } from "./helpers/tip-postgres";

vi.mock("server-only", () => ({}));

const home = { address1: "29 West Main Street", address2: "Apt 2", city: "Worcester", state: "MA", postal_code: "01606", delivery_instructions: "" };
const friend = { ...home, address1: "100 Oak Road", address2: "" };

describe("Wayne's household activity on PostgreSQL", () => {
  let db: Awaited<ReturnType<typeof startTipPostgres>>;
  let menuItemId: string;

  beforeAll(async () => {
    db = await startTipPostgres();
    await db.admin.query("update public.store_settings set delivery_enabled=true, delivery_postal_codes='{}'");
    menuItemId = (await db.admin.query("select id from public.menu_items where name='Test item'")).rows[0].id;
  }, 180_000);
  afterAll(async () => { await db?.stop(); });

  async function pos<T>(query: string, input: unknown): Promise<T> {
    const connection = await db.connect();
    await connection.query("begin; set local role authenticated");
    try {
      await connection.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerId]);
      const { rows } = await connection.query(query, [typeof input === "object" ? JSON.stringify(input) : input]);
      await connection.query("commit");
      return rows[0].value;
    } catch (error) {
      await connection.query("rollback");
      throw error;
    } finally {
      await db.disconnect(connection);
    }
  }

  type SavedAddress = typeof home & { id: string; updated_at: string; is_default: boolean };
  type Customer = { id: string; addresses: SavedAddress[]; household: { key: string; order_count: number; address: typeof home } | null };
  const save = (phone: string, address: typeof home) => pos<Customer>("select public.wayne_pos_save_customer($1) value", { phone, first_name: "Customer", address });
  const order = (phone: string, address?: typeof home) => pos<{ id: string; total_cents: number }>("select public.wayne_create_pos_order($1) value", {
    idempotency_key: randomUUID(), customer_mode: "identified", source: "phone", fulfillment_type: address ? "delivery" : "pickup",
    payment_method: "test_manual", phone, first_name: "Customer", address,
    items: [{ menu_item_id: menuItemId, quantity: 1, modifiers: [] }],
  });
  const retime = (orderId: string, days: number) => db.admin.query("update public.orders set placed_at=now()-make_interval(days => $2) where id=$1", [orderId, days]);
  const metrics = async (customerId: string) => (await db.admin.query("select public.wayne_household_metrics($1) value", [customerId])).rows[0].value;

  it("publishes a permanent individual purchase count for first completions", async () => {
    const phone = "5085556191";
    const otherPhone = "5085556192";
    const shared = { ...home, address1: "54 Highland Street" };
    await save(phone, shared);
    await save(otherPhone, shared);
    const first = await order(phone);
    const cancelled = await order(phone);
    const testOrder = await order(phone);
    const other = await order(otherPhone);
    const markCompleted = (id: string) => db.admin.query(
      "update public.orders set status='completed', completed_at=now() where id=$1", [id]
    );
    const completions = async (id: string) => (await db.admin.query(
      "select payload #>> '{data,completed_purchase_count}' as count from public.integration_outbox where event_type='order.completed' and payload #>> '{data,order_id}'=$1 order by created_at",
      [id]
    )).rows.map(({ count }) => count);
    await db.admin.query("update public.orders set status='cancelled' where id=$1", [cancelled.id]);
    await db.admin.query("update public.orders set is_test=true where id=$1", [testOrder.id]);
    await markCompleted(testOrder.id);
    await markCompleted(first.id);
    await markCompleted(other.id);
    expect(await completions(other.id)).toEqual(["1"]);
    expect(await completions(testOrder.id)).toEqual([]);

    await db.admin.query("update public.orders set status='placed', completed_at=null where id=$1", [first.id]);
    const second = await order(phone);
    await markCompleted(second.id);
    await markCompleted(first.id);
    expect(await completions(first.id)).toEqual(["1", null]);
    expect(await completions(second.id)).toEqual(["2"]);

    const third = await order(phone);
    const fourth = await order(phone);
    const register1 = await db.connect();
    const register2 = await db.connect();
    const completeAtRegister = (register: typeof register1, id: string) =>
      register.query("update public.orders set status='completed', completed_at=now() where id=$1", [id]);
    try {
      await Promise.all([completeAtRegister(register1, third.id), completeAtRegister(register2, fourth.id)]);
    } finally {
      await Promise.all([db.disconnect(register1), db.disconnect(register2)]);
    }
    expect([...(await completions(third.id)), ...(await completions(fourth.id))].sort()).toEqual(["3", "4"]);
  });

  it("joins address variants across phone numbers, preserves apartment boundaries, and keeps earlier orders with their address", async () => {
    const firstPhone = "5085556101";
    const secondPhone = "5085556102";
    const first = await save(firstPhone, home);
    const second = await save(secondPhone, { ...home, address1: "29 W Main St. #2", address2: "", state: "Massachusetts", postal_code: "01606-1234" });
    const neighbor = await save("5085556103", { ...home, address2: "3" });
    expect(first.household?.key).toBe(second.household?.key);
    expect(first.household?.key).not.toBe(neighbor.household?.key);

    const oldOne = await order(firstPhone, home);
    await retime(oldOne.id, 40);
    const oldTwo = await order(firstPhone, home);
    await retime(oldTwo.id, 35);
    const recentPickup = await order(secondPhone);
    expect(await metrics(first.id)).toMatchObject({
      order_count: 3, orders_last_30_days: 1, days_since_last_order: 0,
      average_order_value_cents: Math.round((oldOne.total_cents + oldTwo.total_cents + recentPickup.total_cents) / 3),
    });
    expect(await metrics(neighbor.id)).toMatchObject({ order_count: 0 });

    const group = await pos<Customer[]>("select public.wayne_pos_customer_household_search($1) value", firstPhone);
    expect(group.map(({ id }) => id)).toEqual([first.id, second.id]);

    await order(firstPhone, friend);
    expect(await metrics(first.id)).toMatchObject({ order_count: 1, address: { address1: friend.address1 } });
    expect(await metrics(second.id)).toMatchObject({ order_count: 3, address: { city: home.city } });
  });

  it("edits and removes saved addresses atomically, promotes another default, and rejects stale changes", async () => {
    const phone = "5085556104";
    const customer = await save(phone, { ...home, address2: "12" });
    const [old] = customer.addresses;
    const edit = (changes: { id: string; updated_at: string; address: typeof home | null }[], address?: typeof home) =>
      pos<Customer>("select public.wayne_pos_save_customer($1) value", { phone, customer_id: customer.id, address_changes: changes, address });

    const placed = await order(phone, old!);
    const newAddress = { ...friend, address1: "101 Oak Road" };
    const edited = await edit([{ id: old!.id, updated_at: old!.updated_at, address: newAddress }], friend);
    expect(edited.addresses.find(({ id }) => id === old!.id)).toMatchObject({ address1: newAddress.address1, is_default: true });
    expect(edited.household).toMatchObject({ order_count: 0, address: { address1: newAddress.address1 } });
    await expect(edit([{ id: old!.id, updated_at: old!.updated_at, address: null }])).rejects.toThrow(/saved address changed/);
    expect((await db.admin.query("select delivery_address_snapshot from public.orders where id=$1", [placed.id])).rows[0].delivery_address_snapshot)
      .toMatchObject({ address1: old!.address1, address2: old!.address2 });
    const removed = await edit(edited.addresses.filter(({ address1 }) => address1 !== friend.address1)
      .map(({ id, updated_at }) => ({ id, updated_at, address: null })));
    expect(removed.addresses).toEqual([expect.objectContaining({ address1: friend.address1, is_default: true })]);
    expect(removed.household).toMatchObject({ address: { address1: friend.address1 } });
    const empty = await edit(removed.addresses.map(({ id, updated_at }) => ({ id, updated_at, address: null })));
    expect(empty).toMatchObject({ addresses: [], household: null });
  });

  it("uses individual inactivity when a contact has no household", async () => {
    const phone = "5085556107";
    const customer = await pos<Customer>("select public.wayne_pos_save_customer($1) value", { phone });
    const oldOne = await order(phone);
    await retime(oldOne.id, 50);
    const oldTwo = await order(phone);
    await retime(oldTwo.id, 40);
    const contact = (await db.admin.query("select public.wayne_customer_hanafy_properties($1) value", [customer.id])).rows[0].value;
    expect(contact).toMatchObject({ household: null, order_count: 2, last_order_at: expect.any(String), customer_last_order_at: expect.any(String) });
    expect(contact.segments).toContainEqual(expect.objectContaining({ name: "30-day inactive" }));
  });

  it("invalidates an inactivity event already queued when another phone orders at that address", async () => {
    const phone = "5085556105";
    const address = { ...home, address2: "20" };
    const customer = await save(phone, address);
    const peer = await save("5085556106", address);
    const oldOne = await order(phone, address);
    await retime(oldOne.id, 45);
    const oldTwo = await order(phone, address);
    await retime(oldTwo.id, 40);
    await db.admin.query("update public.orders set status='completed',completed_at=placed_at where id in ($1,$2)", [oldOne.id, oldTwo.id]);
    await db.admin.query("select public.wayne_apply_customer_segments($1), public.wayne_apply_customer_segments($2)", [customer.id, peer.id]);

    const queued = await db.admin.query(
      `select event_id, workspace_id, payload from public.integration_outbox
       where event_type = 'customer.segment.entered' and payload #>> '{data,customer_id}' = $1
         and payload #>> '{data,segment,name}' = '30-day inactive'`, [customer.id]);
    const event = queued.rows[0];
    expect(event).toBeDefined();
    const current = async () => (await db.admin.query(
      "select public.wayne_inactivity_event_current($1, 'customer.segment.entered', $2) value",
      [JSON.stringify(event.payload.data), event.workspace_id])).rows[0].value;
    expect(await current()).toBe(true);
    const campaign = (await db.admin.query(`insert into public.marketing_campaigns (workspace_id, name, audience_type, segment_id)
      values ($1, '30-day reminder', 'segment', $2) returning id`, [event.workspace_id, event.payload.data.segment_id])).rows[0].id;
    const audience = async () => (await db.admin.query(
      "select customer_id from public.hanafy_campaign_audience_rows($1) where customer_id in ($2,$3)",
      [campaign, customer.id, peer.id])).rows;
    expect(await audience()).toHaveLength(1);

    const peerOrder = await order("5085556106");
    expect(await current()).toBe(true);
    expect(await metrics(customer.id)).toMatchObject({ last_completed_order_at: expect.any(String) });
    await db.admin.query("update public.orders set status='completed',completed_at=now() where id=$1", [peerOrder.id]);
    const live = (await db.admin.query("select public.wayne_crm_household_activity(array[$1::uuid]) value", [customer.id])).rows[0].value;
    expect(live[customer.id]).toMatchObject({ individual_last_order_at: expect.any(String), household: {
      last_completed_order_at: expect.any(String), order_count: 3,
    } });
    expect(await current()).toBe(false);
    expect(await audience()).toEqual([]);
    expect(await metrics(peer.id)).toMatchObject({ order_count: 3, days_since_last_order: 0 });

    const contact = (await db.admin.query("select public.wayne_customer_hanafy_properties($1) value", [customer.id])).rows[0].value;
    expect(contact.last_order_at).not.toBe(contact.household.last_order_at);
    expect(contact.last_order_at).toBe(contact.customer_last_order_at);
    expect(contact.segments).not.toContainEqual(expect.objectContaining({ name: "30-day inactive" }));

    await db.admin.query(`insert into public.integration_destinations(id,endpoint_url,signing_secret)
      values ('hanafy','https://crm.example.invalid/events',repeat('x',40))
      on conflict (id) do update set active=true`);
    await db.admin.query("update public.integration_outbox set next_attempt_at=now()+interval '1 hour' where event_id<>$1", [event.event_id]);
    expect((await db.admin.query("select public.wayne_claim_hanafy_outbox('household-test') job")).rows[0].job).toBeNull();
    expect((await db.admin.query("select status from public.integration_outbox where event_id=$1", [event.event_id])).rows[0].status).toBe("suppressed");
  });
});
