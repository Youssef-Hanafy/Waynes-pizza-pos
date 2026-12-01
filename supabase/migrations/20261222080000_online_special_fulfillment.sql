alter table public.menu_items
  add column special_online_pickup boolean not null default false,
  add column special_online_delivery boolean not null default false;

-- The previous Online option offered both types of online order.
update public.menu_items
set special_online_pickup = true, special_online_delivery = true
where special and special_online;

create or replace function public._wayne_apply_special_visibility()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.special then
    -- Keep previous admin builds and callers of the original RPC compatible.
    if tg_op = 'INSERT' then
      if new.special_online and not (new.special_online_pickup or new.special_online_delivery) then
        new.special_online_pickup := true;
        new.special_online_delivery := true;
      end if;
    elsif new.special_online is distinct from old.special_online
      and new.special_online_pickup = old.special_online_pickup
      and new.special_online_delivery = old.special_online_delivery then
      new.special_online_pickup := new.special_online;
      new.special_online_delivery := new.special_online;
    end if;
    new.special_online := new.special_online_pickup or new.special_online_delivery;
    new.customer_visible := new.special_online and new.archived_at is null;
    new.pos_visible := (new.special_pickup or new.special_delivery) and new.archived_at is null;
  else
    new.special_source_item_id := null;
  end if;
  return new;
end;
$$;

drop trigger menu_items_special_visibility on public.menu_items;
create trigger menu_items_special_visibility before insert or update of special, special_pickup, special_delivery,
  special_online, special_online_pickup, special_online_delivery, customer_visible, pos_visible, archived_at, special_source_item_id
on public.menu_items for each row execute function public._wayne_apply_special_visibility();

create function public.wayne_save_special(target_item_id uuid, headline text, ends_on date,
  pickup boolean, delivery boolean, online_pickup boolean, online_delivery boolean, sold_out boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  result jsonb;
begin
  if online_pickup is null or online_delivery is null then
    raise exception 'Choose the online order channels.' using errcode = '22023';
  end if;
  -- Reuse the permission checks, locking and single-item copy in the original RPC.
  result := public.wayne_save_special(target_item_id, headline, ends_on, pickup, delivery, online_pickup or online_delivery, sold_out);
  update public.menu_items m set special_online_pickup = online_pickup, special_online_delivery = online_delivery
  where m.id = (result ->> 'id')::uuid
    and (m.special_online_pickup, m.special_online_delivery) is distinct from (online_pickup, online_delivery);
  return result;
end;
$$;
revoke all on function public.wayne_save_special(uuid, text, date, boolean, boolean, boolean, boolean, boolean) from public, anon;
grant execute on function public.wayne_save_special(uuid, text, date, boolean, boolean, boolean, boolean, boolean) to authenticated;

create or replace function public._wayne_special_orderable(item public.menu_items, channel text)
returns boolean language sql stable set search_path = '' as $$
  select not item.special or (public._wayne_special_current(item) and case channel
    when 'pickup' then item.special_pickup
    when 'delivery' then item.special_delivery
    when 'online' then item.special_online
    when 'online_pickup' then item.special_online_pickup
    when 'online_delivery' then item.special_online_delivery
    else false end);
$$;

create function pg_temp.patch_online_special(fn regprocedure, old_text text, new_text text)
returns void language plpgsql as $$
declare definition text := pg_get_functiondef(fn);
begin
  if strpos(definition, old_text) = 0 then
    raise exception 'The online special migration could not find expected SQL in %', fn;
  end if;
  execute replace(definition, old_text, new_text);
end;
$$;

select pg_temp.patch_online_special('public.wayne_save_bundle_special(uuid,jsonb)',
  $old$  online boolean := (payload ->> 'special_online')::boolean;$old$,
  $new$  online boolean := (payload ->> 'special_online')::boolean;
  online_pickup boolean := (payload ->> 'special_online_pickup')::boolean;
  online_delivery boolean := (payload ->> 'special_online_delivery')::boolean;$new$);

select pg_temp.patch_online_special('public.wayne_save_bundle_special(uuid,jsonb)',
  $old$not coalesce(pickup or delivery or online, false)$old$,
  $new$not (coalesce(pickup, false) or coalesce(delivery, false) or coalesce(online_pickup, online, false) or coalesce(online_delivery, online, false))$new$);

select pg_temp.patch_online_special('public.wayne_save_bundle_special(uuid,jsonb)',
  $old$special_pickup, special_delivery, special_online, sold_out)$old$,
  $new$special_pickup, special_delivery, special_online_pickup, special_online_delivery, sold_out)$new$);

select pg_temp.patch_online_special('public.wayne_save_bundle_special(uuid,jsonb)',
  $old$coalesce(online, false), coalesce(stock, false))$old$,
  $new$coalesce(online_pickup, online, false), coalesce(online_delivery, online, false), coalesce(stock, false))$new$);

select pg_temp.patch_online_special('public.wayne_save_bundle_special(uuid,jsonb)',
  $old$special_delivery = coalesce(delivery, target.special_delivery), special_online = coalesce(online, target.special_online),$old$,
  $new$special_delivery = coalesce(delivery, target.special_delivery),
      special_online_pickup = coalesce(online_pickup, online, target.special_online_pickup),
      special_online_delivery = coalesce(online_delivery, online, target.special_online_delivery),$new$);

select pg_temp.patch_online_special('public.hanafy_workspace_menu(uuid)',
  $old$'special_note', item.special_note,$old$,
  $new$'special_note', item.special_note, 'special_online_pickup', item.special_online_pickup,
      'special_online_delivery', item.special_online_delivery,$new$);

select pg_temp.patch_online_special('public.hanafy_public_specials(text)',
  $old$'ends_on', item.special_ends_on$old$,
  $new$'ends_on', item.special_ends_on, 'online_pickup', item.special_online_pickup, 'online_delivery', item.special_online_delivery$new$);

do $$
declare fn regprocedure;
begin
  for fn in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f' and p.proname like 'wayne_create%order%'
      and strpos(p.prosrc, 'public._wayne_special_orderable(item, ''online'')') > 0
  loop
    perform pg_temp.patch_online_special(fn,
      $old$public._wayne_special_orderable(item, 'online')$old$,
      $new$public._wayne_special_orderable(item, 'online_' || fulfillment)$new$);
  end loop;
  if strpos(pg_get_functiondef('public.wayne_create_test_order(jsonb)'::regprocedure), $marker$'online_' || fulfillment$marker$) = 0 then
    raise exception 'Online order validation was not updated';
  end if;
end;
$$;

select pg_temp.patch_online_special('public.wayne_snapshot_bundle_components()',
  $old$public._wayne_special_orderable(item, 'online')$old$,
  $new$public._wayne_special_orderable(item, 'online_' || target_order.fulfillment_type)$new$);

select pg_temp.patch_online_special('public.wayne_pos_change_fulfillment(uuid,jsonb)',
  $old$not (o.source = 'online' and m.special_online) and not (case requested when 'delivery' then m.special_delivery else m.special_pickup end)$old$,
  $new$(case when o.source = 'online' and m.special_online then
          not (case requested when 'delivery' then m.special_online_delivery else m.special_online_pickup end)
        else not (case requested when 'delivery' then m.special_delivery else m.special_pickup end) end)$new$);
