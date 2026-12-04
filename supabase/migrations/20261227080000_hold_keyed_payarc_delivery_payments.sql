begin;

alter table public.payarc_tip_operations
  add column capture_authorization boolean not null default false;

-- Persist the capture mode on the attempt so a lost reply cannot change it on retry.
create function public.wayne_begin_payarc_keyed_payment(
  target_connection_id uuid, target_order_id uuid, request_key text,
  expected_cents integer, split_cents integer, actor_id uuid
) returns jsonb language plpgsql security definer set search_path='' as $$
declare attempt jsonb; o public.orders%rowtype; p public.payments%rowtype; hold boolean;
begin
  if actor_id is null then raise exception 'POS operator required' using errcode='22023'; end if;
  attempt := public.wayne_begin_payarc_payment(target_connection_id,target_order_id,request_key,expected_cents,split_cents,actor_id);
  select * into o from public.orders where id=target_order_id;
  select * into p from public.payments where id=(attempt->>'payment_id')::uuid;
  if p.metadata->>'entry' is distinct from 'pos_keyed_card' then
    raise exception 'Keyed payment identity changed' using errcode='40001';
  end if;
  hold := coalesce((p.metadata->>'payarc_driver_capture')::boolean,false);
  if (attempt->>'duplicate')::boolean then return attempt||jsonb_build_object('authorize_only',hold); end if;

  if o.fulfillment_type='delivery' and o.source<>'online' then
    if exists (select 1 from public.payarc_tip_operations t where t.order_id=o.id and t.capture_authorization) then
      raise exception 'Driver cash-out has already started for this order' using errcode='40001';
    end if;
    -- A delivery already carrying a keyed sale from the previous workflow
    -- continues in that workflow. Never convert or recapture a legacy sale.
    hold := not exists (
      select 1 from public.payments other
      where other.order_id=o.id and other.provider='payarc' and other.status='captured'
        and other.metadata->>'entry'='pos_keyed_card'
    );
    if hold and exists (
      select 1 from public.payments other where other.order_id=o.id and other.status='authorized'
        and not coalesce((other.metadata->>'payarc_driver_capture')::boolean,false)
    ) then
      raise exception 'Review the existing held card before adding a Payarc authorization' using errcode='40001';
    end if;
    if hold then
      update public.payments set metadata=metadata||jsonb_build_object('payarc_driver_capture',true) where id=p.id;
    end if;
  end if;
  return attempt||jsonb_build_object('authorize_only',hold);
end $$;

-- A single cash-out decision reserves every held Payarc tender and freezes the
-- extra tip on the first one. A partial processor failure can resume this plan.
create function public.wayne_prepare_payarc_delivery_capture(
  target_order_id uuid, target_workspace_id uuid, target_driver_id uuid, extra_tip integer
) returns jsonb language plpgsql security definer set search_path='' as $$
declare o public.orders%rowtype; first_payment uuid; saved_count integer; saved_tip integer;
begin
  if extra_tip is null or extra_tip<0 or extra_tip>50000 then
    raise exception 'Invalid delivery tip' using errcode='22023';
  end if;
  perform 1 from public.payments p
    where p.order_id=target_order_id and p.workspace_id=target_workspace_id
      and coalesce((p.metadata->>'payarc_driver_capture')::boolean,false)
    order by p.created_at,p.id for update;
  select * into o from public.orders where id=target_order_id and workspace_id=target_workspace_id for update;
  if not found or o.is_test or o.fulfillment_type<>'delivery' or o.status in ('cancelled','draft','completed')
    or not exists (
      select 1 from public.delivery_assignments a where a.order_id=o.id and a.driver_id=target_driver_id
        and a.status<>'released' and a.cashout_id is null
    ) then
    raise exception 'This order is no longer on the driver’s open run' using errcode='40001';
  end if;
  if public.wayne_order_paid_cents(o.id)<>o.total_cents or exists (
    select 1 from public.payments p where p.order_id=o.id and (
      p.status='pending'
      or (p.status='authorized' and not coalesce((p.metadata->>'payarc_driver_capture')::boolean,false))
      or (p.status in ('authorized','captured') and coalesce((p.metadata->>'void_requested')::boolean,false))
    )
  ) or exists (
    select 1 from public.refunds r where r.order_id=o.id and r.status in ('pending','completed')
  ) then
    raise exception 'Review the delivery balance and pending payments before cashing out' using errcode='40001';
  end if;

  select count(*),coalesce(sum(t.extra_tip_cents),0) into saved_count,saved_tip
    from public.payarc_tip_operations t where t.order_id=o.id and t.capture_authorization;
  if saved_count>0 then
    if saved_tip<>extra_tip then
      raise exception 'Restore the saved extra tip of $% to retry this cash-out',(saved_tip/100.0)::numeric(12,2) using errcode='40001';
    end if;
  else
    if extra_tip>0 and not coalesce((select tips_enabled from public.store_settings where id=true),false) then
      raise exception 'Tips are switched off' using errcode='22023';
    end if;
    select p.id into first_payment from public.payments p where p.order_id=o.id and p.status='authorized'
      and coalesce((p.metadata->>'payarc_driver_capture')::boolean,false)
      order by p.created_at,p.id limit 1;
    if first_payment is null then raise exception 'No Payarc authorization remains on this order' using errcode='40001'; end if;
    insert into public.payarc_tip_operations(payment_id,order_id,workspace_id,connection_id,provider_payment_id,
      original_amount_cents,original_tip_cents,extra_tip_cents,target_amount_cents,target_tip_cents,capture_authorization)
    select p.id,o.id,o.workspace_id,(p.metadata->>'payarc_connection_id')::uuid,p.provider_payment_id,
      p.amount_cents,0,case when p.id=first_payment then extra_tip else 0 end,
      p.amount_cents+case when p.id=first_payment then extra_tip else 0 end,
      case when p.id=first_payment then extra_tip else 0 end,true
    from public.payments p where p.order_id=o.id and p.status='authorized'
      and coalesce((p.metadata->>'payarc_driver_capture')::boolean,false);
  end if;
  return (
    select jsonb_agg(to_jsonb(t) order by p.created_at,p.id)
    from public.payarc_tip_operations t join public.payments p on p.id=t.payment_id
    where t.order_id=o.id and t.capture_authorization
  );
