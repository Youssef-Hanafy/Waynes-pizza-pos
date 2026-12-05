-- Wayne's POS owns promotion audiences and coupon issuance. The signed outbox
-- hands only eligible recipients and their issued codes to the CRM.
-- Earlier deployments may have the offer functions without this outbox ledger.
create table if not exists public.promotion_deliveries (
  promotion_id uuid not null references public.promotions(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  channel text not null default 'sms' check (channel = 'sms'),
  event_id uuid,
  created_at timestamptz not null default now(),
  primary key (promotion_id, customer_id, channel)
);
alter table public.promotion_deliveries enable row level security;
revoke all on public.promotion_deliveries from public, anon, authenticated;

create or replace function public.wayne_promotion_audiences()
returns table (id uuid, name text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.wayne_has_permission('promotions.manage') then
    raise exception 'Promotion permission required' using errcode = '42501';
  end if;
  return query select segment.id, segment.name
    from public.customer_segments segment
    where segment.workspace_id = public.hanafy_legacy_workspace_id() and segment.active
    order by segment.sort_order, segment.name;
end;
$$;
revoke all on function public.wayne_promotion_audiences() from public, anon;
grant execute on function public.wayne_promotion_audiences() to authenticated;

insert into public.promotion_deliveries(promotion_id, customer_id, channel, event_id)
select offer.id, customer.id, 'sms', event.event_id
from public.integration_outbox event
join public.promotions offer on offer.id::text = event.payload#>>'{data,reward,offer_id}'
join public.customers customer on customer.id::text = event.payload#>>'{data,customer_id}'
where event.destination = 'hanafy' and event.event_type like 'customer.offer.%'
  and event.event_type not in ('customer.offer.redeemed', 'customer.offer.issued')
  and offer.workspace_id = customer.workspace_id
on conflict do nothing;

create or replace function public.wayne_offer_audience(offer_id uuid)
returns setof uuid language sql stable security definer set search_path = '' as $$
  select customer.id
  from public.customers customer
  join public.promotions offer on offer.id = offer_id
  where offer.workspace_id = public.hanafy_legacy_workspace_id()
    and customer.workspace_id = offer.workspace_id
    and customer.removed_at is null
    and customer.sms_marketing_opt_in
    and customer.phone_normalized is not null
    and (offer.audience_segment_id is null or exists (
      select 1 from public.customer_segment_memberships membership
      join public.customer_segments segment on segment.id = membership.segment_id
        and segment.workspace_id = offer.workspace_id and segment.active
      where membership.customer_id = customer.id and membership.segment_id = offer.audience_segment_id and membership.active));
$$;

create or replace function public.wayne_deliver_auto_offer(offer_id uuid, target_customer_id uuid, reason text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  template public.promotions%rowtype;
  issued_id uuid;
  queued_event_id uuid;
begin
  select * into template from public.promotions where id = offer_id for update;
  if not found or template.delivery <> 'segment_entered' or template.crm_event_name is null
     or template.audience_segment_id is null or not template.active or template.archived_at is not null
     or (template.starts_at is not null and template.starts_at > now())
     or (template.ends_at is not null and template.ends_at <= now()) then return false; end if;
  if not exists (select 1 from public.wayne_offer_audience(offer_id) member where member = target_customer_id)
     or exists (select 1 from public.promotion_deliveries
        where promotion_id = offer_id and customer_id = target_customer_id and channel = 'sms') then
    return false;
  end if;
  select issued.code_id into issued_id
  from public.wayne_issue_offer_code(offer_id, target_customer_id, reason) issued;
  if issued_id is null then return false; end if;
  queued_event_id := public.wayne_enqueue_hanafy_event(
    'customer.offer.' || template.crm_event_name,
    coalesce(public.wayne_customer_hanafy_properties(target_customer_id), '{}'::jsonb)
      || jsonb_build_object('reward', public.wayne_offer_reward_json(issued_id)),
    now());
  if queued_event_id is null then return false; end if;
  insert into public.promotion_deliveries(promotion_id, customer_id, channel, event_id)
    values (offer_id, target_customer_id, 'sms', queued_event_id);
  update public.promotions set texts_queued = texts_queued + 1 where id = offer_id;
  return true;
end;
$$;

create or replace function public.wayne_publish_offer(offer_id uuid, send_text boolean default true)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  offer public.promotions%rowtype;
  member_id uuid;
  issued_id uuid;
  issued_new boolean;
  issued_count integer := 0;
  texted_count integer := 0;
begin
  if not public.wayne_has_permission('promotions.manage') then
    raise exception 'Promotion permission required' using errcode = '42501';
  end if;
  select * into offer from public.promotions where id = offer_id and parent_promotion_id is null
    and workspace_id = public.hanafy_legacy_workspace_id() for update;
  if not found or offer.archived_at is not null then raise exception 'Offer not found' using errcode = 'P0002'; end if;
  if offer.ends_at is not null and offer.ends_at <= now() then raise exception 'This offer has already ended' using errcode = 'P0001'; end if;
  if send_text and offer.delivery = 'segment_entered' and not offer.active then
    raise exception 'Activate the promotion before sending codes to current members' using errcode = '22023';
  end if;
  if send_text and offer.starts_at is not null and offer.starts_at > now() then
    raise exception 'Wait until the offer starts before sending codes to the group' using errcode = '22023';
  end if;
  if offer.audience_segment_id is not null and not exists (
    select 1 from public.customer_segments segment where segment.id = offer.audience_segment_id
      and segment.workspace_id = offer.workspace_id and segment.active
  ) then raise exception 'Choose an active customer group for this promotion' using errcode = '22023'; end if;
  if offer.delivery = 'segment_entered' and (offer.audience_segment_id is null or offer.crm_event_name is null) then
    raise exception 'An automatic offer needs a segment and a CRM event name' using errcode = '22023';
  end if;

  update public.promotions set active = true, published_at = coalesce(published_at, now()) where id = offer_id;

  for member_id in select audience from public.wayne_offer_audience(offer_id) audience loop
    if offer.code_mode = 'personal' and offer.delivery = 'segment_entered' then
      if send_text and public.wayne_deliver_auto_offer(offer_id, member_id, 'published') then
        issued_count := issued_count + 1; texted_count := texted_count + 1;
      end if;
      continue;
    end if;
    issued_id := null;
    if offer.code_mode = 'personal' then
      select issued.code_id, issued.created into issued_id, issued_new
      from public.wayne_issue_offer_code(offer_id, member_id, 'published') issued;
      if coalesce(issued_new, false) then issued_count := issued_count + 1; end if;
    end if;
    if send_text and public.wayne_queue_offer_text_once(member_id, offer_id, issued_id) then
      texted_count := texted_count + 1;
    end if;
  end loop;

  if texted_count > 0 and offer.delivery = 'publish' then
    update public.promotions set texts_queued = texts_queued + texted_count where id = offer_id;
  end if;
  return jsonb_build_object('issued', issued_count, 'texted', texted_count);
end;
$$;

create or replace function public.wayne_promotion_delivery_statuses()
returns table (promotion_id uuid, queued bigint, accepted bigint, needs_attention bigint)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.wayne_has_permission('promotions.manage') then
    raise exception 'Promotion permission required' using errcode = '42501';
  end if;
  return query select offer.id,
    count(*) filter (where event.status in ('pending', 'processing')),
    count(*) filter (where event.status = 'delivered'),
    count(*) filter (where event.status = 'failed')
  from public.promotions offer
  join public.promotion_deliveries delivery on delivery.promotion_id = offer.id
  join public.integration_outbox event on event.event_id = delivery.event_id
  where offer.workspace_id = public.hanafy_legacy_workspace_id()
  group by offer.id;
end;
$$;
revoke all on function public.wayne_promotion_delivery_statuses() from public, anon;
grant execute on function public.wayne_promotion_delivery_statuses() to authenticated;
