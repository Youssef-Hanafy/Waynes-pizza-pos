create function public.wayne_individual_retention_metrics(target_customer_id uuid, reference_at timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('order_count', c.order_count, 'lifetime_spend_cents', c.lifetime_spend_cents,
      'average_order_value_cents', c.average_order_value_cents,
      'orders_last_30_days', (select count(*) from public.orders o where o.customer_id = c.id
        and o.workspace_id = c.workspace_id and o.placed_at between reference_at - interval '30 days' and reference_at
        and o.status not in ('draft','payment_pending','cancelled') and not o.is_test),
      'days_since_last_order', floor(extract(epoch from reference_at - c.last_order_at) / 86400))
    || jsonb_build_object('sms_marketing_opt_in', c.sms_marketing_opt_in, 'email_marketing_opt_in', c.email_marketing_opt_in)
  from public.customers c where c.id = target_customer_id and c.removed_at is null;
$$;

create or replace function public.wayne_retention_metrics(target_customer_id uuid, reference_at timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when h.metrics is null then individual else individual || (h.metrics - 'address') ||
    jsonb_build_object('days_since_last_order',
      floor(extract(epoch from reference_at - (h.metrics ->> 'last_completed_order_at')::timestamptz) / 86400))
  end
  from (select public.wayne_individual_retention_metrics(target_customer_id, reference_at) individual,
    public.wayne_household_metrics(target_customer_id, reference_at) metrics) h;
$$;
revoke all on function public.wayne_individual_retention_metrics(uuid,timestamptz) from public, anon, authenticated;

create or replace function public.wayne_apply_customer_segments(target_customer_id uuid, evaluated_at_value timestamptz default now())
returns void language plpgsql security definer set search_path = '' as $$
declare customer_row public.customers%rowtype; segment_row public.customer_segments%rowtype; metrics jsonb; individual jsonb; household jsonb; matches boolean; active_membership_id uuid;
begin
  select * into customer_row from public.customers where id = target_customer_id for update;
  if not found or customer_row.removed_at is not null then return; end if;
  individual := public.wayne_individual_retention_metrics(customer_row.id, evaluated_at_value);
  household := public.wayne_retention_metrics(customer_row.id, evaluated_at_value);
  for segment_row in select * from public.customer_segments where workspace_id = customer_row.workspace_id order by sort_order, id loop
    metrics := case when segment_row.rules_json -> 'all' @> '[{"field":"days_since_last_order"}]'::jsonb then household else individual end;
    matches := segment_row.active and public.wayne_segment_matches_metrics(segment_row.rules_json, metrics);
    active_membership_id := null;
    select id into active_membership_id from public.customer_segment_memberships where customer_id = customer_row.id and segment_id = segment_row.id and active for update;
    if matches and active_membership_id is null then insert into public.customer_segment_memberships(customer_id,segment_id,entered_at,evaluated_at) values(target_customer_id,segment_row.id,evaluated_at_value,evaluated_at_value); insert into public.customer_events(customer_id,segment_id,event_type,occurred_at,metadata) values(target_customer_id,segment_row.id,'customer.segment.entered',evaluated_at_value,jsonb_build_object('segment_name',segment_row.name,'metrics',metrics));
    elsif not matches and active_membership_id is not null then update public.customer_segment_memberships set active=false,exited_at=evaluated_at_value,evaluated_at=evaluated_at_value where id=active_membership_id; insert into public.customer_events(customer_id,segment_id,event_type,occurred_at,metadata) values(target_customer_id,segment_row.id,'customer.segment.exited',evaluated_at_value,jsonb_build_object('segment_name',segment_row.name,'metrics',metrics));
    end if;
  end loop;
end;
$$;