end $$;

revoke all on function public.wayne_begin_payarc_keyed_payment(uuid,uuid,text,integer,integer,uuid),
  public.wayne_prepare_payarc_delivery_capture(uuid,uuid,uuid,integer) from public,anon,authenticated;
grant execute on function public.wayne_begin_payarc_keyed_payment(uuid,uuid,text,integer,integer,uuid),
  public.wayne_prepare_payarc_delivery_capture(uuid,uuid,uuid,integer) to service_role;

-- Use the existing durable Payarc operation, including its submission fence,
-- refund/void exclusion, receipt reconciliation and once-only ledger write.
do $$
declare d text; anchor text;
begin
  d:=pg_get_functiondef('public.wayne_submit_payarc_tip(uuid)'::regprocedure);
  anchor:='and extra_tip_cents>0;';
  if strpos(d,anchor)=0 then raise exception 'Payarc submission has changed'; end if;
  execute replace(d,anchor,'and (extra_tip_cents>0 or capture_authorization);');

  d:=pg_get_functiondef('public.wayne_complete_payarc_tip(uuid,jsonb)'::regprocedure);
  anchor:=$text$p.status<>'captured' or p.provider_payment_id$text$;
  if strpos(d,anchor)=0 then raise exception 'Payarc completion has changed'; end if;
  d:=replace(d,anchor,$text$(p.status<>'captured' and not (op.capture_authorization and p.status='authorized')) or p.provider_payment_id$text$);
  d:=replace(d,$text$if op.state='succeeded' then return to_jsonb(op); end if;$text$,
    $text$if op.capture_authorization and not coalesce(observed->>'provider_status' in ('captured','submitted_for_settlement','settled'),false) then
      raise exception 'Payarc did not confirm an eligible capture' using errcode='40001';
    end if;
    if op.state='succeeded' then return to_jsonb(op); end if;$text$);
  d:=replace(d,'if op.extra_tip_cents>0 and op.submitted_at is null','if (op.extra_tip_cents>0 or op.capture_authorization) and op.submitted_at is null');
  d:=replace(d,$text$update public.payments set amount_cents=op.target_amount_cents,provider_status=observed->>'provider_status',$text$,
    $text$update public.payments set amount_cents=op.target_amount_cents,provider_status=observed->>'provider_status',
    status='captured',captured_at=case when op.capture_authorization then coalesce(captured_at,now()) else captured_at end,$text$);
  d:=replace(d,'tip_cents=tip_cents+op.extra_tip_cents where id=op.order_id;',
    $text$tip_cents=tip_cents+op.extra_tip_cents,
      payment_status=case when op.capture_authorization and not exists (
        select 1 from public.payments other where other.order_id=op.order_id and other.status='authorized'
      ) then 'paid' else payment_status end
      where id=op.order_id;$text$);
  d:=replace(d,$text$'payment.tip_adjusted',jsonb_build_object$text$,
    $text$case when op.capture_authorization then 'payment.captured' else 'payment.tip_adjusted' end,jsonb_build_object$text$);
  execute d;

  d:=pg_get_functiondef('public.wayne_settle_payarc_payment(uuid,jsonb)'::regprocedure);
  anchor:=$text$(op.submitted_at is not null or op.extra_tip_cents=0)$text$;
  if strpos(d,anchor)=0 then raise exception 'Payarc webhook reconciliation has changed'; end if;
  d:=replace(d,anchor,$text$(not op.capture_authorization or outcome='captured') and
    (op.submitted_at is not null or (op.extra_tip_cents=0 and not op.capture_authorization))$text$);
  anchor:=$text$ if outcome in ('captured','authorized') and$text$;
  if strpos(d,anchor)=0 then raise exception 'Payarc payment confirmation has changed'; end if;
  d:=replace(d,anchor,$text$
  if outcome='captured' and p.status<>'captured' and coalesce((p.metadata->>'payarc_driver_capture')::boolean,false) then
    raise exception 'Payarc capture does not match a confirmed delivery cash-out' using errcode='40001';
  end if;
  if outcome in ('captured','authorized') and$text$);
  execute d;

  -- The legacy adjustment operation must never be used on these authorizations.
  d:=pg_get_functiondef('public.wayne_claim_payarc_tip(uuid,uuid,integer,jsonb)'::regprocedure);
  anchor:=$text$or p.provider_payment_id is null then raise exception 'A captured Payarc payment is required'$text$;
  if strpos(d,anchor)=0 then raise exception 'Legacy Payarc tip claim has changed'; end if;
  execute replace(d,anchor,$text$or coalesce((p.metadata->>'payarc_driver_capture')::boolean,false)
    or p.provider_payment_id is null then raise exception 'A captured Payarc payment is required'$text$);
