-- Online checkout: show a promo code's savings BEFORE the customer pays.
--
-- wayne_quote_promotion(payload) answers "what would this code take off this
-- cart?" using the same pricing, lookup and discount maths as
-- wayne_create_test_order (which wayne_create_card_order calls), and the same
-- checks the order_discounts triggers run (personal codes, members-only codes,
-- per-customer limits).  It only reads: nothing is saved, no use is counted and
-- no order number is spent.  The order itself still re-checks everything when
-- it is placed, so this can never make a discount happen that the order would
-- not give.
--
-- Callable only by the server (service_role), the same as online checkout.

create or replace function public.wayne_quote_promotion(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  settings public.store_settings%rowtype;
  fulfillment text := payload ->> 'fulfillment_type';
  code_value text := nullif(upper(btrim(coalesce(payload ->> 'promo_code', ''))), '');
  item_payload jsonb;
  item_record public.menu_items%rowtype;
  variant_record public.menu_item_variants%rowtype;
  quantity_value integer;
  unit_price integer;
  line_total integer;
  subtotal integer := 0;
  bundle_lines jsonb := '[]'::jsonb;
  promotion_record public.promotions%rowtype;
  discount integer := 0;
  normalized_phone text;
  customer_record public.customers%rowtype;
  joining_text_club boolean := coalesce((payload ->> 'sms_opt_in')::boolean, false);
  used integer;
  needs_phone boolean := false;
  not_valid constant text := 'That code isn''t valid right now. Check the spelling and try again.';
begin
  if code_value is null then
    return jsonb_build_object('ok', false, 'message', 'Enter a promo code.');
  end if;
  if char_length(code_value) > 40 then
    return jsonb_build_object('ok', false, 'message', not_valid);
  end if;
  if fulfillment is null or fulfillment not in ('pickup', 'delivery') then
    return jsonb_build_object('ok', false, 'message', 'Choose pickup or delivery first.');
  end if;
  if jsonb_typeof(payload -> 'items') <> 'array' or jsonb_array_length(payload -> 'items') = 0 or jsonb_array_length(payload -> 'items') > 50 then
    return jsonb_build_object('ok', false, 'message', 'Add something to your cart first.');
  end if;

  select * into settings from public.store_settings where id = true;

  -- Price the cart exactly the way wayne_create_test_order does.
  for item_payload in select value from jsonb_array_elements(payload -> 'items') loop
    quantity_value := coalesce((item_payload ->> 'quantity')::integer, 0);
    if quantity_value not between 1 and 20 then
      return jsonb_build_object('ok', false, 'message', 'Check the quantities in your cart.');
    end if;
    select item.* into item_record
    from public.menu_items item
    where item.id = (item_payload ->> 'menu_item_id')::uuid and item.archived_at is null;
    if not found then
      return jsonb_build_object('ok', false, 'message', 'A cart item is unavailable. Edit your cart and try again.');
    end if;
    if nullif(item_payload ->> 'variant_id', '') is not null then
      select * into variant_record from public.menu_item_variants
      where id = (item_payload ->> 'variant_id')::uuid and menu_item_id = item_record.id and archived_at is null;
      if not found then
        return jsonb_build_object('ok', false, 'message', 'A cart item is unavailable. Edit your cart and try again.');
      end if;
      unit_price := variant_record.price_cents;
    else
      variant_record := null;
      unit_price := item_record.base_price_cents;
    end if;
    if jsonb_typeof(coalesce(item_payload -> 'modifiers', '[]'::jsonb)) <> 'array' then
      return jsonb_build_object('ok', false, 'message', 'A cart item is unavailable. Edit your cart and try again.');
    end if;
    line_total := (unit_price + public.wayne_line_modifier_total(item_record.id, variant_record.id, coalesce(item_payload -> 'modifiers', '[]'::jsonb))) * quantity_value;
    subtotal := subtotal + greatest(line_total, 0);
    bundle_lines := bundle_lines || jsonb_build_object('menu_item_id', item_record.id, 'variant_id', variant_record.id, 'quantity', quantity_value, 'unit_price_cents', unit_price);
  end loop;

  select * into promotion_record from public.promotions where code = code_value and archived_at is null;
  if not found or not promotion_record.active or (promotion_record.starts_at is not null and promotion_record.starts_at > now()) then
    return jsonb_build_object('ok', false, 'message', not_valid);
  end if;
  if promotion_record.ends_at is not null and promotion_record.ends_at <= now() then
    return jsonb_build_object('ok', false, 'message', 'That code has expired.');
  end if;
  if promotion_record.total_usage_limit is not null and promotion_record.uses_count >= promotion_record.total_usage_limit then
    return jsonb_build_object('ok', false, 'message', 'That code has already been used up.');
  end if;
  if promotion_record.code_mode = 'personal' and promotion_record.parent_promotion_id is null then
    return jsonb_build_object('ok', false, 'message', 'That is a personal offer. Use the code that was texted to you, or open your Wayne''s Rewards offers.');
  end if;
  if promotion_record.fulfillment_type is not null and promotion_record.fulfillment_type <> fulfillment then
    return jsonb_build_object('ok', false, 'message', format('That code is for %s orders only.', promotion_record.fulfillment_type));
  end if;
  if promotion_record.minimum_order_cents > subtotal then
    return jsonb_build_object('ok', false,
      'message', format('Add $%s more to use this code (order minimum $%s).',
        to_char((promotion_record.minimum_order_cents - subtotal) / 100.0, 'FM999990.00'),
        to_char(promotion_record.minimum_order_cents / 100.0, 'FM999990.00')),
      'minimum_order_cents', promotion_record.minimum_order_cents,
      'subtotal_cents', subtotal);
  end if;

  -- Same discount maths as wayne_create_test_order.
  if promotion_record.bundle_items is not null then
    begin
      discount := least(subtotal, public.wayne_bundle_discount(promotion_record.bundle_items, bundle_lines, promotion_record.discount_value, true));
    exception when others then
      return jsonb_build_object('ok', false, 'message', 'That code needs all of the deal''s items in your cart.');
    end;
  elsif promotion_record.discount_type = 'fixed' then
    discount := least(subtotal, promotion_record.discount_value);
  else
    discount := least(subtotal, ((subtotal::bigint * promotion_record.discount_value + 5000) / 10000)::integer);
  end if;
  if discount <= 0 then
    return jsonb_build_object('ok', false, 'message', 'That code doesn''t take anything off this order.');
  end if;

  -- The checks the order_discounts triggers make, when we know who is ordering.
  normalized_phone := public.wayne_normalize_phone(payload ->> 'phone');
  if promotion_record.members_only or promotion_record.customer_id is not null or promotion_record.per_customer_limit is not null then
    if normalized_phone is null then
      needs_phone := true;
    else
      select * into customer_record from public.customers where phone_normalized = normalized_phone;
      if promotion_record.members_only and not (joining_text_club or coalesce(customer_record.sms_marketing_opt_in, false)) then
        return jsonb_build_object('ok', false, 'message', format('Code %s is a Wayne''s Rewards offer. Use the phone number you joined with, or tick the text club box to join.', promotion_record.code));
      end if;
      if promotion_record.customer_id is not null and customer_record.id is distinct from promotion_record.customer_id then
        return jsonb_build_object('ok', false, 'message', format('Code %s belongs to another Wayne''s Rewards member. Use the phone number the code was sent to.', promotion_record.code));
      end if;
      if promotion_record.per_customer_limit is not null and customer_record.id is not null then
        select count(*) into used
        from public.order_discounts discount_row join public.orders order_row on order_row.id = discount_row.order_id
        where discount_row.promotion_id = promotion_record.id and order_row.customer_id = customer_record.id and order_row.status <> 'cancelled';
        if used >= promotion_record.per_customer_limit then
          return jsonb_build_object('ok', false, 'message', 'You''ve already used this code the most times allowed.');
        end if;
      end if;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', promotion_record.code,
    'description', coalesce(promotion_record.description, ''),
    'discount_cents', discount,
    'subtotal_cents', subtotal,
    'tax_cents', (((subtotal - discount)::bigint * settings.tax_rate_basis_points + 5000) / 10000)::integer,
    'needs_phone', needs_phone
  );
end;
$function$;

revoke all on function public.wayne_quote_promotion(jsonb) from public, anon, authenticated;
grant execute on function public.wayne_quote_promotion(jsonb) to service_role;
