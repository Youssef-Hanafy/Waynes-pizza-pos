begin;

-- A fully paid phone delivery can have multiple keyed Payarc charges.
-- Keep the first charge as the target even after its tip has been finalized.
create function public.wayne_original_keyed_delivery_tip_payment(target_order_id uuid)
returns uuid language sql stable security definer set search_path='' as $$
  select p.id
  from public.orders o join public.payments p on p.order_id=o.id
  where o.id=target_order_id and o.source='phone' and o.fulfillment_type='delivery'
    and not o.is_test and o.status not in ('draft','cancelled')
    and p.status='captured' and p.method='card' and p.provider='payarc'
    and p.metadata->>'entry'='pos_keyed_card'
    and p.metadata->>'payarc_connection_id' is not null
    and p.provider_payment_id is not null
    and exists (
      select 1 from public.payments other where other.order_id=o.id and other.id<>p.id and other.status='captured'
    )
    and not exists (
      select 1 from public.payments other
      where other.order_id=o.id and other.status in ('pending','authorized','captured') and (
        other.status<>'captured' or other.method<>'card' or other.provider<>'payarc'
        or other.provider_payment_id is null
        or other.metadata->>'entry' is distinct from 'pos_keyed_card'
        or other.metadata->>'payarc_connection_id' is distinct from p.metadata->>'payarc_connection_id'
        or coalesce((other.metadata->>'void_requested')::boolean,false)
      )
    )
    and not exists (
      select 1 from public.refunds r where r.order_id=o.id and r.status in ('pending','completed')
    )
  order by p.created_at,p.id
  limit 1;
$$;
revoke all on function public.wayne_original_keyed_delivery_tip_payment(uuid) from public,anon,authenticated;

do $$
declare
  target regprocedure;
  definition text;
  split_guard text := $match$exists(select 1 from public.payments where order_id=$match$;
  exception_end text := $match$metadata->>'original_payment_id'=p.id::text),false))$match$;
  board_selection text := $match$and not coalesce((metadata->>'payarc_tip_finalized')::boolean,false) order by created_at desc limit 1;$match$;
  board_label text := $match$'card_label','Payarc '||coalesce(p.card_last4,'')$match$;
  original_check text;
begin
  foreach target in array array[
    'public.wayne_claim_payarc_tip(uuid,uuid,integer,jsonb)'::regprocedure,
    'public.wayne_pos_tip_queue()'::regprocedure,
    'public.wayne_pos_delivery_order_json(uuid)'::regprocedure
  ] loop
    definition := pg_get_functiondef(target);
    if target='public.wayne_pos_delivery_order_json(uuid)'::regprocedure then
      if position(board_selection in definition)=0 or position(board_label in definition)=0 then
        raise exception 'Payarc delivery tip selection has changed';
      end if;
      definition := replace(definition,board_selection,$patch$
        and not coalesce((metadata->>'payarc_tip_finalized')::boolean,false)
        and (public.wayne_original_keyed_delivery_tip_payment(target_order_id) is null
          or id=public.wayne_original_keyed_delivery_tip_payment(target_order_id))
        order by created_at desc,id desc limit 1;$patch$);
      definition := replace(definition,board_label,board_label||',''tip_payment_id'',p.id');
      original_check := 'p.id is distinct from public.wayne_original_keyed_delivery_tip_payment(target_order_id)';
    else
      original_check := 'p.id is distinct from public.wayne_original_keyed_delivery_tip_payment(o.id)';
    end if;

    -- The existing guard still covers mixed tenders and linked online extras.
    -- Only the original charge of a qualifying keyed delivery may pass it.
    if position(split_guard in definition)=0 or position(exception_end in definition)=0 then
      raise exception 'Payarc split payment guard has changed for %',target;
    end if;
    definition := replace(definition,split_guard,'('||original_check||' and '||split_guard);
    definition := replace(definition,exception_end,exception_end||')');
    execute definition;
  end loop;
end;
$$;

commit;
