alter table public.menu_items
  add column special_pickup boolean not null default true,
  add column special_delivery boolean not null default false;

drop trigger menu_items_special_stays_pos_only on public.menu_items;
drop function public._wayne_special_stays_pos_only();

-- Keep the generic item editor, storefront visibility and special channels in sync.
create function public._wayne_apply_special_visibility()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.special then
    new.customer_visible := new.special_online and new.archived_at is null;
    new.pos_visible := (new.special_pickup or new.special_delivery) and new.archived_at is null;
  else
    new.special_source_item_id := null;
  end if;
  return new;
end;
$$;

create trigger menu_items_special_visibility before insert or update of special, special_pickup,
  special_delivery, special_online, customer_visible, pos_visible, archived_at, special_source_item_id
on public.menu_items for each row execute function public._wayne_apply_special_visibility();

create function public.wayne_save_special(target_item_id uuid, headline text, ends_on date,
  pickup boolean, delivery boolean, online boolean, sold_out boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target public.menu_items%rowtype;
  special_id uuid;
begin
  select * into target from public.menu_items where id = target_item_id and archived_at is null for update;
  if not found then
    raise exception 'That menu item could not be found.' using errcode = 'P0002';
  end if;
  if target.workspace_id is distinct from (public.hanafy_current_workspace_access()->>'workspace_id')::uuid
     or not public.wayne_has_permission(target.workspace_id, 'menu.manage') then
    raise exception 'Menu management permission required.' using errcode = '42501';
  end if;
  if pickup is null or delivery is null or online is null or not (pickup or delivery or online) then
    raise exception 'Choose at least one order channel.' using errcode = '22023';
  end if;
  if target.special then
    special_id := target.id;
  else
    special_id := (public.wayne_make_special(target.id, headline, ends_on)->>'id')::uuid;
  end if;
  update public.menu_items m set special_note = btrim(coalesce(headline, '')), special_ends_on = ends_on,
    special_pickup = pickup, special_delivery = delivery, special_online = online,
    sold_out = coalesce(wayne_save_special.sold_out, false), updated_at = now()
  where m.id = special_id;
  return jsonb_build_object('id', special_id, 'name', target.name, 'created', not target.special);
end;
$$;
revoke all on function public.wayne_save_special(uuid, text, date, boolean, boolean, boolean, boolean) from public, anon;
grant execute on function public.wayne_save_special(uuid, text, date, boolean, boolean, boolean, boolean) to authenticated;

create function public._wayne_special_current(item public.menu_items)
returns boolean language sql stable set search_path = '' as $$
  select item.special_ends_on is null or item.special_ends_on >= (now() at time zone public.wayne_store_zone())::date;
$$;

create function public._wayne_special_orderable(item public.menu_items, channel text)
returns boolean language sql stable set search_path = '' as $$
  select not item.special or (public._wayne_special_current(item) and case channel
    when 'pickup' then item.special_pickup
    when 'delivery' then item.special_delivery
    when 'online' then item.special_online
    else false end);
$$;

create function pg_temp.patch_special_function(fn regprocedure, old_text text, new_text text)
returns void language plpgsql as $$
declare definition text := pg_get_functiondef(fn);
begin
  if strpos(definition, old_text) = 0 then
    raise exception 'Special channel migration could not find expected SQL in %', fn;
  end if;
  execute replace(definition, old_text, new_text);
end;
$$;

select pg_temp.patch_special_function(coalesce(to_regprocedure('public.wayne_build_pos_menu()'), 'public.wayne_pos_menu()'::regprocedure),
  $old$'special_item', item.special,$old$,
  $new$'special_item', item.special, 'special_pickup', item.special_pickup, 'special_delivery', item.special_delivery,$new$);

select pg_temp.patch_special_function('public.hanafy_workspace_menu(uuid)',
  $old$and item.archived_at is null and not item.special$old$,
  $new$and item.archived_at is null and public._wayne_special_orderable(item, 'online')
      and (item.special_bundle is null or public.wayne_bundle_components_available(item.special_bundle, item.workspace_id))$new$);

select pg_temp.patch_special_function('public.hanafy_workspace_menu(uuid)',
  $old$'sold_out', item.sold_out,$old$,
  $new$'sold_out', item.sold_out, 'special', item.special, 'special_note', item.special_note, 'special_bundle', item.special_bundle,$new$);

select pg_temp.patch_special_function('public.hanafy_public_specials(text)',
  $old$and (item.special_ends_on is null or item.special_ends_on >= (now() at time zone public.wayne_store_zone())::date)$old$,
  $new$and public._wayne_special_current(item)
    and (item.special_bundle is null or public.wayne_bundle_components_available(item.special_bundle, item.workspace_id)) and exists (
    select 1 from public.menu_categories category where category.id = item.category_id
      and category.customer_visible and category.archived_at is null)$new$);

do $$
declare fn regprocedure;
begin
  foreach fn in array array['public.wayne_create_test_order(jsonb)'::regprocedure, 'public.wayne_create_pos_order(jsonb)'::regprocedure,
    'public.wayne_pos_insert_items(uuid,jsonb)'::regprocedure]
  loop
    perform pg_temp.patch_special_function(fn, 'and not item.sold_out', 'and not item.sold_out and public._wayne_special_orderable(item, ' ||
      case fn::oid
        when 'public.wayne_create_test_order(jsonb)'::regprocedure::oid then '''online'''
        when 'public.wayne_create_pos_order(jsonb)'::regprocedure::oid then 'fulfillment'
        else '(select o.fulfillment_type from public.orders o where o.id = target_order_id)'
      end || ')');
  end loop;

  -- Card checkout has its own copy of the online order writer.
  for fn in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f' and p.proname like 'wayne_create%order%'
      and p.proname <> 'wayne_create_test_order' and position('item.customer_visible and item.archived_at is null and not item.sold_out' in p.prosrc) > 0
  loop
    perform pg_temp.patch_special_function(fn, 'and not item.sold_out', 'and not item.sold_out and public._wayne_special_orderable(item, ''online'')');
  end loop;
end;
$$;

select pg_temp.patch_special_function('public.wayne_pos_change_fulfillment(uuid,jsonb)',
  $old$      if exists(select 1 from public.order_items i join public.menu_items m on m.id=i.menu_item_id
        where i.order_id=o.id and m.special) then
        raise exception 'Specials are pickup only. Remove the special before switching to delivery.' using errcode='22023';
      end if;
$old$, '');

select pg_temp.patch_special_function('public.wayne_pos_change_fulfillment(uuid,jsonb)',
  $old$    if exists(select 1 from public.order_discounts$old$,
  $new$    if requested <> o.fulfillment_type
      and exists(select 1 from public.order_items i join public.menu_items m on m.id=i.menu_item_id
        where i.order_id=o.id and m.special and not (o.source = 'online' and m.special_online) and not (case requested when 'delivery' then m.special_delivery else m.special_pickup end)) then
        raise exception 'Remove the special before switching to this order type.' using errcode='22023';
    end if;
    if exists(select 1 from public.order_discounts$new$);

-- Save bundle channels and stock alongside the recipe in the same transaction.
select pg_temp.patch_special_function('public.wayne_save_bundle_special(uuid,jsonb)',
  $old$  parts jsonb := payload -> 'components';$old$,
  $new$  pickup boolean := (payload ->> 'special_pickup')::boolean;
  delivery boolean := (payload ->> 'special_delivery')::boolean;
  online boolean := (payload ->> 'special_online')::boolean;
  stock boolean := (payload ->> 'sold_out')::boolean;
  parts jsonb := payload -> 'components';$new$);

select pg_temp.patch_special_function('public.wayne_save_bundle_special(uuid,jsonb)',
  $old$  if char_length(name_value) not between$old$,
  $new$  if payload ? 'special_pickup' and not coalesce(pickup or delivery or online, false) then
    raise exception 'Choose at least one order channel.' using errcode = '22023';
  end if;
  if char_length(name_value) not between$new$);

select pg_temp.patch_special_function('public.wayne_save_bundle_special(uuid,jsonb)',
  $old$      kitchen_route, special, special_ends_on, special_bundle, customer_visible)
    values (workspace, component_category, name_value, description_value, price,
      component_route, true, ends_on, bundle, false)$old$,
  $new$      kitchen_route, special, special_ends_on, special_bundle, special_pickup, special_delivery, special_online, sold_out)
    values (workspace, component_category, name_value, description_value, price,
      component_route, true, ends_on, bundle, coalesce(pickup, true), coalesce(delivery, false),
      coalesce(online, false), coalesce(stock, false))$new$);

select pg_temp.patch_special_function('public.wayne_save_bundle_special(uuid,jsonb)',
  $old$      updated_at = now()
    where id = target_id;$old$,
  $new$      special_pickup = coalesce(pickup, target.special_pickup),
      special_delivery = coalesce(delivery, target.special_delivery), special_online = coalesce(online, target.special_online),
      sold_out = coalesce(stock, target.sold_out), updated_at = now()
    where id = target_id;$new$);

select pg_temp.patch_special_function('public.wayne_snapshot_bundle_components()',
  $old$target_order.source not in ('pos', 'phone')
    or target_order.fulfillment_type <> 'pickup'$old$,
  $new$not (public._wayne_special_orderable(item, target_order.fulfillment_type)
    or (target_order.source = 'online' and public._wayne_special_orderable(item, 'online')))$new$);

select pg_temp.patch_special_function('public.wayne_snapshot_bundle_components()',
  $old$Bundle specials are for POS and phone pickup orders only$old$,
  $new$This bundle special is unavailable for this order channel$new$);

select pg_temp.patch_special_function('public.wayne_snapshot_bundle_components()',
  $old$item.archived_at is not null or not item.pos_visible or item.sold_out$old$,
  $new$item.archived_at is not null or item.sold_out$new$);

-- Relink retired variants only when the same item has exactly one active
-- size with the same name. Preserve the recipe, price and stock decisions.
with repaired as (
  select special.id, jsonb_agg(
    case when replacement.id is null then part.value
      else jsonb_set(part.value, '{variant_id}', to_jsonb(replacement.id)) end order by part.ordinality
  ) as bundle
  from public.menu_items special
  cross join lateral jsonb_array_elements(special.special_bundle) with ordinality as part(value, ordinality)
  left join public.menu_item_variants retired on retired.id = (part.value ->> 'variant_id')::uuid
    and retired.menu_item_id = (part.value ->> 'menu_item_id')::uuid
    and (not retired.active or retired.archived_at is not null)
  left join lateral (
    select (array_agg(v.id))[1] as id
    from public.menu_item_variants v
    where v.menu_item_id = retired.menu_item_id and v.workspace_id = special.workspace_id
      and v.active and v.archived_at is null and lower(btrim(v.name)) = lower(btrim(retired.name))
    having count(*) = 1
  ) replacement on true
  where special.special and special.archived_at is null
  group by special.id
  having bool_or(replacement.id is not null)
)
update public.menu_items special set special_bundle = repaired.bundle, updated_at = now()
from repaired where special.id = repaired.id;

-- Previous snapshots predate the channel fields and stock repair.
do $$
begin
  if to_regclass('public.pos_menu_snapshot') is not null then
    perform pg_advisory_xact_lock(1800610, 1);
    delete from public.pos_menu_snapshot where id = true;
  end if;
end;
$$;
