begin;

-- Business refusals must finish the RPC. PostgreSQL still raises genuine
-- serialization failures itself; do not change those or exception handlers.
do $$ declare fn record; definition text; patched text; begin
  for fn in select p.oid from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.prokind='f' and p.prosrc like '%40001%'
  loop
    definition := pg_get_functiondef(fn.oid);
    -- Replace with quoted SQLSTATE, preserving the original exception message.
    patched := regexp_replace(definition, $re$(errcode\s*=\s*)'40001'$re$, $replacement$\1'22023'$replacement$, 'gi');
    if patched<>definition then execute patched; end if;
  end loop;
end $$;

-- With a failed read before submission the processor tip is unknown. Keep the
-- requested cents and ledger amount, and bind the actual tip on a safe retry.
alter table public.payarc_tip_operations alter column original_tip_cents drop not null,
  alter column target_tip_cents drop not null;
alter table public.payarc_tip_operations drop constraint payarc_tip_operations_state_check;
alter table public.payarc_tip_operations add constraint payarc_tip_operations_state_check
  check(state in ('pending','succeeded','failed','needs_review'));
alter table public.payarc_tip_operations
  add column attempt_number integer not null default 1,
  add column checks integer not null default 0,
  add column last_checked_at timestamptz,
  add column next_check_at timestamptz not null default now()+interval '1 minute',
  add column last_error text,
  add column skipped_at timestamptz,
  add column skipped_by uuid,
  add column skip_driver_id uuid;
alter table public.pos_payment_recovery_heartbeat add column checked_tips integer not null default 0;
create index payarc_tip_recovery_due on public.payarc_tip_operations(next_check_at) where state in ('pending','needs_review');

