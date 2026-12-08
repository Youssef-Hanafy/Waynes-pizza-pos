import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTipPostgres } from "./helpers/tip-postgres";
import { promoQuoteInputSchema, promoQuoteResultSchema, totalsWithPromo } from "@/lib/promotions/quote";

/* The savings shown at online checkout before paying must be exactly what the
   order then takes off, and checking a code must never save or use anything. */
let db: Awaited<ReturnType<typeof startTipPostgres>>;
const category = "79000000-0000-4000-8000-000000000002";
const pizza = randomUUID();
const large = randomUUID();
const soda = randomUUID();
const member = "5085550111";
const stranger = "5085550122";

beforeAll(async () => {
  db = await startTipPostgres();
  await db.admin.query(`update public.store_settings set business_hours = (
    select jsonb_object_agg(day,'{"closed":false,"open":"00:00","close":"24:00"}'::jsonb)
    from unnest(array['sunday','monday','tuesday','wednesday','thursday','friday','saturday']) day),
    online_ordering_hours = null, ordering_open = true, tax_rate_basis_points = 700;
    insert into public.menu_items(id,category_id,name,base_price_cents) values
      ('${pizza}','${category}','Quote pizza',1500),('${soda}','${category}','Quote soda',250);
    insert into public.menu_item_variants(id,menu_item_id,name,price_cents) values ('${large}','${pizza}','Large',2099);
    insert into public.customers(first_name,last_name,phone_normalized,sms_marketing_opt_in) values
      ('Member','One',public.wayne_normalize_phone('${member}'),true),('Not','Member',public.wayne_normalize_phone('${stranger}'),false);`);
  await db.admin.query(`insert into public.promotions
    (code,description,discount_type,discount_value,minimum_order_cents,per_customer_limit,members_only,fulfillment_type,bundle_items) values
    ('TENOFF','10% off','percent',1000,0,null,false,null,null),
    ('SIDE450','Free small side','fixed',450,2699,null,false,null,null),
    ('ONCE5','$5 once','fixed',500,0,1,false,null,null),
    ('CLUB3','Members $3','fixed',300,0,null,true,null,null),
    ('DELIV2','Delivery $2','fixed',200,0,null,false,'delivery',null),
    ('COMBO','Large + soda $20','fixed',2000,0,null,false,null,$1)`,
    [JSON.stringify([{ menu_item_id: pizza, variant_id: large, quantity: 1 }, { menu_item_id: soda, variant_id: null, quantity: 1 }])]);
  await db.admin.query(`insert into public.promotions(code,discount_type,discount_value,active,ends_at) values ('OLD','fixed',100,true,now()-interval '1 day')`);
}, 120_000);
afterAll(async () => { await db?.stop(); });

async function call(sql: string, args: unknown[], role = "service_role") {
  const client = await db.connect();
  try {
    await client.query(`begin; set local role ${role};`);
    const result = await client.query(sql, args.map((arg) => typeof arg === "object" ? JSON.stringify(arg) : arg));
    await client.query("commit");
    return result.rows[0].result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    await db.disconnect(client);
  }
}

const line = (menu_item_id: string, variant_id: string | null, quantity = 1) =>
  ({ menu_item_id, variant_id, quantity, modifiers: [], special_instructions: "", lists_included: true });
const twoLarges = [line(pizza, large, 2), line(soda, null)];

function quote(code: string, items = twoLarges, extra: Record<string, unknown> = {}) {
  const payload = promoQuoteInputSchema.parse({ fulfillment_type: "pickup", promo_code: code, items, ...extra });
  return call("select public.wayne_quote_promotion($1) result", [payload]).then((value) => promoQuoteResultSchema.parse(value));
}

function order(code: string, phone = member, items = twoLarges) {
  return call("select public.wayne_create_test_order($1) result", [{
    idempotency_key: randomUUID(), fulfillment_type: "pickup", first_name: "Quote", last_name: "Test", phone,
    email: "", sms_opt_in: false, email_opt_in: false, tip_cents: 0, promo_code: code, address: {}, items,
  }]);
}

