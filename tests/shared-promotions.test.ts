import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ownerId, startTipPostgres, workspaceId } from "./helpers/tip-postgres";
import { blankDraft, draftToOrderPayload } from "@/lib/orders/drafts";
import { checkoutInputSchema } from "@/lib/orders/schemas";
import { posOrderInputSchema } from "@/lib/pos/schemas";
import { parsePromotionForm } from "@/lib/promotions/schemas";

let db: Awaited<ReturnType<typeof startTipPostgres>>;
const category = "79000000-0000-4000-8000-000000000002";
const drink = "79000000-0000-4000-8000-000000000003";
const pizza = randomUUID();
const large = randomUUID();
const small = randomUUID();
const extra = randomUUID();
const part = (menu_item_id: string, variant_id: string | null, quantity = 1) => ({ menu_item_id, variant_id, quantity });
const parts = [part(pizza, large), part(drink, null, 2)];
const item = (id: string, variant: string | null, quantity = 1) => ({ ...part(id, variant, quantity), modifiers: [] });

beforeAll(async () => {
  db = await startTipPostgres();
  await db.admin.query(`update public.store_settings set business_hours = (
    select jsonb_object_agg(day,'{"closed":false,"open":"00:00","close":"24:00"}'::jsonb)
    from unnest(array['sunday','monday','tuesday','wednesday','thursday','friday','saturday']) day), online_ordering_hours = null, ordering_open = true;
    insert into public.menu_items(id,category_id,name,base_price_cents) values
      ('${pizza}','${category}','Pizza bundle fixture',1500),
      ('${extra}','${category}','Add-on fixture',500);
    insert into public.menu_item_variants(id,menu_item_id,name,price_cents) values
      ('${large}','${pizza}','Large',2500),('${small}','${pizza}','Small',1200);`);
  await db.admin.query(`insert into public.promotions (code,discount_type,discount_value,bundle_items)
    values ('COMBO','fixed',4500,$1)`, [JSON.stringify(parts)]);
}, 60_000);

afterAll(async () => { await db?.stop(); });

async function rpc(name: string, args: unknown[], role: "service_role" | "authenticated", actor = role === "authenticated" ? ownerId : "") {
  const client = await db.connect();
  try {
    await client.query(`begin; set local role ${role};`);
    await client.query("select set_config('request.jwt.claim.sub',$1,true)", [actor]);
    const result = await client.query(`select public.${name}(${args.map((_, i) => `$${i + 1}`).join(",")}) result`,
      args.map((arg) => typeof arg === "object" ? JSON.stringify(arg) : arg));
    await client.query("commit");
    return result.rows[0].result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    await db.disconnect(client);
  }
}

function place(items: ReturnType<typeof item>[], online = false, promo = "COMBO") {
  return rpc(online ? "wayne_create_test_order" : "wayne_create_pos_order", [{
    idempotency_key: randomUUID(), source: online ? "online" : "pos", fulfillment_type: "pickup",
    customer_mode: "walk_in", first_name: "Bundle", last_name: "Test", phone: "5085550198",
    email: "bundle@example.invalid", payment_method: "test_manual", promo_code: promo, items,
  }], online ? "service_role" : "authenticated");
}

