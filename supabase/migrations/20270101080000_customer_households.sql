-- Keep household attribution on each order so a later move leaves history at its original address.
alter table public.orders add column household_key text;
alter table public.customers add column household_address_reset_at timestamptz;
alter table public.promotion_deliveries add column household_key text;

create function public.wayne_household_key(address jsonb)
returns text language sql immutable strict set search_path = '' as $$
  with parts as (
    select btrim(regexp_replace(lower(address ->> 'address1'), '[^[:alnum:]#]+', ' ', 'g')) street,
      btrim(regexp_replace(lower(address ->> 'address2'), '[^[:alnum:]#]+', ' ', 'g')) unit,
      regexp_replace(lower(address ->> 'city'), '[^[:alnum:]]', '', 'g') city,
      regexp_replace(lower(address ->> 'state'), '[^[:alnum:]]', '', 'g') state,
      left(btrim(address ->> 'postal_code'), 5) zip
  ), split as (
    select regexp_replace(street, '[ ]*(#| (apt|unit|suite|ste|apartment) +)[[:alnum:] -]+$', '') street,
      coalesce(nullif(unit, ''), substring(street from '[ ]*(?:#| (?:apt|unit|suite|ste|apartment) +)([[:alnum:] -]+)$'), '') unit,
      city, state, zip from parts
  )
  select case when street <> '' and city <> '' and state <> '' and zip ~ '^[0-9]{5}$' then
    md5(jsonb_build_array(
      (select string_agg(case
        when token = 'street' then 'st' when token = 'avenue' then 'ave' when token = 'road' then 'rd'
        when token = 'drive' then 'dr' when token = 'court' then 'ct' when token = 'lane' then 'ln'
        when token = 'place' then 'pl' when token = 'boulevard' then 'blvd' when token = 'terrace' then 'ter'
        when ordinality = 2 and street ~ '^[0-9]+[a-z]? [a-z]+ [a-z0-9]+ .+' then
          case token when 'north' then 'n' when 'south' then 's' when 'east' then 'e' when 'west' then 'w' else token end
        else token end, ' ' order by ordinality)
       from regexp_split_to_table(street, ' +') with ordinality tokens(token, ordinality)),
      regexp_replace(regexp_replace(unit, '^(apt|apartment|unit|suite|ste)\s+', ''), '[^[:alnum:]]', '', 'g'),
      city, case state when 'massachusetts' then 'ma' else state end, zip)::text)
  end from split;
$$;

create index orders_household_delivery_history_idx on public.orders (workspace_id, customer_id, placed_at desc, id desc)
  where delivery_address_snapshot is not null and placed_at is not null
    and status not in ('draft','payment_pending','cancelled') and not is_test;
create index orders_household_activity_idx on public.orders (workspace_id, household_key, placed_at desc)
  where household_key is not null and placed_at is not null
    and status not in ('draft','payment_pending','cancelled') and not is_test;

create function public.wayne_current_household_address(target_customer_id uuid, reference_at timestamptz default now(), excluded_order_id uuid default null)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select o.delivery_address_snapshot from public.orders o
      where o.workspace_id = c.workspace_id and o.customer_id = c.id
        and o.delivery_address_snapshot is not null and o.placed_at <= reference_at
        and (c.household_address_reset_at is null or c.household_address_reset_at > reference_at
          or o.placed_at > c.household_address_reset_at)
        and o.id is distinct from excluded_order_id and not o.is_test
        and o.status not in ('draft','payment_pending','cancelled')
        and public.wayne_household_key(o.delivery_address_snapshot) is not null
      order by o.placed_at desc, o.id desc limit 1),
    (select to_jsonb(a) - 'delivery_instructions' from public.customer_addresses a
      where a.customer_id = c.id and a.workspace_id = c.workspace_id and a.updated_at <= reference_at
        and public.wayne_household_key(to_jsonb(a)) is not null
      order by a.is_default desc, a.updated_at desc, a.id limit 1))
  from public.customers c where c.id = target_customer_id and c.removed_at is null;
$$;

-- For older pickups, use the address known at the time, when one is available.
-- Backfill before enabling the attribution trigger and leave order timestamps alone.
alter table public.orders disable trigger orders_set_updated_at;
with attribution as materialized (
  select o.id, coalesce(public.wayne_household_key(o.delivery_address_snapshot),
    case when o.fulfillment_type = 'pickup' then
      public.wayne_household_key(public.wayne_current_household_address(o.customer_id, o.placed_at, o.id))
    end) key
  from public.orders o where not o.is_test and o.placed_at is not null
)
update public.orders o set household_key = attribution.key
from attribution where o.id = attribution.id and attribution.key is not null;
alter table public.orders enable trigger orders_set_updated_at;

