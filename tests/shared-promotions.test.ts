import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ownerId, startTipPostgres } from "./helpers/tip-postgres";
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

async function rpc(name: string, args: unknown[], role: "service_role" | "authenticated") {
  const client = await db.connect();
  try {
    await client.query(`begin; set local role ${role}; select set_config('request.jwt.claim.sub','${ownerId}',true);`);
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
  await db.admin.query(`insert into customer_segment_memberships(customer_id,segment_id,entered_at,evaluated_at)
    values ($1,$2,now(),now())`, [customer, group]);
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
