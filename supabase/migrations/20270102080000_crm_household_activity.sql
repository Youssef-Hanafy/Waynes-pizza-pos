create or replace function public.wayne_household_metrics(target_customer_id uuid, reference_at timestamptz default now())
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
    'last_completed_order_at', m.last_completed_order_at,
    'lifetime_spend_cents', m.spend, 'average_order_value_cents', coalesce(round(m.spend::numeric / nullif(m.order_count, 0)), 0),
    'orders_last_30_days', m.recent, 'days_since_last_order', floor(extract(epoch from reference_at - m.last_order_at) / 86400))
  from identified h cross join lateral (
    select count(*) order_count, min(o.placed_at) first_order_at, max(o.placed_at) last_order_at,
      max(coalesce(o.completed_at, o.placed_at)) filter (where o.status = 'completed' and coalesce(o.completed_at, o.placed_at) <= reference_at) last_completed_order_at,
      count(*) filter (where o.placed_at >= reference_at - interval '30 days') recent,
      greatest(coalesce(sum(o.total_cents - coalesce((select sum(r.amount_cents) from public.refunds r
        where r.order_id = o.id and r.created_at <= reference_at), 0)), 0), 0) spend
    from public.orders o
    where o.workspace_id = h.workspace_id and o.household_key is not null and o.household_key = h.key
      and o.placed_at <= reference_at and o.status not in ('draft','payment_pending','cancelled') and not o.is_test
  ) m where h.key is not null;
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
    'last_order_at', c.last_order_at,
    'household', h.metrics - 'address',
    'segments', coalesce((select jsonb_agg(jsonb_build_object(
      'segment_id', s.id, 'name', s.name, 'entered_at', m.entered_at, 'exited_at', m.exited_at, 'active', m.active) order by s.name)
      from public.customer_segment_memberships m join public.customer_segments s on s.id = m.segment_id
      where m.customer_id = c.id and m.active and public.wayne_inactivity_segment_current(c.id, s.id)), '[]'::jsonb))
  from public.customers c
  cross join lateral (select public.wayne_household_metrics(c.id) metrics) h
  where c.id = target_customer_id;
$$;

create or replace function public.wayne_sync_household_order_activity()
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
    and old.placed_at is not distinct from new.placed_at and old.total_cents = new.total_cents
    and (old.status = 'completed') = (new.status = 'completed') then return new; end if;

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
-- The CRM reads the current attribution just before a reactivation send.
create function public.wayne_crm_household_activity(customer_ids uuid[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(c.id, jsonb_build_object(
    'individual_last_order_at', c.last_order_at,
    'household', public.wayne_household_metrics(c.id) - 'address'
  )), '{}'::jsonb)
  from public.customers c
  where c.id = any(customer_ids) and c.workspace_id = public.hanafy_legacy_workspace_id()
    and c.removed_at is null;
$$;
revoke all on function public.wayne_crm_household_activity(uuid[]) from public, anon, authenticated;
grant execute on function public.wayne_crm_household_activity(uuid[]) to service_role;