it("redeems an unlisted Promotions form code at the register and through online card checkout", async () => {
  const cashierId = randomUUID();
  await db.admin.query("insert into auth.users(id,email) values($1,'promotions-cashier@example.invalid')", [cashierId]);
  await db.admin.query(`update public.profiles set active=true where id=$1`, [cashierId]);
  await db.admin.query(`update public.workspace_members set status='active'
    where workspace_id=$1 and auth_user_id=$2`, [workspaceId, cashierId]);

  const promotion = parsePromotionForm({
    code: "WEMISSYOU10", discount_type: "percent", discount_amount: "10", minimum_order: "30",
    active: "on", per_customer_limit: "1", total_usage_limit: "",
  }, "America/New_York");
  if (!promotion.ok) throw new Error(promotion.error);

  const owner = await db.connect();
  try {
    await owner.query("begin; set local role authenticated");
    await owner.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerId]);
    const { code, discount_type, discount_value, active, private: unlisted, minimum_order_cents, per_customer_limit } = promotion.row;
    await owner.query(`insert into public.promotions(code,discount_type,discount_value,active,private,minimum_order_cents,per_customer_limit)
      values ($1,$2,$3,$4,$5,$6,$7)`, [code, discount_type, discount_value, active, unlisted, minimum_order_cents, per_customer_limit]);
    await owner.query("commit");
  } finally {
    await db.disconnect(owner);
  }

  const lines = [item(pizza, large), item(extra, null)].map((line) => ({ ...line, special_instructions: "" }));
  const draft = blankDraft({ promoCode: " wemissyou10 ", cart: lines.map((line) => ({ ...line, line_id: randomUUID() })) });
  const walkIn = posOrderInputSchema.parse(draftToOrderPayload(draft));
  await expect(rpc("wayne_create_pos_order", [walkIn], "authenticated", cashierId))
    .rejects.toThrow(/requires a customer phone number/);

  const customerDraft = { ...draft, customerMode: "identified" as const, firstName: "Counter", lastName: "Customer", phone: "5085550134" };
  const posPayload = posOrderInputSchema.parse(draftToOrderPayload(customerDraft));
  const pos = await rpc("wayne_create_pos_order", [posPayload], "authenticated", cashierId);

  await db.admin.query("update public.payment_provider_settings set provider='stripe', online_card_enabled=true");
  const onlinePayload = checkoutInputSchema.parse({
    ...posPayload, idempotency_key: randomUUID(), first_name: "Online", last_name: "Customer", phone: "5085550133",
    sms_opt_in: false, email_opt_in: false, items: lines,
  });
  await expect(rpc("wayne_create_card_order", [{ ...onlinePayload, items: lines.slice(0, 1) }], "service_role"))
    .rejects.toThrow(/Promotion code is invalid or unavailable/);
  await expect(rpc("wayne_create_card_order", [{ ...onlinePayload, phone: posPayload.phone }], "service_role"))
    .rejects.toThrow(/already been used the maximum number of times/);
  const online = await rpc("wayne_create_card_order", [onlinePayload], "service_role");
  expect(online.total_cents).toBe(pos.total_cents);

  const { rows } = await db.admin.query(`select source, orders.discount_cents, code_snapshot, orders.total_cents, orders.tax_cents
    from public.orders join public.order_discounts on orders.id=order_discounts.order_id
    where orders.id in ($1,$2) order by source`, [pos.id, online.id]);
  expect(rows.map(({ source, discount_cents, code_snapshot }) => ({ source, discount_cents, code_snapshot }))).toEqual([
    { source: "online", discount_cents: 300, code_snapshot: "WEMISSYOU10" },
    { source: "pos", discount_cents: 300, code_snapshot: "WEMISSYOU10" },
  ]);
  expect(rows[0].total_cents).toBe(2700 + rows[0].tax_cents);
});

it("applies one exact bundle on POS and online and keeps extra quantities and items at full price", async () => {
  for (const online of [false, true]) {
    await expect(place([item(pizza, small), item(drink, null, 2)], online)).rejects.toThrow(/requires all of the bundle items/);
    await expect(place([item(pizza, large), item(drink, null)], online)).rejects.toThrow(/requires all of the bundle items/);
    const order = await place([item(pizza, large, 2), item(drink, null, 3), item(extra, null)], online);
    const { rows } = await db.admin.query(`select subtotal_cents, discount_cents, discount_type_snapshot, bundle_snapshot
      from orders join order_discounts on order_discounts.order_id=orders.id where orders.id=$1`, [order.id]);
    expect(rows[0]).toMatchObject({ subtotal_cents: 11500, discount_cents: 2000, discount_type_snapshot: "bundle", bundle_snapshot: parts });
  }
});

