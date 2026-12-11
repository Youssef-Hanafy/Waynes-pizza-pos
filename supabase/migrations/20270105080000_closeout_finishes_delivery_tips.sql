begin;
-- One close out does it all (owner, 2026-12-11).
--
-- Payarc settles the whole day together at its 11:00 PM Eastern cut-off
-- (Payarc -> Deposits -> Settings) as ONE deposit. Inside that deposit the PAX
-- reader's sales are one batch and the keyed delivery / online cards are
-- another, because the PAX is its own terminal and keyed cards go through the
-- online gateway. Payarc has no API to close or merge a batch.
--
-- What was missing: the Stripe-era close out only warned about cards
-- "authorized" and waiting for a tip. Payarc delivery cards are charged at
-- order time and wait for their slip tip as "card_adjustable", so the close
-- out never noticed a delivery card whose tip was not on it yet. A tip added
-- after Payarc's cut-off can no longer go on the card at all.
--
-- wayne_day_card_settlement(day) gives the close out:
--   * every Payarc card of the day, grouped as Payarc batches them,
--   * the delivery cards whose tip is NOT on the card yet (driver not cashed
--     out, or a tip request Payarc has not confirmed).
-- Read only: nothing here charges, adjusts or saves anything. Re-runnable.

create or replace function public.wayne_day_card_settlement(target_day date default null)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  zone text;
  day date;
  local_now timestamp;
  result jsonb;
begin
  if not (public.wayne_has_permission('cash.manage') or public.wayne_has_permission('reports.view')) then
    raise exception 'Manager permission required for the close out' using errcode = '42501';
  end if;
  zone := public.wayne_store_zone();
  local_now := now() at time zone zone;
  day := coalesce(target_day, local_now::date);

  with sold as (
    select o.* from public.orders o
     where not o.is_test and o.status not in ('draft', 'cancelled')
       and (coalesce(o.placed_at, o.created_at) at time zone zone)::date = day
  ),
  cards as (
    select p.id, p.order_id, p.amount_cents, o.tip_cents as order_tip_cents,
      case
        when p.metadata->>'entry' = 'payarc_connect' then 'reader'
        when p.metadata->>'entry' = 'pos_keyed_card' and o.fulfillment_type = 'delivery' then 'delivery_keyed'
        when p.metadata->>'entry' = 'pos_keyed_card' then 'keyed'
        else 'online'
      end as kind
      from public.payments p join sold o on o.id = p.order_id
     where p.provider = 'payarc' and p.method = 'card' and p.status = 'captured'
  ),
  waiting as (
    -- The same test the Deliveries screen uses for "card waiting for its tip".
    select o.id as order_id, o.order_number, o.daily_number, o.customer_name_snapshot as customer_name, o.total_cents,
      'not_cashed_out'::text as reason
      from sold o
     where o.fulfillment_type = 'delivery'
       and public.wayne_pos_delivery_order_json(o.id)->>'paid_by' = 'card_adjustable'
    union all
    select o.id, o.order_number, o.daily_number, o.customer_name_snapshot, o.total_cents, 'tip_not_confirmed'
      from public.payarc_tip_operations op join sold o on o.id = op.order_id
     where op.state = 'pending'
  ),
  unfinished as (
    select distinct on (w.order_id) w.*, a.driver_id, profile.display_name as driver_name
      from waiting w
      left join public.delivery_assignments a on a.order_id = w.order_id and a.status <> 'released' and a.cashout_id is null
      left join public.profiles profile on profile.id = a.driver_id
     order by w.order_id, (w.reason = 'tip_not_confirmed') desc
  )
  select jsonb_build_object(
    'day', day,
    'provider', case when exists (select 1 from cards) then 'payarc' else null end,
    -- Payarc -> Deposits -> Settings: "Every day at 11:00 PM" Eastern.
    'cutoff_local', '23:00',
    'past_cutoff', day < local_now::date or (day = local_now::date and local_now::time >= time '23:00'),
    'groups', (select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'count', n, 'cents', cents, 'tip_cents', tips) order by sort), '[]'::jsonb)
      from (select kind, count(*) n, sum(amount_cents) cents, sum(order_tip_cents) tips,
              case kind when 'reader' then 1 when 'delivery_keyed' then 2 when 'keyed' then 3 else 4 end sort
              from cards group by kind) g),
    'total_count', (select count(*) from cards),
    'total_cents', (select coalesce(sum(amount_cents), 0) from cards),
    'unfinished', (select coalesce(jsonb_agg(jsonb_build_object(
        'order_id', order_id, 'order_number', order_number, 'daily_number', daily_number, 'customer_name', coalesce(customer_name, ''),
        'total_cents', total_cents, 'reason', reason, 'driver_id', driver_id, 'driver_name', driver_name)
        order by daily_number nulls last, order_number), '[]'::jsonb)
      from unfinished)
  ) into result;
  return result;
end $$;

revoke all on function public.wayne_day_card_settlement(date) from public, anon;
grant execute on function public.wayne_day_card_settlement(date) to authenticated;

commit;
