-- Card reader never freezes (owner, 2026-12-09; re-applied 2026-12-11 after slip 18).
--
-- 20270103080000_pos_payment_recovery kept the reader lock until Payarc gave
-- an answer the POS recognised. An unrecognised answer therefore locked the
-- PAX for good. Here a reader attempt with no final answer is RELEASED:
--   voided + provider_status RELEASED_UNCONFIRMED -> reader free, order payable
--   recovery phase 'review' -> the worker keeps asking Payarc for 2 days
--   late approval -> recorded as captured -> overpayment flagged (red alert).
-- A rare double charge is accepted and flagged for a refund (owner's choice).

-- 1. Release one reader attempt that has no final answer.
create function public.wayne_release_pos_reader_attempt(target_payment_id uuid, reason_code text, payarc_said jsonb default null)
returns text language plpgsql security definer set search_path='' as $$
declare
  p public.payments%rowtype;
begin
  select * into p from public.payments where id=target_payment_id and provider='payarc'
    and metadata->>'entry'='payarc_connect' for update;
  if not found then return null; end if;
  if p.status <> 'pending' then
    delete from public.pos_reader_dispatch where payment_id=p.id;
    return p.status;
  end if;
  perform public.wayne_settle_payment(jsonb_build_object('payment_id',p.id,'status','voided',
    'provider_status','RELEASED_UNCONFIRMED',
    'failure_reason','The reader was freed without a final answer from Payarc. If Payarc approves it later, the POS flags a possible double charge.'));
  -- The status trigger already removed the lock and closed the recovery row.
  -- Re-open it as a review so the worker keeps asking Payarc for a late approval.
  delete from public.pos_reader_dispatch where payment_id=p.id;
  update public.pos_payment_recovery set phase='review', code=left(coalesce(reason_code,'RELEASED_UNCONFIRMED'),80),
    checks=0, next_check_at=now()+interval '15 seconds', worker_token=null, worker_expires_at=null, updated_at=now()
  where payment_id=p.id;
  insert into public.order_events(workspace_id,order_id,event_type,metadata)
  values(p.workspace_id,p.order_id,'payment.reader_released',jsonb_build_object('payment_id',p.id,'amount_cents',p.amount_cents,
    'code',left(coalesce(reason_code,'RELEASED_UNCONFIRMED'),80),'payarc_said',payarc_said));
  return 'voided';
end $$;
revoke all on function public.wayne_release_pos_reader_attempt(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.wayne_release_pos_reader_attempt(uuid,text,jsonb) to service_role;

-- 2. A new sale never waits on an earlier attempt once that attempt's 45-second
-- send window is over. Inside the window the reader is really showing a sale
-- (possibly from the other register), so only that sale's own Cancel frees it.
do $migration$
declare
  target regprocedure := 'public.wayne_begin_payarc_connect_payment(uuid,uuid,uuid,uuid,text,text,integer,integer,uuid)'::regprocedure;
  definition text := pg_get_functiondef(target);
  revised text;
begin
  revised := replace(definition, $old$  reused boolean := false;$old$, $new$  reused boolean := false;
  lease public.pos_reader_dispatch%rowtype;$new$);
  revised := replace(revised, $old$    if exists (select 1 from public.pos_reader_dispatch where terminal_id = t.id) then
      raise exception 'The reader is finishing an earlier payment. Use another tender or check the reader.' using errcode = '55P03';
    end if;$old$, $new$    select * into lease from public.pos_reader_dispatch where terminal_id = t.id for update;
    if found then
      if not exists (select 1 from public.payments where id = lease.payment_id and status = 'pending') then
        delete from public.pos_reader_dispatch where terminal_id = t.id;
      elsif lease.expires_at <= now() then
        perform public.wayne_release_pos_reader_attempt(lease.payment_id, 'RELEASED_FOR_NEXT_SALE', null);
      else
        raise exception 'The reader is showing another sale right now. Cancel it on that screen or wait a few seconds.' using errcode = '55P03';
      end if;
    end if;$new$);
  if revised = definition or revised not like '%RELEASED_FOR_NEXT_SALE%' or revised not like '%lease public.pos_reader_dispatch%rowtype;%' then
    raise exception 'Unrecognized reader guard in %', target;
  end if;
  execute revised;
end
$migration$;

-- 3. Keep Payarc's exact reply whenever it is not a final answer, once per
-- distinct status, so an unknown reply can be read and taught to the POS.
create function public.wayne_record_payarc_reply(target_payment_id uuid, reply jsonb, reply_status text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  p public.payments%rowtype;
  stored jsonb := reply;
begin
  select * into p from public.payments where id=target_payment_id;
  if not found then return false; end if;
  if exists (select 1 from public.order_events where order_id=p.order_id and event_type='payment.payarc_reply'
      and metadata->>'payment_id'=p.id::text and metadata->>'status' is not distinct from left(reply_status,80)) then
    return false;
  end if;
  if octet_length(coalesce(reply::text,'')) > 6000 then stored := jsonb_build_object('truncated', left(reply::text, 6000)); end if;
  insert into public.order_events(workspace_id,order_id,event_type,metadata)
  values(p.workspace_id,p.order_id,'payment.payarc_reply',
    jsonb_build_object('payment_id',p.id,'status',left(reply_status,80),'payarc_said',stored));
  return true;
end $$;
revoke all on function public.wayne_record_payarc_reply(uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.wayne_record_payarc_reply(uuid,jsonb,text) to service_role;

-- 4. A released attempt that Payarc later confirms was never charged.
create function public.wayne_close_released_reader_attempt(target_payment_id uuid, final_status text)
returns boolean language plpgsql security definer set search_path='' as $$
declare p public.payments%rowtype;
begin
  select * into p from public.payments where id=target_payment_id for update;
  if not found or p.status not in ('voided','failed') or p.captured_at is not null
    or p.provider_status not in ('RELEASED_UNCONFIRMED','UNCONFIRMED_RELEASED') then return false; end if;
  update public.payments set provider_status=left(coalesce(final_status,'NOT_CHARGED'),80), updated_at=now() where id=p.id;
  update public.pos_payment_recovery set phase='resolved', code=left('CONFIRMED_'||coalesce(final_status,'NOT_CHARGED'),80),
    worker_token=null, worker_expires_at=null, updated_at=now() where payment_id=p.id;
  insert into public.order_events(workspace_id,order_id,event_type,metadata)
  values(p.workspace_id,p.order_id,'payment.reader_release_confirmed',jsonb_build_object('payment_id',p.id,'status',final_status));
  return true;
end $$;
revoke all on function public.wayne_close_released_reader_attempt(uuid,text) from public,anon,authenticated;
grant execute on function public.wayne_close_released_reader_attempt(uuid,text) to service_role;

-- 5. The worker keeps checking released attempts (2 days) as well as pending ones.
create or replace function public.wayne_claim_pos_payment_recovery(job_token uuid)
returns setof uuid language sql security definer set search_path='' as $$
  with due as (
    select r.payment_id from public.pos_payment_recovery r join public.payments p on p.id=r.payment_id
    where r.phase<>'resolved' and r.next_check_at<=now()
      and (r.worker_expires_at is null or r.worker_expires_at<=now())
      and (p.status='pending' or (r.phase='review' and p.status in ('voided','failed') and p.captured_at is null
        and p.provider_status in ('RELEASED_UNCONFIRMED','UNCONFIRMED_RELEASED') and p.created_at > now()-interval '2 days'))
    order by r.next_check_at limit 6 for update of r skip locked
  )
  update public.pos_payment_recovery r
  set worker_token=job_token,worker_expires_at=now()+interval '2 minutes',checks=r.checks+1
  from due where r.payment_id=due.payment_id
  returning r.payment_id;
$$;

-- 6. A cancelled attempt also moves to review after five checks.
create or replace function public.wayne_finish_pos_payment_recovery(job_token uuid,target_payment_id uuid,error_code text)
returns void language sql security definer set search_path='' as $$
  update public.pos_payment_recovery set
    phase=case when checks>=5 then 'review' else phase end,
    code=left(coalesce(error_code,code),80),updated_at=now(),worker_token=null,worker_expires_at=null,
    next_check_at=now()+make_interval(secs=>least(3600,15 * (1 << least(checks,8))))
  where payment_id=target_payment_id and worker_token=job_token and phase<>'resolved';
$$;

-- 7. Red alerts the counter can clear once the extra charge is refunded by hand.
create function public.wayne_mark_pos_payment_alert_handled(target_payment_id uuid, actor_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare p public.payments%rowtype;
begin
  select * into p from public.payments where id=target_payment_id;
  if not found then return false; end if;
  update public.pos_payment_recovery set overpaid_cents=0, phase='resolved', code='HANDLED_BY_STAFF',
    worker_token=null, worker_expires_at=null, updated_at=now()
  where payment_id=p.id and (overpaid_cents>0 or code like 'CHECK\_%');
  if not found then return false; end if;
  insert into public.order_events(workspace_id,order_id,event_type,actor_user_id,metadata)
  values(p.workspace_id,p.order_id,'payment.alert_handled',actor_id,jsonb_build_object('payment_id',p.id));
  return true;
end $$;
revoke all on function public.wayne_mark_pos_payment_alert_handled(uuid,uuid) from public,anon,authenticated;
grant execute on function public.wayne_mark_pos_payment_alert_handled(uuid,uuid) to service_role;

-- 8. Anything already stuck: expired reader locks are released now, and
-- attempts freed by hand are checked again straight away.
do $backfill$
declare stuck record;
begin
  for stuck in select d.payment_id from public.pos_reader_dispatch d join public.payments p on p.id=d.payment_id
    where d.expires_at<=now() and p.status='pending' loop
    perform public.wayne_release_pos_reader_attempt(stuck.payment_id,'RELEASED_BY_MIGRATION',null);
  end loop;
  delete from public.pos_reader_dispatch d where not exists (select 1 from public.payments p where p.id=d.payment_id and p.status='pending');
end
$backfill$;
update public.pos_payment_recovery r set phase='review', next_check_at=now(), checks=0, worker_token=null, worker_expires_at=null
from public.payments p
where p.id=r.payment_id and p.provider_status in ('RELEASED_UNCONFIRMED','UNCONFIRMED_RELEASED')
  and p.captured_at is null and p.created_at > now()-interval '2 days';
