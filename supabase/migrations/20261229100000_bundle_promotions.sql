-- A bundle code prices one set of exact menu items/variants. Modifiers and
-- additional items keep their normal prices; totals, tax and tender use the same calculation.
alter table public.promotions add column bundle_items jsonb;
alter table public.order_discounts add column bundle_snapshot jsonb;

create function public.wayne_validate_bundle_promotion()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.bundle_items is null then return new; end if;
  if jsonb_typeof(new.bundle_items) is distinct from 'array' then
    raise exception 'Choose the bundle items' using errcode = '22023';
  end if;
  if new.discount_type <> 'fixed' or jsonb_array_length(new.bundle_items) not between 2 and 10
    or exists (
      select 1 from jsonb_to_recordset(new.bundle_items) as part(menu_item_id uuid, variant_id uuid, quantity integer)
      where part.quantity is null or part.quantity not between 1 and 20 or not exists (
        select 1 from public.menu_items item
        where item.id = part.menu_item_id and item.workspace_id = new.workspace_id and item.archived_at is null
          and (part.variant_id is not null and exists (
            select 1 from public.menu_item_variants v where v.id = part.variant_id and v.menu_item_id = item.id
              and v.active and v.archived_at is null
          ) or part.variant_id is null and not exists (
            select 1 from public.menu_item_variants v where v.menu_item_id = item.id and v.active and v.archived_at is null
          ))
      )
    ) or exists (
      select 1 from jsonb_to_recordset(new.bundle_items) as part(menu_item_id uuid, variant_id uuid)
      group by part.menu_item_id, part.variant_id having count(*) > 1
    ) then raise exception 'Choose two to ten different bundle items or sizes, with a quantity for each' using errcode = '22023'; end if;
  return new;
end;
$$;
revoke all on function public.wayne_validate_bundle_promotion() from public, anon, authenticated;
create trigger wayne_validate_bundle_promotion
before insert or update of bundle_items, discount_type, workspace_id on public.promotions
for each row execute function public.wayne_validate_bundle_promotion();

create function public.wayne_bundle_discount(parts jsonb, priced_items jsonb, bundle_price integer, require_complete boolean)
returns integer language plpgsql immutable set search_path = '' as $$
declare
  part record;
  available integer;
  included_subtotal integer;
  retail integer := 0;
begin
  for part in select * from jsonb_to_recordset(parts) as row_value(menu_item_id uuid, variant_id uuid, quantity integer)
  loop
    select count(*), coalesce(sum(unit_price_cents), 0) into available, included_subtotal
    from (
      select line.unit_price_cents
      from jsonb_to_recordset(priced_items) as line(menu_item_id uuid, variant_id uuid, quantity integer, unit_price_cents integer)
      cross join lateral generate_series(1, line.quantity)
      where line.menu_item_id = part.menu_item_id and line.variant_id is not distinct from part.variant_id
      order by line.unit_price_cents
      limit part.quantity
    ) included;
    if available < part.quantity then
      if require_complete then raise exception 'Promotion code requires all of the bundle items in the order' using errcode = '22023'; end if;
      return 0;
    end if;
    retail := retail + included_subtotal;
  end loop;
  return greatest(0, retail - bundle_price);
end;
$$;
revoke all on function public.wayne_bundle_discount(jsonb, jsonb, integer, boolean) from public, anon, authenticated;

create function public.wayne_snapshot_bundle_discount()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  select bundle_items into new.bundle_snapshot from public.promotions where id = new.promotion_id;
  if new.bundle_snapshot is not null then new.discount_type_snapshot := 'bundle'; end if;
  return new;
end;
$$;
revoke all on function public.wayne_snapshot_bundle_discount() from public, anon, authenticated;
create trigger wayne_snapshot_bundle_discount before insert on public.order_discounts
for each row execute function public.wayne_snapshot_bundle_discount();

create function public.wayne_saved_bundle_discount(order_id_value uuid, bundle_parts jsonb, bundle_price integer)
returns integer language sql stable set search_path = '' as $$
  select public.wayne_bundle_discount(bundle_parts, coalesce(jsonb_agg(jsonb_build_object(
    'menu_item_id', line.menu_item_id, 'variant_id', line.variant_id,
    'unit_price_cents', line.unit_price_cents, 'quantity', line.quantity
  )), '[]'::jsonb), bundle_price, false)
  from public.order_items line where line.order_id = order_id_value;