async function orderTotals(id: string) {
  const { rows } = await db.admin.query("select subtotal_cents, discount_cents, tax_cents, total_cents from public.orders where id=$1", [id]);
  return rows[0];
}

it("shows exactly the discount, tax and total the order then charges", async () => {
  for (const code of ["TENOFF", "SIDE450", "COMBO"]) {
    const preview = await quote(code.toLowerCase(), twoLarges, { phone: member });
    expect(preview.ok, code).toBe(true);
    if (!preview.ok) continue;
    const placed = await order(code);
    const saved = await orderTotals(placed.id);
    expect(preview.discount_cents, code).toBe(saved.discount_cents);
    expect(preview.subtotal_cents, code).toBe(saved.subtotal_cents);
    expect(preview.tax_cents, code).toBe(saved.tax_cents);
    // What the checkout page shows (no delivery fee, no tip here) = what is charged.
    expect(totalsWithPromo({ subtotal_cents: saved.subtotal_cents, discount_cents: preview.discount_cents,
      delivery_fee_cents: 0, tip_cents: 0, tax_rate_basis_points: 700 }).total_cents, code).toBe(saved.total_cents);
  }
});

it("checking a code saves nothing and uses nothing", async () => {
  const before = await db.admin.query("select (select count(*) from public.orders) orders, (select uses_count from public.promotions where code='TENOFF') uses");
  for (let i = 0; i < 3; i += 1) expect((await quote("TENOFF")).ok).toBe(true);
  const after = await db.admin.query("select (select count(*) from public.orders) orders, (select uses_count from public.promotions where code='TENOFF') uses");
  expect(after.rows[0]).toEqual(before.rows[0]);
});

it("explains why a code can't be used before the customer pays", async () => {
  const message = async (code: string, items = twoLarges, extra = {}) => {
    const result = await quote(code, items, extra);
    return result.ok ? "applied" : result.message;
  };
  expect(await message("NOPE")).toMatch(/isn't valid/);
  expect(await message("OLD")).toMatch(/expired/);
  expect(await message("SIDE450", [line(soda, null)])).toMatch(/Add \$24\.49 more .*minimum \$26\.99/);
  expect(await message("DELIV2")).toMatch(/delivery orders only/);
  expect(await message("COMBO", [line(pizza, large)])).toMatch(/all of the deal's items/);
  expect(await message("CLUB3", twoLarges, { phone: stranger })).toMatch(/Wayne's Rewards offer/);
  expect(await message("CLUB3", twoLarges, { phone: stranger, sms_opt_in: true })).toBe("applied");
  expect(await message("CLUB3", twoLarges, { phone: member })).toBe("applied");
  const noPhone = await quote("CLUB3");
  expect(noPhone.ok && noPhone.needs_phone).toBe(true);
  // The real order agrees: a non-member's order with the members code is refused.
  await expect(order("CLUB3", stranger)).rejects.toThrow(/Wayne's Rewards offer/);
  // Per-customer limit: allowed until used, then the preview refuses it too.
  expect(await message("ONCE5", twoLarges, { phone: member })).toBe("applied");
  await order("ONCE5", member);
  expect(await message("ONCE5", twoLarges, { phone: member })).toMatch(/already used/);
  await expect(order("ONCE5", member)).rejects.toThrow(/maximum number of times/);
});

it("is server-only, like online checkout", async () => {
  await expect(call("select public.wayne_quote_promotion($1) result", [{ promo_code: "TENOFF" }], "anon")).rejects.toThrow(/permission denied/);
  await expect(call("select public.wayne_quote_promotion($1) result", [{ promo_code: "TENOFF" }], "authenticated")).rejects.toThrow(/permission denied/);
});