it("removes the bundle discount when a required item is removed from the ticket", async () => {
  const order = await place([item(pizza, large), item(drink, null, 2), item(extra, null)]);
  const row = (await db.admin.query("select id from order_items where order_id=$1 and menu_item_id=$2", [order.id, drink])).rows[0];
  await rpc("wayne_pos_edit_items", [order.id, { idempotency_key: randomUUID(), remove_item_ids: [row.id], quantities: [], items: [] }], "authenticated");
  expect((await db.admin.query("select discount_cents from orders where id=$1", [order.id])).rows[0].discount_cents).toBe(0);
});

it("returns the same welcome code to two new members and queues only one text for each", async () => {
  const first = randomUUID();
  const second = randomUUID();
  await db.admin.query(`insert into public.customers(id,first_name,last_name,phone_normalized,sms_marketing_opt_in)
    values ($1,'Rita','First','+15085550111',true), ($2,'Sam','Second','+15085550112',true)`, [first, second]);
  const one = await rpc("wayne_issue_welcome_reward", [first], "service_role");
  const two = await rpc("wayne_issue_welcome_reward", [second], "service_role");
  expect(one).toMatchObject({ code: "WELCOME450", discount_cents: 450, minimum_order_cents: 2699 });
  expect(two).toMatchObject({ code: one.code, offer_id: one.offer_id });
  expect(await rpc("wayne_issue_welcome_reward", [first], "service_role")).toMatchObject({ code: one.code, already_issued: true });
  const { rows } = await db.admin.query(`select payload#>>'{data,reward,code}' as code
    from integration_outbox where event_type='customer.reward.issued'`);
  expect(rows).toEqual([{ code: "WELCOME450" }, { code: "WELCOME450" }]);
  const offers = await rpc("wayne_member_offers", ["5085550111"], "service_role");
  expect(offers.offers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "WELCOME450", personal: false })]));
});

it("uses the same promotion code for the whole targeted group without minting child codes", async () => {
  const group = (await db.admin.query("select id from customer_segments where name='30-day inactive'")).rows[0].id;
  const customer = (await db.admin.query("select id from customers where phone_normalized='+15085550111'")).rows[0].id;
  const offer = (await db.admin.query(`insert into promotions(code,discount_type,discount_value,private,delivery,crm_event_name,audience_segment_id)
    values ('COMEAGAIN','percent',1000,true,'segment_entered','come_again',$1) returning id`, [group])).rows[0].id;
  await db.admin.query(`insert into public.orders (
    order_number, customer_id, source, fulfillment_type, status, payment_status, payment_method,
    placed_at, idempotency_key, pricing_snapshot, customer_name_snapshot, customer_phone_snapshot,
    delivery_address_snapshot, subtotal_cents, total_cents
  ) select 'W-HISTORY-' || age, $1, 'phone', 'delivery', 'completed', 'paid', 'cash',
    now() - make_interval(days => age), 'inactive-order-key-' || age, '{}'::jsonb, 'Rita First', '+15085550111',
    '{"address1":"9 Maple St","address2":"","city":"Worcester","state":"MA","postal_code":"01606"}'::jsonb, 3000, 3200
  from unnest(array[40,35]) age`, [customer]);
  const events = await db.admin.query(`select payload#>>'{data,reward,code}' as code, payload#>>'{data,reward,offer_id}' as offer_id
    from integration_outbox where event_type='customer.offer.come_again'`);
  expect(events.rows).toEqual([{ code: "COMEAGAIN", offer_id: offer }]);
  expect(await rpc("wayne_publish_offer", [offer, true], "authenticated")).toEqual({ issued: 0, texted: 0 });
  expect((await db.admin.query("select id from promotions where parent_promotion_id=$1", [offer])).rows).toEqual([]);
});

it("converts a bundle selection to one shared promotion", () => {
  const base = { code: "combo", discount_type: "bundle", discount_amount: "45", minimum_order: "0",
    total_usage_limit: "", per_customer_limit: "", bundle_items: JSON.stringify(parts) };
  const result = parsePromotionForm(base, "America/New_York");
  expect(result.ok && result.row).toMatchObject({ code: "COMBO", code_mode: "public", discount_value: 4500, bundle_items: parts });
  expect(parsePromotionForm({ ...base, bundle_items: JSON.stringify([parts[0], parts[0]]) }, "America/New_York").ok).toBe(false);
});