$$;
revoke all on function public.wayne_saved_bundle_discount(uuid, jsonb, integer) from public, anon, authenticated;

-- These entry points already validate item prices, availability, consent and
-- tenders. Extend their promotion calculation and reuse the vetted priced lines.
do $$
declare
  entry regprocedure;
  definition text;
  discount_marker text := 'discount := case when promotion_record.discount_type = ''fixed''';
  subtotal_marker text := '    subtotal := subtotal + line_total;';
  rowtype_marker text := '  promotion_record public.promotions%rowtype;';
begin
  foreach entry in array array['public.wayne_create_test_order(jsonb)'::regprocedure, 'public.wayne_create_pos_order(jsonb)'::regprocedure] loop
    definition := pg_get_functiondef(entry);
    if strpos(definition, discount_marker) = 0 or strpos(definition, subtotal_marker) = 0 or strpos(definition, rowtype_marker) = 0 then
      raise exception 'Cannot attach bundle pricing to %', entry;
    end if;
    definition := replace(definition, rowtype_marker, rowtype_marker || E'\n  bundle_lines jsonb := ''[]''::jsonb;');
    definition := replace(definition, subtotal_marker, subtotal_marker || E'\n    bundle_lines := bundle_lines || jsonb_build_object('
      || '''menu_item_id'', item_record.id, ''variant_id'', variant_record.id, ''quantity'', quantity_value, ''unit_price_cents'', unit_price);');
    definition := replace(definition, discount_marker,
      'discount := case when promotion_record.bundle_items is not null then least(subtotal, public.wayne_bundle_discount('
      || 'promotion_record.bundle_items, bundle_lines, promotion_record.discount_value, true)) when promotion_record.discount_type = ''fixed''');
    execute definition;
  end loop;

  foreach entry in array array['public.wayne_pos_add_items(uuid,jsonb)'::regprocedure, 'public.wayne_pos_edit_items(uuid,jsonb)'::regprocedure] loop
    definition := pg_get_functiondef(entry);
    if strpos(definition, 'discount_row.amount_cents := case') = 0 then
      raise exception 'Cannot attach bundle repricing to %', entry;
    end if;
    definition := replace(definition, 'discount_row.amount_cents := case',
      'discount_row.amount_cents := case when discount_row.bundle_snapshot is not null then '
      || 'least(new_subtotal, public.wayne_saved_bundle_discount(main.id, discount_row.bundle_snapshot, discount_row.discount_value_snapshot))');
    execute definition;
  end loop;
end;
$$;

create function public.wayne_bundle_summary(parts jsonb)
returns text language sql stable set search_path = '' as $$
  select string_agg(concat(part.quantity, ' × ', item.name,
    case when variant.name is not null then concat(' (', variant.name, ')') end), ', ' order by item.name, variant.name)
  from jsonb_to_recordset(parts) as part(menu_item_id uuid, variant_id uuid, quantity integer)
  join public.menu_items item on item.id = part.menu_item_id
  left join public.menu_item_variants variant on variant.id = part.variant_id;
$$;
revoke all on function public.wayne_bundle_summary(jsonb) from public, anon, authenticated;

do $$
declare entry regprocedure; definition text;
begin
  foreach entry in array array['public.hanafy_workspace_promotions(uuid)'::regprocedure, 'public.wayne_member_offers_for(uuid)'::regprocedure] loop
    definition := pg_get_functiondef(entry);
    definition := replace(definition, '''discount_value'', promotion.discount_value,',
      '''discount_value'', promotion.discount_value, ''bundle'', promotion.bundle_items is not null, ''bundle_summary'', public.wayne_bundle_summary(promotion.bundle_items),');
    execute definition;
  end loop;
end;
$$;

create or replace function public.wayne_shared_offer_reward(promotion public.promotions)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'offer_id', promotion.id, 'offer_code', promotion.code, 'code', promotion.code,
    'description', promotion.description, 'discount_type',
      case when promotion.bundle_items is not null then 'bundle' else promotion.discount_type end,
    'discount_value', promotion.discount_value,
    'discount_cents', case when promotion.discount_type = 'fixed' and promotion.bundle_items is null then promotion.discount_value end,
    'minimum_order_cents', promotion.minimum_order_cents, 'expires_at', promotion.ends_at
  );
$$;
