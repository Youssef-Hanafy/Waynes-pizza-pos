-- Keep the promotion ID and code for existing workflows. Previously issued
-- codes and order snapshots can still be honored through their existing terms.
update public.promotions
set code_mode = 'public', code_valid_days = null, reissue_after_days = null
where workspace_id = public.hanafy_legacy_workspace_id()
  and code_mode = 'personal' and parent_promotion_id is null;

insert into public.promotions (
  workspace_id, code, description, discount_type, discount_value, minimum_order_cents,
  per_customer_limit, active, private, members_only, code_mode, delivery
)
select public.hanafy_legacy_workspace_id(), 'WELCOME450',
  'Wayne''s Rewards welcome offer: $4.50 off orders of $26.99 or more.',
  'fixed', 450, 2699, 1, true, true, true, 'public', 'publish'
where not exists (
  select 1 from public.promotions where workspace_id = public.hanafy_legacy_workspace_id()
    and code = 'WELCOME450' and archived_at is null
);

-- Retire personalized issuance, including historical callers.
create or replace function public.wayne_issue_offer_code(offer_id uuid, target_customer_id uuid, reason text default null)
returns table (code_id uuid, created boolean)
language sql stable security definer set search_path = ''
as $$
  select promotion.id, false from public.promotions promotion
  where promotion.parent_promotion_id = offer_id and promotion.customer_id = target_customer_id
  order by promotion.created_at desc limit 1;
$$;

create or replace function public.wayne_shared_offer_reward(promotion public.promotions)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'offer_id', promotion.id, 'offer_code', promotion.code, 'code', promotion.code,
    'description', promotion.description, 'discount_type', promotion.discount_type,
    'discount_value', promotion.discount_value,
    'discount_cents', case when promotion.discount_type = 'fixed' then promotion.discount_value end,
    'minimum_order_cents', promotion.minimum_order_cents, 'expires_at', promotion.ends_at
  );
$$;
revoke all on function public.wayne_shared_offer_reward(public.promotions) from public, anon, authenticated;

create or replace function public.wayne_issue_welcome_reward(target_customer_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  customer public.customers%rowtype;
  offer public.promotions%rowtype;
  reward jsonb;
  event_id_value uuid;
  already_sent boolean;
begin
  select * into customer from public.customers where id = target_customer_id
    and workspace_id = public.hanafy_legacy_workspace_id()
    and removed_at is null and sms_marketing_opt_in for update;
  if not found then return null; end if;

  select * into offer from public.promotions where workspace_id = customer.workspace_id
    and code = 'WELCOME450' and active and archived_at is null and parent_promotion_id is null
    and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())
    and (total_usage_limit is null or uses_count < total_usage_limit);
  if not found then return null; end if;

  reward := public.wayne_shared_offer_reward(offer) || jsonb_build_object('kind', 'rewards_welcome');
  already_sent := exists (
    select 1 from public.reward_grants where customer_id = target_customer_id and kind = 'rewards_welcome'
  ) or exists (
    select 1 from public.promotion_deliveries
    where promotion_id = offer.id and customer_id = target_customer_id and channel = 'sms'
  );
  if not already_sent then
    event_id_value := public.wayne_enqueue_hanafy_event(
      'customer.reward.issued',
      coalesce(public.wayne_customer_hanafy_properties(target_customer_id), '{}'::jsonb) || jsonb_build_object('reward', reward),
      now()
    );
    if event_id_value is not null then
      insert into public.promotion_deliveries(promotion_id, customer_id, channel, event_id)
        values (offer.id, target_customer_id, 'sms', event_id_value);
    end if;
  end if;
  return reward || jsonb_build_object('already_issued', already_sent);
end;
$$;
grant execute on function public.wayne_issue_welcome_reward(uuid) to service_role;

create or replace function public.wayne_queue_offer_text_once(target_customer_id uuid, offer_id uuid, code_id uuid default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  offer public.promotions%rowtype;
  event_id_value uuid;
  event_type_value text;
begin
  select * into offer from public.promotions where id = offer_id
    and workspace_id = public.hanafy_legacy_workspace_id() and parent_promotion_id is null for update;
  if not found or offer.code_mode <> 'public' or not offer.active or offer.archived_at is not null
     or (offer.starts_at is not null and offer.starts_at > now())
     or (offer.ends_at is not null and offer.ends_at <= now())
     or (offer.total_usage_limit is not null and offer.uses_count >= offer.total_usage_limit) then return false; end if;
  if not exists (select 1 from public.wayne_offer_audience(offer_id) member where member = target_customer_id)
     or exists (select 1 from public.promotion_deliveries
       where promotion_id = offer_id and customer_id = target_customer_id and channel = 'sms') then return false; end if;

  event_type_value := case when offer.delivery = 'segment_entered'
     then 'customer.offer.' || offer.crm_event_name else 'customer.offers.published' end;
  if event_type_value is null then return false; end if;
  event_id_value := public.wayne_enqueue_hanafy_event(
    event_type_value,
    coalesce(public.wayne_customer_hanafy_properties(target_customer_id), '{}'::jsonb)
      || jsonb_build_object('reward', public.wayne_shared_offer_reward(offer) ||
        jsonb_build_object('kind', 'shared_offer', 'link_key', public.wayne_customer_offer_link_key(target_customer_id))),
    now()
  );
  if event_id_value is null then return false; end if;
  insert into public.promotion_deliveries(promotion_id, customer_id, channel, event_id)
    values (offer_id, target_customer_id, 'sms', event_id_value);
  update public.promotions set texts_queued = texts_queued + 1 where id = offer_id;
  update public.customers set last_offers_texted_at = now() where id = target_customer_id;
  return true;
end;
$$;

create or replace function public.wayne_deliver_auto_offer(offer_id uuid, target_customer_id uuid, reason text)
returns boolean language sql security definer set search_path = '' as $$
  select public.wayne_queue_offer_text_once(target_customer_id, offer_id)
  where exists (select 1 from public.promotions where id = offer_id and delivery = 'segment_entered');
$$;

create or replace function public.wayne_offers_on_segment_entered()
returns trigger language plpgsql security definer set search_path = '' as $$
declare offer_id uuid;
begin
  if not new.active then return new; end if;
  for offer_id in
    select id from public.promotions where workspace_id = new.workspace_id
      and parent_promotion_id is null and code_mode = 'public' and delivery = 'segment_entered'
      and audience_segment_id = new.segment_id and active and archived_at is null
      and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())
  loop
    perform public.wayne_queue_offer_text_once(new.customer_id, offer_id);
  end loop;
  return new;
