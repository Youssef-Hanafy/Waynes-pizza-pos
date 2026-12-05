create function public.wayne_offer_recovery(
  from_date date, through_date date, period text, offer_code text, detail_page integer
)
returns jsonb language plpgsql stable security invoker set search_path = ''
as $$
declare
  workspace uuid := public.hanafy_legacy_workspace_id();
  store_timezone text;
begin
  if from_date is null or through_date is null or through_date < from_date
    or through_date - from_date > 3660 or period is null or period not in ('day', 'week', 'month')
    or detail_page is null or detail_page not between 1 and 10000
    or (offer_code is not null and offer_code !~ '^[A-Z0-9_-]{2,40}$')
  then
    raise exception 'Invalid offer recovery filters' using errcode = '22023';
  end if;

  select settings.timezone into store_timezone
  from public.store_settings settings
  where settings.workspace_id = workspace
  order by settings.id desc limit 1;
  store_timezone := coalesce(store_timezone, 'America/New_York');

  return (
    with redemptions as materialized (
      select o.id, o.order_number, o.placed_at, o.source, o.customer_name_snapshot as customer,
        coalesce(o.customer_id::text, nullif(regexp_replace(o.customer_phone_snapshot, '[^0-9]', '', 'g'), ''), o.id::text) as customer_key,
        greatest(o.total_cents - coalesce(refunds.amount_cents, 0), 0) as revenue_cents,
        d.code_snapshot as code, sum(d.amount_cents) as discount_cents
      from public.orders o
      join public.order_discounts d on d.order_id = o.id and d.workspace_id = o.workspace_id
      left join lateral (
        select sum(r.amount_cents) as amount_cents from public.refunds r
        where r.order_id = o.id and r.workspace_id = workspace and r.status = 'completed'
      ) refunds on true
      where o.workspace_id = workspace and d.promotion_id is not null
        and o.payment_status in ('paid', 'partially_refunded') and o.status <> 'cancelled'
        and o.placed_at >= (from_date::timestamp at time zone store_timezone)
        and o.placed_at < ((through_date + 1)::timestamp at time zone store_timezone)
      group by o.id, refunds.amount_cents, d.code_snapshot
    ), offer_totals as (
      select r.code, count(*) as orders, count(distinct r.customer_key) as customers,
        sum(r.revenue_cents) as revenue_cents, round(avg(r.revenue_cents)) as average_cents,
        sum(r.discount_cents) as discount_cents
      from redemptions r group by r.code
    ), offer_codes as (
      select code from offer_totals
      union
      select p.code from public.promotions p where p.workspace_id = workspace
        and p.active and p.archived_at is null and p.parent_promotion_id is null
    ), report_orders as materialized (
      select r.id, r.order_number, r.placed_at, r.source, r.customer, r.customer_key,
        r.revenue_cents, sum(r.discount_cents) as discount_cents,
        string_agg(r.code, ', ' order by r.code) as code
      from redemptions r
      where offer_code is null or r.code = offer_code
      group by r.id, r.order_number, r.placed_at, r.source, r.customer, r.customer_key, r.revenue_cents
    ), timeline as (
      select date_trunc(period, r.placed_at at time zone store_timezone)::date as date,
        count(*) as orders, sum(r.revenue_cents) as revenue_cents
      from report_orders r group by 1
    ), page_rows as (
      select id, order_number, placed_at, source, customer, revenue_cents, discount_cents, code
      from report_orders order by placed_at desc, id desc
      limit 25 offset ((detail_page - 1) * 25)
    )
    select jsonb_build_object(
      'timezone', store_timezone,
      'totals', (select jsonb_build_object('orders', count(*), 'customers', count(distinct customer_key),
        'revenue_cents', coalesce(sum(revenue_cents), 0), 'average_cents', coalesce(round(avg(revenue_cents)), 0),
        'discount_cents', coalesce(sum(discount_cents), 0)) from report_orders),
      'offers', coalesce((select jsonb_agg(jsonb_build_object(
        'code', code, 'orders', coalesce(t.orders, 0), 'customers', coalesce(t.customers, 0),
        'revenue_cents', coalesce(t.revenue_cents, 0), 'average_cents', coalesce(t.average_cents, 0),
        'discount_cents', coalesce(t.discount_cents, 0)) order by coalesce(t.revenue_cents, 0) desc, code)
        from offer_codes c left join offer_totals t using (code)), '[]'::jsonb),
      'timeline', coalesce((select jsonb_agg(to_jsonb(t) order by t.date) from timeline t), '[]'::jsonb),
      'orders', coalesce((select jsonb_agg(to_jsonb(p) order by p.placed_at desc, p.id desc) from page_rows p), '[]'::jsonb)
    )
  );
end;
$$;
revoke all on function public.wayne_offer_recovery(date, date, text, text, integer) from public, anon, authenticated;
grant execute on function public.wayne_offer_recovery(date, date, text, text, integer) to service_role;