end $$;

do $$
declare d text; anchor text;
begin
  d:=pg_get_functiondef('public.wayne_pos_delivery_order_json(uuid)'::regprocedure);
  anchor:=$text$ answer:=public.wayne_pos_delivery_order_json_before_payarc_tips(target_order_id);$text$;
  if strpos(d,anchor)=0 then raise exception 'Delivery board has changed'; end if;
  if strpos(d,'declare answer jsonb; p public.payments%rowtype;')=0 then raise exception 'Delivery board declaration has changed'; end if;
  d:=replace(d,'declare answer jsonb; p public.payments%rowtype;', 'declare answer jsonb; p public.payments%rowtype; applied_tip integer;');
  d:=replace(d,anchor,anchor||$text$
  select payment.* into p from public.payments payment
    where payment.order_id=target_order_id and coalesce((payment.metadata->>'payarc_driver_capture')::boolean,false)
      and (payment.status='authorized' or exists (
        select 1 from public.payarc_tip_operations t where t.payment_id=payment.id and t.state='pending'
      ))
    order by payment.created_at,payment.id limit 1;
  if found then
    select coalesce(sum(t.extra_tip_cents),0) into applied_tip from public.payarc_tip_operations t
      where t.order_id=target_order_id and t.state='succeeded' and t.capture_authorization;
    return answer||jsonb_build_object('paid_by','card_held','payarc_driver_capture',true,
      'hold_cents',(answer->>'total_cents')::integer-applied_tip+50000,
      'total_cents',(answer->>'total_cents')::integer-applied_tip,
      'tip_cents',(answer->>'tip_cents')::integer-applied_tip,
      'held_at',p.authorized_at,'card_label','Payarc '||coalesce(p.card_last4,''));
  end if;
  if exists (select 1 from public.payarc_tip_operations t where t.order_id=target_order_id and t.capture_authorization) then
    return answer;
  end if;
$text$);
  execute d;

  -- A held delivery card is captured through driver cash-out. A fulfillment
  -- conversion must clear that authorization before removing the delivery.
  d:=pg_get_functiondef('public.wayne_pos_change_fulfillment(uuid,jsonb)'::regprocedure);
  anchor:=$text$    if o.payment_status='refunded' then$text$;
  if strpos(d,anchor)=0 then raise exception 'Fulfillment changes have changed'; end if;
  execute replace(d,anchor,$text$
    if requested<>o.fulfillment_type and exists (
      select 1 from public.payments p where p.order_id=o.id and p.status='authorized'
        and coalesce((p.metadata->>'payarc_driver_capture')::boolean,false)
    ) then
      raise exception 'Void the held Payarc card before changing this delivery to pickup' using errcode='40001';
    end if;
$text$||anchor);

  d:=pg_get_functiondef('public.wayne_pos_driver_cashout(uuid,jsonb,jsonb,jsonb,text)'::regprocedure);
  anchor:=$text$    v_paid_by := v_view ->> 'paid_by';$text$;
  if strpos(d,anchor)=0 then raise exception 'Driver cash-out has changed'; end if;
  execute replace(d,anchor,anchor||$text$
    if coalesce((v_view->>'payarc_driver_capture')::boolean,false) or (
      exists(select 1 from public.payarc_tip_operations t where t.order_id=v_order.id and t.capture_authorization)
      and public.wayne_order_paid_cents(v_order.id)<>v_order.total_cents
    ) then
      raise exception 'Confirm all held Payarc payments before cashing out this order' using errcode='40001';
    end if;
$text$);
end $$;

commit;