end;
$$;

create or replace function public.wayne_publish_offer(offer_id uuid, send_text boolean default true)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  offer public.promotions%rowtype;
  member_id uuid;
  texted_count integer := 0;
begin
  if not public.wayne_has_permission('promotions.manage') then
    raise exception 'Promotion permission required' using errcode = '42501';
  end if;
  select * into offer from public.promotions where id = offer_id and parent_promotion_id is null
    and workspace_id = public.hanafy_legacy_workspace_id() for update;
  if not found or offer.archived_at is not null or offer.code_mode <> 'public' then
    raise exception 'Shared promotion not found' using errcode = 'P0002';
  end if;
  if offer.code = 'WELCOME450' and send_text then
    raise exception 'The welcome code is sent by the text club workflow' using errcode = '22023';
  end if;
  if not offer.active or (offer.ends_at is not null and offer.ends_at <= now())
     or (send_text and offer.starts_at is not null and offer.starts_at > now()) then
    raise exception 'Choose an active promotion within its dates' using errcode = '22023';
  end if;
  if offer.audience_segment_id is not null and not exists (
    select 1 from public.customer_segments segment where segment.id = offer.audience_segment_id
      and segment.workspace_id = offer.workspace_id and segment.active
  ) then raise exception 'Choose an active customer group' using errcode = '22023'; end if;

  update public.promotions set published_at = coalesce(published_at, now()) where id = offer_id;
  if send_text then
    for member_id in select audience from public.wayne_offer_audience(offer_id) audience loop
      if public.wayne_queue_offer_text_once(member_id, offer_id) then texted_count := texted_count + 1; end if;
    end loop;
  end if;
  return jsonb_build_object('issued', 0, 'texted', texted_count);
end;
$$;

-- Offer lookup never mints or displays per-customer codes. The order validation
-- remains capable of honoring codes already sent before this change.
create or replace function public.wayne_member_offers_for(target_customer_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  customer public.customers%rowtype;
  offers jsonb;
begin
  select * into customer from public.customers where id = target_customer_id and removed_at is null;
  if not found or not customer.sms_marketing_opt_in then
    return jsonb_build_object('member', false, 'reason', 'not_a_member', 'offers', '[]'::jsonb);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', promotion.id, 'code', promotion.code, 'description', promotion.description,
    'discount_type', promotion.discount_type, 'discount_value', promotion.discount_value,
    'minimum_order_cents', promotion.minimum_order_cents, 'fulfillment_type', promotion.fulfillment_type,
    'ends_at', promotion.ends_at, 'personal', false
  ) order by promotion.minimum_order_cents, promotion.code), '[]'::jsonb) into offers
  from public.promotions promotion
  where promotion.workspace_id = customer.workspace_id and promotion.members_only
    and promotion.code_mode = 'public' and promotion.parent_promotion_id is null
    and promotion.active and promotion.archived_at is null
    and (not promotion.private or promotion.code = 'WELCOME450')
    and (promotion.starts_at is null or promotion.starts_at <= now())
    and (promotion.ends_at is null or promotion.ends_at > now())
    and (promotion.total_usage_limit is null or promotion.uses_count < promotion.total_usage_limit)
    and (promotion.audience_segment_id is null or exists (
      select 1 from public.customer_segment_memberships membership
      where membership.customer_id = customer.id and membership.segment_id = promotion.audience_segment_id and membership.active
    ));
  return jsonb_build_object('member', true, 'first_name', customer.first_name,
    'link_key', public.wayne_customer_offer_link_key(customer.id), 'offers', offers);
end;
$$;

-- Pending events created before the switchover carry the new shared code too.
update public.integration_outbox event
set payload = jsonb_set(event.payload, '{data,reward}',
  event.payload#>'{data,reward}' || public.wayne_shared_offer_reward(promotion))
from public.promotions promotion
where event.destination = 'hanafy' and event.status in ('pending', 'failed')
  and promotion.workspace_id = public.hanafy_legacy_workspace_id() and promotion.archived_at is null
  and ((event.payload#>>'{data,reward,offer_id}' = promotion.id::text
        and promotion.parent_promotion_id is null and event.event_type like 'customer.offer%published'
        and event.event_type <> 'customer.offer.redeemed')
    or (event.payload#>>'{data,reward,offer_id}' = promotion.id::text
        and promotion.parent_promotion_id is null and event.event_type like 'customer.offer.%'
        and event.event_type not in ('customer.offer.redeemed', 'customer.offer.issued'))
    or (event.event_type = 'customer.reward.issued'
        and event.payload#>>'{data,reward,kind}' = 'rewards_welcome' and promotion.code = 'WELCOME450'));