create table public.payarc_tip_attempt_events (
  id bigint generated always as identity primary key,
  operation_id uuid not null references public.payarc_tip_operations(id),
  attempt_number integer not null,
  event text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create table public.payarc_late_tip_payouts (
  operation_id uuid primary key references public.payarc_tip_operations(id),
  workspace_id uuid not null references public.workspaces(id),
  order_id uuid not null references public.orders(id),
  driver_id uuid not null references public.profiles(id),
  cashout_id uuid not null,
  amount_cents integer not null check(amount_cents>0),
  paid_at timestamptz,
  paid_by uuid,
  cash_movement_id uuid references public.cash_movements(id),
  created_at timestamptz not null default now()
);
alter table public.payarc_tip_attempt_events enable row level security;
alter table public.payarc_late_tip_payouts enable row level security;
revoke all on public.payarc_tip_attempt_events,public.payarc_late_tip_payouts from public,anon,authenticated;
grant all on public.payarc_tip_attempt_events,public.payarc_late_tip_payouts to service_role;
insert into public.payarc_tip_attempt_events(operation_id,attempt_number,event,details)
select id,attempt_number,'existing_request',jsonb_build_object('state',state,'submitted_at',submitted_at,'extra_tip_cents',extra_tip_cents,'original_amount_cents',original_amount_cents,'target_amount_cents',target_amount_cents)
from public.payarc_tip_operations;

-- Existing claim/complete definitions contain production-specific payment guards.
-- Preserve them and change only the lifecycle and the retryable-state fences.
do $$ declare d text; anchor text; fn record; begin
  d:=pg_get_functiondef('public.wayne_claim_payarc_tip(uuid,uuid,integer,jsonb)'::regprocedure);
  anchor:='  return to_jsonb(op);';
  if strpos(d,anchor)=0 then raise exception 'Unexpected Payarc claim definition'; end if;
  d:=replace(d,anchor,$patch$  if op.skipped_at is not null then raise exception 'This extra tip was skipped. Review its saved request.' using errcode='22023'; end if;
  return to_jsonb(op);$patch$);
  -- Save even an unsubmitted preflight failure or an already settled card.
  -- A null observation never authorizes a processor mutation.
  anchor:=$patch$if observed->>'provider_payment_id' is distinct from p.provider_payment_id$patch$;
  if strpos(d,anchor)=0 then raise exception 'Unexpected Payarc observation guard'; end if;
  d:=replace(d,anchor,$patch$if observed is not null and (observed->>'provider_payment_id' is distinct from p.provider_payment_id$patch$);
  d:=replace(d,$patch$or remote_tip<0 then raise exception$patch$,$patch$or remote_tip<0) then raise exception$patch$);
  d:=replace(d,$patch$if extra_tip>0 and not coalesce(observed->>'provider_status' in ('submitted_for_settlement','captured'),false)$patch$,
    $patch$if extra_tip>0 and observed is not null and not coalesce(observed->>'provider_status' in ('submitted_for_settlement','captured','settled'),false)$patch$);
  anchor:=' returning * into op;';
  if strpos(d,anchor)=0 then raise exception 'Unexpected Payarc reservation insert'; end if;
  d:=replace(d,anchor,anchor||$patch$
  insert into public.payarc_tip_attempt_events(operation_id,attempt_number,event,details)
    values(op.id,op.attempt_number,'reserved',jsonb_build_object('extra_tip_cents',op.extra_tip_cents,'original_amount_cents',op.original_amount_cents,'target_amount_cents',op.target_amount_cents));
  if observed is null or (extra_tip>0 and observed->>'provider_status'='settled') then
    update public.payarc_tip_operations set state='failed',last_error=case when observed is null then 'PREFLIGHT_READ_FAILED' else 'BATCH_SETTLED' end,
      last_checked_at=now() where id=op.id returning * into op;
    insert into public.payarc_tip_attempt_events(operation_id,attempt_number,event,details)
      values(op.id,op.attempt_number,'preflight_failed',coalesce(observed,'{}')||jsonb_build_object('code',op.last_error));
  end if;$patch$);
  execute d;

  d:=pg_get_functiondef('public.wayne_complete_payarc_tip(uuid,jsonb)'::regprocedure);
  anchor:=$patch$if observed->>'provider_payment_id' is distinct from op.provider_payment_id$patch$;
  if strpos(d,anchor)=0 then raise exception 'Unexpected Payarc completion guard'; end if;
  execute replace(d,anchor,$patch$if op.target_tip_cents is null or observed->>'provider_payment_id' is distinct from op.provider_payment_id$patch$);

  -- Pending and review both represent a possibly submitted processor mutation.
  for fn in select p.oid from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.prokind='f' and p.prosrc like '%payarc_tip_operations%'
      and p.proname not in ('wayne_submit_payarc_tip','wayne_claim_payarc_tip','wayne_complete_payarc_tip')
  loop
    d:=pg_get_functiondef(fn.oid);
    d:=regexp_replace(d,$re$(from public\.payarc_tip_operations[^;]*?\mstate)\s*=\s*'pending'$re$,$patch$\1 in ('pending','needs_review')$patch$,'gi');
    execute d;
  end loop;
end $$;

-- The response and readback are recorded separately. Only the current attempt
-- may update its status; the final ledger write still uses the original RPC.
create function public.wayne_note_payarc_tip_check(target_operation_id uuid, target_attempt integer, event_name text, details jsonb, outcome text default null)
returns void language plpgsql security definer set search_path='' as $$
declare op public.payarc_tip_operations%rowtype;
begin
  select * into op from public.payarc_tip_operations where id=target_operation_id for update;
  if not found then raise exception 'Tip request not found' using errcode='P0002'; end if;
  insert into public.payarc_tip_attempt_events(operation_id,attempt_number,event,details)
    values(op.id,target_attempt,event_name,coalesce(details,'{}'));
  if op.attempt_number<>target_attempt or op.state='succeeded' or outcome is null then return; end if;
  if outcome='unsubmitted' and op.submitted_at is not null then return; end if;
  update public.payarc_tip_operations set
    checks=checks+1,last_checked_at=now(),last_error=details->>'code',
    state=case when outcome='failed' or (outcome='unsubmitted' and submitted_at is null) then 'failed' when state='failed' then state
      when outcome='needs_review' or checks+1>=5 then 'needs_review' else state end,
    next_check_at=now()+case when checks+1>=5 then interval '5 minutes' else interval '1 minute' end
  where id=op.id;
end $$;

create function public.wayne_claim_payarc_tip_recovery()
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  with due as (
    select id from public.payarc_tip_operations where state in ('pending','needs_review')
    and next_check_at<=now() order by next_check_at limit 8 for update skip locked
  ), claimed as (
    update public.payarc_tip_operations op set next_check_at=now()+interval '2 minutes'
    from due where op.id=due.id returning op.*
  ) select coalesce(jsonb_agg(to_jsonb(claimed)),'[]') into result from claimed;
  return result;
end $$;

-- Compare the attempt generation in the atomic submission claim. A delayed
-- caller from a failed generation must never submit the replacement request.
create function public.wayne_submit_payarc_tip_attempt(target_operation_id uuid,target_attempt integer)
returns boolean language plpgsql security definer set search_path='' as $$
declare op public.payarc_tip_operations%rowtype;
begin
  update public.payarc_tip_operations set submitted_at=now(),next_check_at=now()+interval '1 minute'
  where id=target_operation_id and attempt_number=target_attempt and state='pending'
    and submitted_at is null and skipped_at is null and target_tip_cents is not null and extra_tip_cents>0 returning * into op;
  if not found then return false; end if;
  insert into public.payarc_tip_attempt_events(operation_id,attempt_number,event,details)
    values(op.id,op.attempt_number,'submitted',jsonb_build_object('target_amount_cents',op.target_amount_cents,'target_tip_cents',op.target_tip_cents));
  return true;
end $$;
revoke all on function public.wayne_submit_payarc_tip_attempt(uuid,integer) from public,anon,authenticated;
grant execute on function public.wayne_submit_payarc_tip_attempt(uuid,integer) to service_role;
create or replace function public.wayne_submit_payarc_tip(target_operation_id uuid) returns boolean language sql security definer set search_path='' as $$
  select public.wayne_submit_payarc_tip_attempt(target_operation_id,1);
$$;

-- Retry only a definitively failed adjustment, after an authoritative fresh
-- read of the unchanged charge. Persist the previous attempt before reopening.
create function public.wayne_retry_payarc_tip(target_operation_id uuid,target_workspace_id uuid,observed jsonb,actor_id uuid default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare op public.payarc_tip_operations%rowtype; p public.payments%rowtype;
begin
  select * into op from public.payarc_tip_operations where id=target_operation_id and workspace_id=target_workspace_id;
  if not found then return false; end if;
  select * into p from public.payments where id=op.payment_id for update;
  perform 1 from public.orders where id=op.order_id for update;
  select * into op from public.payarc_tip_operations where id=target_operation_id for update;
  if op.state<>'failed' or op.skipped_at is not null or p.status<>'captured' or p.amount_cents<>op.original_amount_cents
    or p.provider_payment_id is distinct from op.provider_payment_id
    or p.metadata->>'payarc_connection_id' is distinct from op.connection_id::text
    or exists(select 1 from public.delivery_assignments where order_id=op.order_id and cashout_id is not null and status<>'released')
    or coalesce((p.metadata->>'void_requested')::boolean,false)
    or exists(select 1 from public.refunds where payment_id=p.id and status in ('pending','completed'))
    or observed->>'provider_payment_id' is distinct from op.provider_payment_id
    or observed->>'status' is distinct from 'captured'
    or not coalesce(observed->>'provider_status' in ('submitted_for_settlement','captured'),false)
    or (observed->>'amount_cents')::integer is distinct from op.original_amount_cents
    or (observed->>'tip_amount')::integer is null or (observed->>'tip_amount')::integer<0
    or (op.original_tip_cents is not null and (observed->>'tip_amount')::integer is distinct from op.original_tip_cents) then return false; end if;
  insert into public.payarc_tip_attempt_events(operation_id,attempt_number,event,details)
    values(op.id,op.attempt_number,'retry_requested',jsonb_build_object('previous_state',op.state,'submitted_at',op.submitted_at,'reason',op.last_error,'actor_id',actor_id,'checks',op.checks,'last_checked_at',op.last_checked_at));
  update public.payarc_tip_operations set state='pending',attempt_number=attempt_number+1,submitted_at=null,
    original_tip_cents=coalesce(original_tip_cents,(observed->>'tip_amount')::integer),
    target_tip_cents=coalesce(target_tip_cents,(observed->>'tip_amount')::integer+extra_tip_cents),
    checks=0,last_checked_at=null,last_error=null,next_check_at=now()+interval '1 minute' where id=op.id;
  return true;
end $$;

-- An explicit skip leaves the uncertain attempt intact for reconciliation, but
-- lets normal cash-out pay only the tips already confirmed in the order ledger.
create function public.wayne_skip_payarc_tip(target_operation_id uuid,target_workspace_id uuid,actor_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare op public.payarc_tip_operations%rowtype; p public.payments%rowtype; driver uuid; fulfillment text;
begin
  select * into op from public.payarc_tip_operations where id=target_operation_id and workspace_id=target_workspace_id;
  if not found then return false; end if;
  select * into p from public.payments where id=op.payment_id for update;
  select fulfillment_type into fulfillment from public.orders where id=op.order_id for update;
  select * into op from public.payarc_tip_operations where id=target_operation_id for update;
  if op.skipped_at is not null then return true; end if;
  if (op.extra_tip_cents=0 and op.state<>'failed') or op.state='succeeded' or p.status<>'captured' or p.amount_cents<>op.original_amount_cents or p.provider_payment_id is distinct from op.provider_payment_id then return false; end if;
  select driver_id into driver from public.delivery_assignments where order_id=op.order_id and status<>'released' and cashout_id is null;
  if fulfillment='delivery' and driver is null then return false; end if;
  update public.payarc_tip_operations set skipped_at=now(),skipped_by=actor_id,skip_driver_id=driver,
    state=case when state='pending' then 'needs_review' else state end where id=op.id;
  update public.payments set metadata=metadata||jsonb_build_object('payarc_tip_finalized',true,'payarc_tip_skipped',op.id) where id=p.id;
  insert into public.payarc_tip_attempt_events(operation_id,attempt_number,event,details)
    values(op.id,op.attempt_number,'skipped',jsonb_build_object('actor_id',actor_id,'driver_id',driver,'extra_tip_cents',op.extra_tip_cents));
  return true;
end $$;

-- If the charge is confirmed after the run is cashed out, capture the driver
-- liability once. Before cash-out the normal order tip is included instead.
create function public.wayne_record_late_payarc_tip() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.state='succeeded' and old.state<>'succeeded' and new.skipped_at is not null and new.extra_tip_cents>0 then
    insert into public.payarc_late_tip_payouts(operation_id,workspace_id,order_id,driver_id,cashout_id,amount_cents)
      select new.id,new.workspace_id,new.order_id,a.driver_id,a.cashout_id,new.extra_tip_cents
      from public.delivery_assignments a where a.order_id=new.order_id and a.cashout_id is not null and a.status<>'released'
      order by a.cashed_out_at desc limit 1 on conflict(operation_id) do nothing;
  end if;
  return new;
end $$;
create trigger payarc_tip_late_payout after update of state on public.payarc_tip_operations for each row execute function public.wayne_record_late_payarc_tip();

-- A manager records the late cash payout once, in the same transaction as the
-- drawer movement. A repeated click returns the existing completed record.
create function public.wayne_pay_late_payarc_tip(target_operation_id uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare owed public.payarc_late_tip_payouts%rowtype; shift_id uuid; movement jsonb; order_location uuid;
begin
  select * into owed from public.payarc_late_tip_payouts where operation_id=target_operation_id for update;
  if not found or not public.hanafy_can_access_workspace_data(owed.workspace_id,array['cash.manage']) then
    raise exception 'Cash management permission required' using errcode='42501'; end if;
  if owed.paid_at is not null then return false; end if;
  select location_id into order_location from public.orders where id=owed.order_id;
  select id into shift_id from public.register_shifts where workspace_id=owed.workspace_id
    and location_id=order_location and status='open' order by opened_at desc limit 1;
  if shift_id is null then raise exception 'Open a drawer before paying this driver' using errcode='22023'; end if;
  movement:=public.wayne_record_cash_movement(jsonb_build_object('shift_id',shift_id,'kind','paid_out','amount_cents',owed.amount_cents,
    'reason','Late Payarc driver tip · '||owed.order_id::text));
  update public.payarc_late_tip_payouts set paid_at=now(),paid_by=auth.uid(),cash_movement_id=(movement->>'id')::uuid where operation_id=owed.operation_id;
  return true;
end $$;
revoke all on function public.wayne_pay_late_payarc_tip(uuid) from public,anon;
grant execute on function public.wayne_pay_late_payarc_tip(uuid) to authenticated;

-- Expose durable recovery state on delivery rows, including across register reloads.
alter function public.wayne_pos_delivery_order_json(uuid) rename to wayne_pos_delivery_order_json_before_tip_recovery;
revoke all on function public.wayne_pos_delivery_order_json_before_tip_recovery(uuid) from public,anon,authenticated;
create function public.wayne_pos_delivery_order_json(target_order_id uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb; op public.payarc_tip_operations%rowtype;
begin
  result:=public.wayne_pos_delivery_order_json_before_tip_recovery(target_order_id);
  select * into op from public.payarc_tip_operations where order_id=target_order_id and state<>'succeeded' order by created_at desc limit 1;
  if found then result:=result||jsonb_build_object('payarc_tip_recovery',jsonb_build_object('id',op.id,'state',op.state,'amount_cents',op.extra_tip_cents,'skipped',op.skipped_at is not null)); end if;
  return result;
end $$;
revoke all on function public.wayne_pos_delivery_order_json(uuid) from public,anon,authenticated;
alter function public.wayne_pos_tip_queue() rename to wayne_pos_tip_queue_before_tip_recovery;
revoke all on function public.wayne_pos_tip_queue_before_tip_recovery() from public,anon,authenticated;
create function public.wayne_pos_tip_queue() returns jsonb language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(card.value||case when op.id is null then '{}'::jsonb else
    jsonb_build_object('payarc_tip_recovery',jsonb_build_object('id',op.id,'state',op.state,'amount_cents',op.extra_tip_cents,'skipped',op.skipped_at is not null)) end order by card.ordinality),'[]')
  from jsonb_array_elements(public.wayne_pos_tip_queue_before_tip_recovery()) with ordinality card(value,ordinality)
  left join public.payarc_tip_operations op on op.payment_id=(card.value->>'payment_id')::uuid and op.state<>'succeeded';
$$;
revoke all on function public.wayne_pos_tip_queue() from public,anon;
grant execute on function public.wayne_pos_tip_queue() to authenticated;

-- Existing SECURITY DEFINER board/cash-out functions call this helper.
revoke all on function public.wayne_note_payarc_tip_check(uuid,integer,text,jsonb,text),public.wayne_claim_payarc_tip_recovery(),public.wayne_retry_payarc_tip(uuid,uuid,jsonb,uuid),public.wayne_skip_payarc_tip(uuid,uuid,uuid),public.wayne_record_late_payarc_tip() from public,anon,authenticated;
grant execute on function public.wayne_note_payarc_tip_check(uuid,integer,text,jsonb,text),public.wayne_claim_payarc_tip_recovery(),public.wayne_retry_payarc_tip(uuid,uuid,jsonb,uuid),public.wayne_skip_payarc_tip(uuid,uuid,uuid) to service_role;
commit;