create function public.wayne_attribute_order_household()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.is_test or new.placed_at is null then
    new.household_key := null;
  elsif tg_op = 'INSERT' or old.placed_at is null
    or old.customer_id is distinct from new.customer_id
    or old.is_test is distinct from new.is_test
    or old.status in ('draft','payment_pending') and new.status not in ('draft','payment_pending')
    or old.fulfillment_type is distinct from new.fulfillment_type
    or public.wayne_household_key(old.delivery_address_snapshot) is distinct from public.wayne_household_key(new.delivery_address_snapshot) then
    new.household_key := case when new.fulfillment_type = 'delivery' then public.wayne_household_key(new.delivery_address_snapshot)
      when new.customer_id is not null then public.wayne_household_key(public.wayne_current_household_address(new.customer_id, now(), new.id)) end;
  end if;
  return new;
end;
$$;
-- Run after legacy tenant defaults have been filled.
create trigger zz_orders_attribute_household before insert or update of customer_id, placed_at, status, is_test, fulfillment_type, delivery_address_snapshot
on public.orders for each row execute function public.wayne_attribute_order_household();

create function public.wayne_household_metrics(target_customer_id uuid, reference_at timestamptz default now())
returns jsonb language sql stable security definer set search_path = '' as $$
  with household as (
    select c.workspace_id, public.wayne_current_household_address(c.id, reference_at) address
    from public.customers c where c.id = target_customer_id and c.removed_at is null
  ), identified as (
    select household.*, public.wayne_household_key(address) key from household
  )
  select jsonb_build_object(
    'key', h.key, 'address', jsonb_build_object('address1', h.address ->> 'address1',
      'address2', coalesce(h.address ->> 'address2', ''), 'city', h.address ->> 'city',
      'state', h.address ->> 'state', 'postal_code', h.address ->> 'postal_code'),
    'order_count', m.order_count, 'first_order_at', m.first_order_at, 'last_order_at', m.last_order_at,
    'lifetime_spend_cents', m.spend, 'average_order_value_cents', coalesce(round(m.spend::numeric / nullif(m.order_count, 0)), 0),
    'orders_last_30_days', m.recent, 'days_since_last_order', floor(extract(epoch from reference_at - m.last_order_at) / 86400))
  from identified h cross join lateral (
    select count(*) order_count, min(o.placed_at) first_order_at, max(o.placed_at) last_order_at,
      count(*) filter (where o.placed_at >= reference_at - interval '30 days') recent,
      greatest(coalesce(sum(o.total_cents - coalesce((select sum(r.amount_cents) from public.refunds r
        where r.order_id = o.id and r.created_at <= reference_at), 0)), 0), 0) spend
    from public.orders o
    where o.workspace_id = h.workspace_id and o.household_key is not null and o.household_key = h.key
      and o.placed_at <= reference_at and o.status not in ('draft','payment_pending','cancelled') and not o.is_test
  ) m where h.key is not null;
$$;

create function public.wayne_apply_pos_address_changes(target_customer_id uuid, changes jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  change jsonb;
  replacement jsonb;
  saved public.customer_addresses%rowtype;
  current_key text := public.wayne_household_key(public.wayne_current_household_address(target_customer_id));
  preferred_id uuid;
  reset_household boolean := false;
begin
  for change in select value from jsonb_array_elements(changes) loop
    select * into saved from public.customer_addresses where id = (change ->> 'id')::uuid
      and customer_id = target_customer_id for update;
    if not found or saved.updated_at is distinct from (change ->> 'updated_at')::timestamptz then
      raise exception 'A saved address changed. Reopen the customer and try again.' using errcode = 'PT409';
    end if;

    replacement := change -> 'address';
    if replacement is null then
      raise exception 'A complete delivery address or removal is required' using errcode = '22023';
    end if;
    if replacement = 'null'::jsonb then
      delete from public.customer_addresses where id = saved.id;
    else
      if public.wayne_household_key(replacement) is null then
        raise exception 'A complete delivery address is required' using errcode = '22023';
      end if;
      update public.customer_addresses set address1 = left(btrim(replacement ->> 'address1'), 200),
        address2 = left(btrim(coalesce(replacement ->> 'address2', '')), 200),
        city = left(btrim(replacement ->> 'city'), 120), state = upper(left(btrim(replacement ->> 'state'), 80)),
        postal_code = left(btrim(replacement ->> 'postal_code'), 20),
        delivery_instructions = left(btrim(coalesce(replacement ->> 'delivery_instructions', '')), 1000),
        latitude = case when public.wayne_household_key(to_jsonb(saved)) = public.wayne_household_key(replacement) then saved.latitude end,
        longitude = case when public.wayne_household_key(to_jsonb(saved)) = public.wayne_household_key(replacement) then saved.longitude end
      where id = saved.id;
    end if;
    if current_key = public.wayne_household_key(to_jsonb(saved))
      and current_key is distinct from public.wayne_household_key(replacement) then
      reset_household := true;
      if replacement <> 'null'::jsonb then preferred_id := saved.id; end if;
    end if;
  end loop;

  if preferred_id is not null then
    update public.customer_addresses set is_default = (id = preferred_id)
    where customer_id = target_customer_id and is_default is distinct from (id = preferred_id);
  elsif not exists (select 1 from public.customer_addresses where customer_id = target_customer_id and is_default) then
    update public.customer_addresses set is_default = true where id = (
      select id from public.customer_addresses where customer_id = target_customer_id order by updated_at desc, id limit 1);
  end if;
  if reset_household then
    update public.customers set household_address_reset_at = now() where id = target_customer_id;
  end if;
end;
$$;

revoke all on function public.wayne_household_key(jsonb), public.wayne_current_household_address(uuid,timestamptz,uuid),
  public.wayne_attribute_order_household(), public.wayne_household_metrics(uuid,timestamptz),
  public.wayne_apply_pos_address_changes(uuid,jsonb) from public, anon, authenticated;

create function pg_temp.patch_household_function(target regprocedure, previous text, replacement text)
returns void language plpgsql as $$
declare definition text := pg_get_functiondef(target);
begin
  if strpos(definition, previous) = 0 then raise exception 'Household patch did not match %', target; end if;
  execute replace(definition, previous, replacement);
end;
$$;

select pg_temp.patch_household_function('public.wayne_pos_customer_json(uuid)',
  $old$'notes', customer.notes,$old$,
  $new$'notes', customer.notes, 'household', public.wayne_household_metrics(customer.id),$new$);
select pg_temp.patch_household_function('public.wayne_pos_customer_search(text)',
  $old$or customer.id::text = normalized_search$old$,
  $new$or (char_length(normalized_search) >= 3 and public.wayne_current_household_address(customer.id) ->> 'address1' ilike '%' || normalized_search || '%')
             or customer.id::text = normalized_search$new$);
select pg_temp.patch_household_function('public.wayne_pos_customer_search(text)',
  $old$where customer.removed_at is null$old$,
  $new$where customer.removed_at is null and customer.workspace_id = public.hanafy_legacy_workspace_id()$new$);
select pg_temp.patch_household_function('public.wayne_pos_save_customer(jsonb)',
  $old$where id = target_id and removed_at is null$old$,
  $new$where id = target_id and removed_at is null and workspace_id = public.hanafy_legacy_workspace_id()$new$);
select pg_temp.patch_household_function('public.wayne_pos_save_customer(jsonb)',
  $old$from public.customers where phone_normalized = phone_value;$old$,
  $new$from public.customers where phone_normalized = phone_value and workspace_id = public.hanafy_legacy_workspace_id();$new$);
select pg_temp.patch_household_function('public.wayne_pos_save_customer(jsonb)',
  $old$  return public.wayne_pos_customer_json(target_id);$old$,
  $new$  if jsonb_typeof(payload -> 'address_changes') = 'array' and jsonb_array_length(payload -> 'address_changes') > 0 then
    perform public.wayne_apply_pos_address_changes(target_id, payload -> 'address_changes');
  end if;
  if payload ? 'address' or (jsonb_typeof(payload -> 'address_changes') = 'array' and jsonb_array_length(payload -> 'address_changes') > 0) then
    perform public.wayne_apply_customer_segments(target_id);
    perform public.wayne_enqueue_hanafy_event('customer.updated', public.wayne_customer_hanafy_properties(target_id), now());
  end if;
  return public.wayne_pos_customer_json(target_id);$new$);

-- Leave inactivity unknown until an address can identify the household.
create function public.wayne_retention_metrics(target_customer_id uuid, reference_at timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(
    public.wayne_household_metrics(c.id, reference_at) - 'address',
    jsonb_build_object('order_count', c.order_count, 'lifetime_spend_cents', c.lifetime_spend_cents,
      'average_order_value_cents', c.average_order_value_cents,
      'orders_last_30_days', (select count(*) from public.orders o where o.customer_id = c.id
        and o.workspace_id = c.workspace_id and o.placed_at between reference_at - interval '30 days' and reference_at
        and o.status not in ('draft','payment_pending','cancelled') and not o.is_test),
      'days_since_last_order', null::numeric))
    || jsonb_build_object('sms_marketing_opt_in', c.sms_marketing_opt_in, 'email_marketing_opt_in', c.email_marketing_opt_in)
  from public.customers c where c.id = target_customer_id and c.removed_at is null;
$$;

create function public.wayne_segment_matches_metrics(rules jsonb, metrics jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select metrics is not null and not exists (
    select 1 from jsonb_array_elements(rules -> 'all') condition
    cross join lateral (select metrics ->> (condition ->> 'field') actual, condition ->> 'value' expected) v
    where (case
      when condition ->> 'field' in ('sms_marketing_opt_in','email_marketing_opt_in') then
        case condition ->> 'operator' when '=' then v.actual::boolean = v.expected::boolean
          when '!=' then v.actual::boolean <> v.expected::boolean end
      else case condition ->> 'operator'
        when '=' then v.actual::numeric = v.expected::numeric when '!=' then v.actual::numeric <> v.expected::numeric
        when '>=' then v.actual::numeric >= v.expected::numeric when '<=' then v.actual::numeric <= v.expected::numeric
      end
    end) is not true);
$$;

-- Check the live rule when a queued inactivity action is about to leave the POS.
create function public.wayne_inactivity_segment_current(target_customer_id uuid, target_segment_id uuid, expected_household_key text default null)
returns boolean language sql stable security definer set search_path = '' as $$
  select not exists (
    select 1 from public.customer_segments s where s.id = target_segment_id
      and s.rules_json -> 'all' @> '[{"field":"days_since_last_order"}]'::jsonb
      and (not s.active or not public.wayne_segment_matches_metrics(s.rules_json, m.metrics)
        or (expected_household_key is not null and expected_household_key is distinct from m.metrics ->> 'key'))
  )
  from (select public.wayne_retention_metrics(target_customer_id, now()) metrics) m;
$$;

revoke all on function public.wayne_retention_metrics(uuid,timestamptz), public.wayne_segment_matches_metrics(jsonb,jsonb),
  public.wayne_inactivity_segment_current(uuid,uuid,text) from public, anon, authenticated;

create or replace function public.wayne_apply_customer_segments(target_customer_id uuid, evaluated_at_value timestamptz default now())
returns void language plpgsql security definer set search_path = '' as $$
declare customer_row public.customers%rowtype; segment_row public.customer_segments%rowtype; metrics jsonb; matches boolean; active_membership_id uuid;
begin
  select * into customer_row from public.customers where id = target_customer_id for update;
  if not found or customer_row.removed_at is not null then return; end if;
  metrics := public.wayne_retention_metrics(customer_row.id, evaluated_at_value);
  for segment_row in select * from public.customer_segments where workspace_id = customer_row.workspace_id order by sort_order, id loop
    matches := segment_row.active and public.wayne_segment_matches_metrics(segment_row.rules_json, metrics);
    active_membership_id := null;
    select id into active_membership_id from public.customer_segment_memberships where customer_id = customer_row.id and segment_id = segment_row.id and active for update;
    if matches and active_membership_id is null then insert into public.customer_segment_memberships(customer_id,segment_id,entered_at,evaluated_at) values(target_customer_id,segment_row.id,evaluated_at_value,evaluated_at_value); insert into public.customer_events(customer_id,segment_id,event_type,occurred_at,metadata) values(target_customer_id,segment_row.id,'customer.segment.entered',evaluated_at_value,jsonb_build_object('segment_name',segment_row.name,'metrics',metrics));
    elsif not matches and active_membership_id is not null then update public.customer_segment_memberships set active=false,exited_at=evaluated_at_value,evaluated_at=evaluated_at_value where id=active_membership_id; insert into public.customer_events(customer_id,segment_id,event_type,occurred_at,metadata) values(target_customer_id,segment_row.id,'customer.segment.exited',evaluated_at_value,jsonb_build_object('segment_name',segment_row.name,'metrics',metrics));
    end if;
  end loop;
end;
$$;

create or replace function public.wayne_run_scheduled_inactivity_evaluator(reference_at timestamptz default now())
returns integer language plpgsql security definer set search_path = '' as $$
declare customer_id uuid; run_id uuid; count_value integer := 0;
begin
  insert into public.customer_segment_evaluation_runs(status) values ('running') returning id into run_id;
  begin
    for customer_id in select id from public.customers where removed_at is null loop perform public.wayne_apply_customer_segments(customer_id,reference_at); count_value := count_value + 1; end loop;
    update public.customer_segment_evaluation_runs set status='succeeded',completed_at=now(),customers_evaluated=count_value where id=run_id;
    return count_value;
  exception when others then
    update public.customer_segment_evaluation_runs set status='failed',completed_at=now(),customers_evaluated=count_value,error_message=sqlerrm where id=run_id;
    -- Do not re-raise here: a re-raised exception rolls back this log update.
    -- The durable failed row is the scheduler's alert signal.
    return null;
  end;
end;
$$;

create or replace function public.wayne_customer_hanafy_properties(target_customer_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'customer_id', c.id, 'first_name', c.first_name, 'last_name', c.last_name,
    'phone', c.phone_normalized, 'email', c.email_normalized,
    'sms_marketing_opt_in', c.sms_marketing_opt_in, 'email_marketing_opt_in', c.email_marketing_opt_in,
    'order_count', c.order_count, 'lifetime_spend_cents', c.lifetime_spend_cents,
    'average_order_value_cents', c.average_order_value_cents,
    'customer_last_order_at', c.last_order_at,
    'last_order_at', h.metrics -> 'last_order_at',
    'household', h.metrics - 'address',
    'segments', coalesce((select jsonb_agg(jsonb_build_object(
      'segment_id', s.id, 'name', s.name, 'entered_at', m.entered_at, 'exited_at', m.exited_at, 'active', m.active) order by s.name)
      from public.customer_segment_memberships m join public.customer_segments s on s.id = m.segment_id
      where m.customer_id = c.id and m.active and public.wayne_inactivity_segment_current(c.id, s.id)), '[]'::jsonb))
  from public.customers c
  cross join lateral (select public.wayne_household_metrics(c.id) metrics) h
  where c.id = target_customer_id;
$$;

create or replace function public.wayne_offer_audience(offer_id uuid)
returns setof uuid language sql stable security definer set search_path = '' as $$
  select customer.id
  from public.customers customer
  join public.promotions offer on offer.id = offer_id
  where offer.workspace_id = public.hanafy_legacy_workspace_id()
    and customer.workspace_id = offer.workspace_id
    and customer.removed_at is null
    and public.wayne_inactivity_segment_current(customer.id, offer.audience_segment_id)
    and customer.sms_marketing_opt_in
    and customer.phone_normalized is not null
    and (offer.audience_segment_id is null or exists (
      select 1 from public.customer_segment_memberships membership
      join public.customer_segments segment on segment.id = membership.segment_id
        and segment.workspace_id = offer.workspace_id and segment.active
      where membership.customer_id = customer.id and membership.segment_id = offer.audience_segment_id and membership.active));
$$;

-- Preserve once-per-household delivery for older inactivity offers where
-- the address at send time is known.
update public.promotion_deliveries delivered
set household_key = public.wayne_household_key(public.wayne_current_household_address(delivered.customer_id, delivered.created_at))
from public.promotions offer
join public.customer_segments segment on segment.id = offer.audience_segment_id and segment.workspace_id = offer.workspace_id
where offer.id = delivered.promotion_id and segment.rules_json -> 'all' @> '[{"field":"days_since_last_order"}]'::jsonb;
create index promotion_deliveries_household_idx on public.promotion_deliveries (promotion_id, household_key) where household_key is not null;

create or replace function public.wayne_queue_offer_text_once(target_customer_id uuid, offer_id uuid, code_id uuid default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  offer public.promotions%rowtype;
  event_id_value uuid;
  event_type_value text;
  household_key_value text;
begin
  select * into offer from public.promotions where id = offer_id
    and workspace_id = public.hanafy_legacy_workspace_id() and parent_promotion_id is null for update;
  if not found or offer.code_mode <> 'public' or not offer.active or offer.archived_at is not null
     or (offer.starts_at is not null and offer.starts_at > now())
     or (offer.ends_at is not null and offer.ends_at <= now())
     or (offer.total_usage_limit is not null and offer.uses_count >= offer.total_usage_limit) then return false; end if;
  if exists (select 1 from public.customer_segments s where s.id = offer.audience_segment_id
    and s.rules_json -> 'all' @> '[{"field":"days_since_last_order"}]'::jsonb) then
    household_key_value := public.wayne_household_key(public.wayne_current_household_address(target_customer_id));
  end if;
  if not exists (select 1 from public.wayne_offer_audience(offer_id) member where member = target_customer_id)
     or exists (select 1 from public.promotion_deliveries
       where promotion_id = offer_id and channel = 'sms' and (customer_id = target_customer_id or household_key = household_key_value)) then return false; end if;

  event_type_value := case when offer.delivery = 'segment_entered'
     then 'customer.offer.' || offer.crm_event_name else 'customer.offers.published' end;
  if event_type_value is null then return false; end if;
  event_id_value := public.wayne_enqueue_hanafy_event(
    event_type_value,
    coalesce(public.wayne_customer_hanafy_properties(target_customer_id), '{}'::jsonb)
      || jsonb_build_object('qualified_household_key', household_key_value, 'reward', public.wayne_shared_offer_reward(offer) ||
        jsonb_build_object('kind', 'shared_offer', 'link_key', public.wayne_customer_offer_link_key(target_customer_id))),
    now()
  );
  if event_id_value is null then return false; end if;
  insert into public.promotion_deliveries(promotion_id, customer_id, channel, event_id, household_key)
    values (offer_id, target_customer_id, 'sms', event_id_value, household_key_value);
  update public.promotions set texts_queued = texts_queued + 1 where id = offer_id;
  update public.customers set last_offers_texted_at = now() where id = target_customer_id;
  return true;
end;
$$;

-- Marketing jobs may wait before dispatch. Recheck inactivity against live household activity.
create function public.wayne_inactivity_event_current(event_data jsonb, kind text, target_workspace_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select not exists (
    select 1 from public.customers c
    join public.customer_segments s on s.workspace_id = c.workspace_id and (
      (kind = 'customer.segment.entered' and s.id::text = event_data ->> 'segment_id')
      or (kind <> 'customer.offer.redeemed' and (kind like 'customer.offer.%' or kind = 'customer.offers.published')
        and exists (select 1 from public.promotions p where p.id::text = event_data #>> '{reward,offer_id}'
          and p.workspace_id = c.workspace_id and p.audience_segment_id = s.id)))
    where c.workspace_id = target_workspace_id and c.id::text = event_data ->> 'customer_id'
      and not public.wayne_inactivity_segment_current(c.id, s.id,
        coalesce(event_data #>> '{event_metadata,metrics,key}', event_data ->> 'qualified_household_key', event_data #>> '{household,key}'))
  );
$$;

create function public.wayne_automation_inactivity_current(target_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select not exists (
    select 1 from public.automation_runs r
    join public.automation_versions v on v.id = r.version_id and v.workspace_id = r.workspace_id
    join public.domain_events e on e.event_id = r.event_id and e.workspace_id = r.workspace_id
    where r.id = target_run_id and (
      not public.wayne_inactivity_event_current(e.data, e.event_type, e.workspace_id)
      or exists (select 1 from jsonb_array_elements(v.conditions) condition
        where condition ->> 'field' = 'days_since_last_order'
          and (public.hanafy_automation_check(r.workspace_id, r.customer_id, condition) ->> 'passed')::boolean is not true)
    )
  );
$$;

revoke all on function public.wayne_inactivity_event_current(jsonb,text,uuid),
  public.wayne_automation_inactivity_current(uuid) from public, anon, authenticated;

select pg_temp.patch_household_function('public.hanafy_automation_check(uuid,uuid,jsonb)',
  $old$  actual numeric;$old$,
  $new$  metrics jsonb;
  actual numeric;$new$);
select pg_temp.patch_household_function('public.hanafy_automation_check(uuid,uuid,jsonb)',
  $old$    actual := case field
      when 'order_count' then customer_row.order_count
      when 'lifetime_spend_cents' then customer_row.lifetime_spend_cents
      when 'days_since_last_order' then case when customer_row.last_order_at is null then null else floor(extract(epoch from now() - customer_row.last_order_at) / 86400) end
    end;$old$,
  $new$    metrics := public.wayne_retention_metrics(customer_row.id, now());
    actual := (metrics ->> field)::numeric;$new$);
select pg_temp.patch_household_function('public.hanafy_automation_check(uuid,uuid,jsonb)',
  $old$and member.segment_id::text = expected))::text;$old$,
  $new$and member.segment_id::text = expected
        and public.wayne_inactivity_segment_current(target_customer_id, member.segment_id)))::text;$new$);
select pg_temp.patch_household_function('public.hanafy_automation_execute(uuid)',
  $old$  context := public.hanafy_event_message_context(run.event_id);$old$,
  $new$  if not public.wayne_automation_inactivity_current(run.id) then
    update public.automation_runs set status = 'skipped', finished_at = now(), outcome = 'Household inactivity rule no longer matches' where id = run.id;
    return 'skipped';
  end if;
  context := public.hanafy_event_message_context(run.event_id);$new$);
-- Campaign audiences sourced from inactivity segments use one eligible contact per address.
create or replace function public.hanafy_campaign_audience_rows(target_campaign_id uuid)
returns table (customer_id uuid, recipient text, block_reason text)
language sql stable security definer set search_path = '' as $$
  with audience as (
    select customer.id, customer.phone_normalized,
      public.hanafy_message_block_reason(campaign.workspace_id, customer.id, campaign.channel, 'marketing', customer.phone_normalized) reason,
      case when segment.rules_json -> 'all' @> '[{"field":"days_since_last_order"}]'::jsonb then
        public.wayne_household_key(public.wayne_current_household_address(customer.id)) end household_key
    from public.marketing_campaigns campaign
    join public.customers customer on customer.workspace_id = campaign.workspace_id
    left join public.customer_segments segment on segment.id = campaign.segment_id and segment.workspace_id = campaign.workspace_id
    where campaign.id = target_campaign_id and customer.removed_at is null and (
      (campaign.audience_type = 'all_subscribers' and customer.sms_marketing_opt_in)
      or (campaign.audience_type = 'segment' and exists (
        select 1 from public.customer_segment_memberships member
        where member.segment_id = campaign.segment_id and member.customer_id = customer.id
          and member.workspace_id = campaign.workspace_id and member.active
          and public.wayne_inactivity_segment_current(customer.id, campaign.segment_id)
      ))
    )
  ), ranked as (
    select audience.*, row_number() over (partition by household_key order by (reason is null) desc, id) household_rank
    from audience
  )
  select id, phone_normalized, reason from ranked where household_key is null or household_rank = 1;
$$;

alter table public.message_jobs drop constraint message_jobs_skip_reason_check;
alter table public.message_jobs add constraint message_jobs_skip_reason_check check (skip_reason is null or skip_reason in (
  'service_disabled','customer_not_in_workspace','customer_removed','no_consent','suppressed','no_recipient','household_inactivity'));

select pg_temp.patch_household_function('public.hanafy_message_jobs_claim(integer,integer)',
  $old$    if block is not null then$old$,
  $new$    if block is null and job.message_type = 'marketing' and (
      not public.wayne_automation_inactivity_current(job.automation_run_id)
      or exists (select 1 from public.marketing_campaigns campaign where campaign.id = job.campaign_id
        and campaign.workspace_id = job.workspace_id
        and not public.wayne_inactivity_segment_current(job.customer_id, campaign.segment_id))
    ) then
      block := 'household_inactivity';
    end if;
    if block is not null then$new$);

alter table public.integration_outbox drop constraint integration_outbox_status_check;
alter table public.integration_outbox add constraint integration_outbox_status_check
  check (status in ('pending','processing','delivered','failed','suppressed'));

create or replace function public.wayne_claim_hanafy_outbox(worker_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare row_value public.integration_outbox%rowtype; consent jsonb; contact jsonb;
begin
  -- Serialize claims, including the immediate consent trigger and manual worker.
  -- A busy dispatcher leaves the durable row for the next pass.
  if not pg_try_advisory_xact_lock(862104, 2) then return null; end if;
  if not exists (select 1 from public.integration_destinations where id = 'hanafy' and active) then
    return null;
  end if;

  loop
    select * into row_value from public.integration_outbox candidate
    where destination = 'hanafy'
      and ((status in ('pending','failed') and next_attempt_at <= now())
        or (status = 'processing' and lease_expires_at <= now()))
      and public.hanafy_service_active(workspace_id, 'crm')
      and (worker_id <> 'pg-net-consent' or event_type = 'customer.consent.changed')
      and (worker_id <> 'pg-net-dispatcher' or routine_ready or event_type = 'customer.consent.changed')
      -- Keep each customer's HTTP deliveries in order, so a consent change
      -- cannot be overtaken by an already-dispatched customer snapshot.
      and not exists (
        select 1 from public.integration_outbox active_job
        where active_job.id <> candidate.id and active_job.workspace_id = candidate.workspace_id
          and active_job.status = 'processing' and active_job.lease_expires_at > now()
          and coalesce(candidate.payload->'data'->>'customer_id', '') <> ''
          and active_job.payload->'data'->>'customer_id' = candidate.payload->'data'->>'customer_id'
      )
    order by (event_type = 'customer.consent.changed') desc, created_at, id
    for update skip locked
    limit 1;
    if not found then return null; end if;
    exit when public.wayne_inactivity_event_current(row_value.payload -> 'data', row_value.event_type, row_value.workspace_id);
    update public.integration_outbox set status = 'suppressed', lease_token = null, lease_expires_at = null,
      last_error = 'Household inactivity rule no longer matches' where id = row_value.id;
  end loop;

  if row_value.status = 'processing' then
    insert into public.integration_delivery_logs(outbox_id, attempt_number, request_status, error_message)
    values (row_value.id, row_value.attempts, 'failed', 'Delivery lease expired before a result was recorded.')
    on conflict (outbox_id, attempt_number) do nothing;
  end if;

  -- Hour-old snapshots must never restore consent after a prompt opt-out.
  -- Refresh consent and household metrics while preserving the event identity.
  select jsonb_build_object('sms_marketing_opt_in', c.sms_marketing_opt_in,
      'email_marketing_opt_in', c.email_marketing_opt_in) into consent
    from public.customers c where c.workspace_id = row_value.workspace_id
      and c.id::text = row_value.payload->'data'->>'customer_id';
  if consent is not null and (row_value.payload->'data' ? 'sms_marketing_opt_in'
      or row_value.payload->'data' ? 'email_marketing_opt_in') then
    row_value.payload := jsonb_set(row_value.payload, '{data}', (row_value.payload->'data') || consent);
  end if;
  if consent is not null and (row_value.payload -> 'data') ? 'last_order_at' then
    contact := public.wayne_customer_hanafy_properties((row_value.payload #>> '{data,customer_id}')::uuid);
    row_value.payload := jsonb_set(row_value.payload, '{data}', (row_value.payload -> 'data') || jsonb_build_object(
      'household', contact -> 'household', 'last_order_at', contact -> 'last_order_at',
      'customer_last_order_at', contact -> 'customer_last_order_at', 'segments', contact -> 'segments'));
  end if;
  update public.integration_outbox
  set payload = row_value.payload, status = 'processing', attempts = attempts + 1, lease_token = gen_random_uuid(),
      lease_expires_at = now() + interval '5 minutes', last_error = null,
      http_request_id = null, dispatched_at = null
  where id = row_value.id
  returning * into row_value;
  return to_jsonb(row_value);
end;
$$;

-- Candidate indexes let the register expand a phone/name hit to its address group.
create function public.wayne_saved_address_household_key(address public.customer_addresses)
returns text language sql immutable strict set search_path = '' as $$
  select public.wayne_household_key(jsonb_build_object('address1', address.address1, 'address2', address.address2,
    'city', address.city, 'state', address.state, 'postal_code', address.postal_code));
$$;
create index customer_addresses_household_idx on public.customer_addresses (workspace_id, public.wayne_saved_address_household_key(customer_addresses));

select pg_temp.patch_household_function('public.wayne_erase_customer(uuid)',
  $old$      delivery_address_snapshot = null$old$,
  $new$      delivery_address_snapshot = null, household_key = null$new$);

create function public.wayne_household_members(target_workspace_id uuid, target_key text)
returns setof uuid language sql stable security definer set search_path = '' as $$
  select candidate.customer_id from (
    select a.customer_id from public.customer_addresses a
      where a.workspace_id = target_workspace_id and public.wayne_saved_address_household_key(a) = target_key
    union
    select o.customer_id from public.orders o
      where o.workspace_id = target_workspace_id and o.household_key is not null and o.household_key = target_key
        and o.placed_at is not null and o.status not in ('draft','payment_pending','cancelled') and not o.is_test
  ) candidate
  where public.wayne_household_key(public.wayne_current_household_address(candidate.customer_id)) = target_key;
$$;

create function public.wayne_pos_customer_household_search(search_text text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with matches as materialized (
    select value customer, ordinality rank
    from jsonb_array_elements(public.wayne_pos_customer_search(search_text)) with ordinality
  ), additional as (
    select member.id, min(matches.rank) rank from matches
    cross join lateral public.wayne_household_members(public.hanafy_legacy_workspace_id(), matches.customer #>> '{household,key}') member(id)
    where not exists (select 1 from matches found where found.customer ->> 'id' = member.id::text)
    group by member.id order by min(matches.rank), member.id limit 40
  )
  select coalesce(jsonb_agg(rows.customer order by rows.rank, rows.additional, rows.customer ->> 'first_name'), '[]'::jsonb)
  from (select customer, rank, false additional from matches
    union all select public.wayne_pos_customer_json(id), rank, true from additional) rows;
$$;

-- A peer may have no contact changes of their own. Publish the new shared
-- activity on their contact so the CRM can see orders placed under another number.
create function public.wayne_sync_household_order_activity()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  member_id uuid;
  old_key text;
  new_key text;
begin
  if tg_op = 'UPDATE' and not old.is_test and old.placed_at is not null
    and old.status not in ('draft','payment_pending','cancelled') then old_key := old.household_key; end if;
  if not new.is_test and new.placed_at is not null
    and new.status not in ('draft','payment_pending','cancelled') then new_key := new.household_key; end if;
  if old_key is null and new_key is null then return new; end if;
  if tg_op = 'UPDATE' and old_key is not distinct from new_key
    and old.placed_at is not distinct from new.placed_at and old.total_cents = new.total_cents then return new; end if;

  for member_id in select id from public.wayne_household_members(new.workspace_id, new_key) member(id)
    union select id from public.wayne_household_members(new.workspace_id, old_key) member(id)
  loop
    if member_id is distinct from new.customer_id or new.customer_name_snapshot <> 'Removed customer' then
      perform public.wayne_enqueue_hanafy_event('customer.updated', public.wayne_customer_hanafy_properties(member_id), now());
    end if;
  end loop;
  return new;
end;
$$;
create trigger orders_sync_household_activity after insert or update of household_key, customer_id, placed_at, status, is_test,
  fulfillment_type, delivery_address_snapshot, total_cents on public.orders
for each row execute function public.wayne_sync_household_order_activity();

revoke all on function public.wayne_saved_address_household_key(public.customer_addresses), public.wayne_household_members(uuid,text),
  public.wayne_pos_customer_household_search(text), public.wayne_sync_household_order_activity() from public, anon, authenticated;
grant execute on function public.wayne_pos_customer_household_search(text) to authenticated;
