-- Preserve ledger states and short transactional balance checks. A pending row
-- never reserves an order, a tip, or its balance.
create function public.wayne_check_pos_tender_acknowledgement(target_order_id uuid, actor_id uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
  if exists (
    select 1 from public.payments p where p.order_id=target_order_id and p.status='pending'
      and not exists (
        select 1 from public.order_events e where e.order_id=target_order_id
          and e.actor_user_id=actor_id and e.event_type='payment.alternative_tender_acknowledged'
          and (e.metadata->'unresolved_payment_ids') ? p.id::text
      )
  ) then
    raise exception 'Confirm the earlier payment warning to continue with another tender.' using errcode='PWA01';
  end if;
end $$;
revoke all on function public.wayne_check_pos_tender_acknowledgement(uuid,uuid) from public,anon,authenticated;

do $migration$
declare
  target regprocedure;
  definition text;
  revised text;
  tip_guard constant text := $tip$  if exists (select 1 from public.payments p where p.order_id = v_order.id and p.status = 'pending') then
    if v_tip = v_order.tip_cents then
      return jsonb_build_object('tip_cents', v_order.tip_cents, 'total_cents', v_order.total_cents);
    end if;
    raise exception 'A card payment is being processed for this order, so its amount is locked. Check the card before changing the tip.' using errcode = '22023';
  end if;$tip$;
  guard constant text := $rx$[[:blank:]]*if exists[[:space:]]*\([^;]*status[[:space:]]*=[[:space:]]*'pending'[^;]*\)[[:space:]]*then[[:space:]]*raise exception '(A payment is already open on this order|A card payment is in progress[^']*|A card payment is being processed for this order[^']*)'[^;]*;[[:space:]]*end if;[[:blank:]]*\n?$rx$;
begin
  for target in
    select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace
    and proname in ('wayne_begin_payment', 'wayne_take_cash_payment', 'wayne_record_card_payment',
      'wayne_pos_test_card_payment', 'wayne_pos_add_items', 'wayne_pos_edit_items', 'wayne_pos_set_tip',
      'wayne_pos_change_fulfillment')
  loop
    definition := pg_get_functiondef(target);
    revised := regexp_replace(replace(definition, tip_guard, ''), guard, '', 'gi');
    if revised ~* 'payment is (already open|in progress|being processed)' then
      raise exception 'Unrecognized checkout guard in %', target;
    end if;
    if target = 'public.wayne_begin_payment(jsonb)'::regprocedure then
      revised := replace(revised,$old$  insert into public.payments (order_id,$old$,
        $new$  perform public.wayne_check_pos_tender_acknowledgement(order_row.id,auth.uid());
  insert into public.payments (order_id,$new$);
      if revised not like '%perform public.wayne_check_pos_tender_acknowledgement%' then
        raise exception 'Unrecognized payment insert in %',target;
      end if;
    end if;
    if revised <> definition then execute revised; end if;
  end loop;

  target := 'public.wayne_begin_payarc_payment(uuid,uuid,text,integer,integer,uuid)'::regprocedure;
  definition := pg_get_functiondef(target);
  revised := regexp_replace(definition,
    $rx$if exists[[:space:]]*\(select 1 from public.payments where order_id[[:space:]]*=[[:space:]]*o.id and status[[:space:]]*=[[:space:]]*'pending'\)$rx$,
    $new$if actor_id is not null then perform public.wayne_check_pos_tender_acknowledgement(o.id,actor_id); end if;
 if actor_id is null and exists(select 1 from public.payments where order_id=o.id and status='pending' and metadata->>'entry'='online')$new$, 'i');
  if revised = definition then raise exception 'Unrecognized keyed-payment guard in %', target; end if;
  execute revised;
end;
$migration$;

-- The lease protects the physical device during dispatch. Unconfirmed ownership
-- remains as a recovery record after expiry. Connectivity by itself is not idle.
create table public.pos_reader_dispatch (
  terminal_id uuid primary key references public.payment_terminals(id),
  payment_id uuid not null unique references public.payments(id) deferrable initially deferred,
  expires_at timestamptz not null
);
alter table public.pos_reader_dispatch enable row level security;
revoke all on public.pos_reader_dispatch from public, anon, authenticated;
grant select on public.pos_reader_dispatch to service_role;

insert into public.pos_reader_dispatch(terminal_id, payment_id, expires_at)
select distinct on (terminal_id) terminal_id, id, created_at + interval '45 seconds'
from public.payments
where terminal_id is not null and status='pending' and metadata->>'entry'='payarc_connect'
order by terminal_id, created_at desc, id desc;

create or replace function public.wayne_begin_payarc_connect_payment(
  target_connection_id uuid, target_order_id uuid, target_terminal_id uuid, target_location_id uuid,
  terminal_serial text, request_key text, expected_cents integer, split_cents integer, actor_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c public.payment_connections%rowtype;
  o public.orders%rowtype;
  t public.payment_terminals%rowtype;
  p public.payments%rowtype;
  already_paid integer;
  due integer;
  tip integer;
  tax integer;
  reused boolean := false;
begin
  select * into c from public.payment_connections
  where id = target_connection_id and provider = 'payarc' and status = 'connected'
    and purpose in ('online', 'counter_and_online') and (location_id is null or location_id = target_location_id);
  if not found then raise exception 'Payarc merchant connection is unavailable' using errcode = '22023'; end if;
  if actor_id is null or char_length(request_key) not between 16 and 160
    or terminal_serial !~ '^[0-9]{10}$' then
    raise exception 'Invalid reader request' using errcode = '22023';
  end if;
  select * into o from public.orders where id = target_order_id and workspace_id = c.workspace_id
    and location_id = target_location_id for update;
  if not found or o.is_test or o.status in ('cancelled', 'draft', 'payment_pending') or o.payment_status in ('refunded', 'partially_refunded') then
    raise exception 'Order is not payable' using errcode = '22023';
  end if;
  select * into t from public.payment_terminals where id = target_terminal_id and workspace_id = o.workspace_id
    and location_id = o.location_id and status = 'active' and terminal_type = 'provider_reader'
    and device_id = terminal_serial for update;
  if not found then raise exception 'Card reader is not registered for this location' using errcode = '22023'; end if;

  select * into p from public.payments where idempotency_key = request_key;
  if found then
    if p.order_id <> o.id or p.terminal_id is distinct from t.id or p.metadata->>'entry' is distinct from 'payarc_connect'
      or p.amount_cents <> expected_cents then raise exception 'Reader request changed' using errcode = '40001'; end if;
    reused := true;
  end if;

  if not reused then
    already_paid := public.wayne_order_paid_cents(o.id);
    due := o.total_cents - already_paid;
    if expected_cents is null or expected_cents <= 0 or expected_cents > due
      or expected_cents <> coalesce(split_cents, due) then
      raise exception 'The order total changed. Review it before charging.' using errcode = '40001';
    end if;
    -- This guard is scoped to the reader. Orders and alternative tenders
    -- remain available while the previous command is investigated.
    if exists (select 1 from public.pos_reader_dispatch where terminal_id = t.id) then
      raise exception 'The reader is finishing an earlier payment. Use another tender or check the reader.' using errcode = '55P03';
    end if;

    perform public.wayne_check_pos_tender_acknowledgement(o.id,actor_id);
    tip := case when already_paid = 0 and expected_cents = o.total_cents then o.tip_cents else 0 end;
    tax := case when already_paid = 0 and expected_cents = o.total_cents then o.tax_cents else 0 end;
    p.id := gen_random_uuid();
    insert into public.payments (id, workspace_id, location_id, order_id, terminal_id, provider, method,
      amount_cents, status, idempotency_key, created_by_user_id, metadata)
    values (p.id, o.workspace_id, o.location_id, o.id, t.id, 'payarc', 'card', expected_cents, 'pending', request_key, actor_id,
      jsonb_build_object('entry', 'payarc_connect', 'environment', c.environment, 'payarc_connection_id', c.id,
        'payarc_connect_serial', terminal_serial, 'payarc_connect_ref', right(replace(p.id::text, '-', ''), 16),
        'payarc_connect_tip_cents', tip, 'payarc_connect_tax_cents', tax))
    returning * into p;
    insert into public.pos_reader_dispatch(terminal_id, payment_id, expires_at)
    values (t.id, p.id, now() + interval '45 seconds');
    insert into public.order_events (workspace_id, order_id, event_type, actor_user_id, metadata)
    values (o.workspace_id, o.id, 'payment.started', actor_id,
      jsonb_build_object('payment_id', p.id, 'provider', p.provider, 'entry', 'payarc_connect', 'amount_cents', p.amount_cents));
  end if;

  return jsonb_build_object('id', p.id, 'terminal_checkout_id', p.terminal_checkout_id, 'status', p.status,
    'amount_cents', p.amount_cents, 'metadata', p.metadata, 'duplicate', reused);
end $$;

create table public.pos_payment_recovery (
  payment_id uuid primary key references public.payments(id),
  phase text not null check (phase in ('created', 'submitted', 'awaiting_customer', 'processing', 'unknown', 'cancel_requested', 'review', 'resolved')),
  updated_at timestamptz not null default now(),
  next_check_at timestamptz not null default now() + interval '15 seconds',
  checks integer not null default 0,
  worker_token uuid,
  worker_expires_at timestamptz,
  code text,
  sale_fingerprint text,
  sale_replayed_at timestamptz,
  overpaid_cents integer not null default 0
);
alter table public.pos_payment_recovery enable row level security;
revoke all on public.pos_payment_recovery from public, anon, authenticated;
grant select on public.pos_payment_recovery to service_role;
create index pos_payment_recovery_due_idx on public.pos_payment_recovery(next_check_at) where phase <> 'resolved';

create function public.wayne_track_pos_payment_recovery()
returns trigger language plpgsql security definer set search_path='' as $$
declare
  outstanding uuid[];
  excess integer;
begin
  if new.order_id is null then return new; end if;
  if tg_op = 'INSERT' then
    if new.provider='payarc' and new.metadata->>'entry' in ('payarc_connect', 'pos_keyed_card') and new.status='pending' then
      insert into public.pos_payment_recovery(payment_id, phase) values (new.id, 'created')
      on conflict (payment_id) do nothing;
    end if;
    if new.status in ('pending', 'authorized', 'captured') and
      (new.created_by_user_id is not null or new.metadata->>'entry' in ('payarc_connect', 'pos_keyed_card')) then
      select array_agg(p.id order by p.created_at) into outstanding from public.payments p
      where p.order_id=new.order_id and p.id<>new.id and p.status='pending';
      if outstanding is not null then
        insert into public.order_events(workspace_id,order_id,event_type,actor_user_id,metadata)
        values(new.workspace_id,new.order_id,'payment.alternative_tender_started',new.created_by_user_id,
          jsonb_build_object('payment_id',new.id,'method',new.method,'unresolved_payment_ids',outstanding));
      end if;
    end if;
  elsif new.status <> old.status and new.status <> 'pending' then
    delete from public.pos_reader_dispatch where payment_id=new.id;
    update public.pos_payment_recovery set phase='resolved', updated_at=now(), code=new.provider_status,
      worker_token=null, worker_expires_at=null where payment_id=new.id;
  end if;

  -- Preserve the actual charge, even if another tender paid first. Flag the
  -- exact excess atomically for the back office instead of rewriting the sale.
  if new.status='captured' and (tg_op='INSERT' or old.status is distinct from new.status) then
    select greatest(public.wayne_order_paid_cents(new.order_id)-o.total_cents,0) into excess
    from public.orders o where o.id=new.order_id;
    if excess > 0 then
      insert into public.pos_payment_recovery(payment_id,phase,code,overpaid_cents)
      values(new.id,'resolved','OVERPAYMENT',excess)
      on conflict(payment_id) do update set overpaid_cents=excluded.overpaid_cents,code=excluded.code,updated_at=now();
      insert into public.order_events(workspace_id,order_id,event_type,actor_user_id,metadata)
      values(new.workspace_id,new.order_id,'payment.overpayment_review',new.created_by_user_id,
        jsonb_build_object('payment_id',new.id,'overpaid_cents',excess));
    end if;
  end if;
  return new;
end $$;
revoke all on function public.wayne_track_pos_payment_recovery() from public, anon, authenticated;
create trigger track_pos_payment_recovery after insert or update of status on public.payments
for each row execute function public.wayne_track_pos_payment_recovery();

insert into public.pos_payment_recovery(payment_id,phase,next_check_at)
select id,'unknown',now() from public.payments where provider='payarc' and status='pending'
  and metadata->>'entry' in ('payarc_connect','pos_keyed_card')
on conflict(payment_id) do nothing;

create function public.wayne_note_pos_payment(target_payment_id uuid, next_phase text, error_code text default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  p public.payments%rowtype;
  previous public.pos_payment_recovery%rowtype;
begin
  select * into p from public.payments where id=target_payment_id for update;
  if not found or p.status <> 'pending' then return false; end if;
  select * into previous from public.pos_payment_recovery where payment_id=target_payment_id;
  if not found or previous.phase='resolved' then return false; end if;
  if next_phase='cancel_requested' and previous.phase='created' and p.metadata->>'entry'='payarc_connect' then
    perform public.wayne_settle_payment(jsonb_build_object('payment_id',p.id,'status','voided',
      'provider_status','CANCELLED_BEFORE_DISPATCH','failure_reason','Cashier cancelled before the sale was sent to Payarc.'));
    return true;
  end if;
  update public.pos_payment_recovery
  set phase=case when phase in ('cancel_requested','review') and next_phase not in ('cancel_requested','review') then phase else next_phase end,
    updated_at=now(), code=left(error_code,80)
  where payment_id=target_payment_id and phase<>'resolved';
  if not found then return false; end if;
  if (error_code is not null or next_phase='cancel_requested') and
    (previous.code is distinct from error_code or previous.phase is distinct from next_phase) then
    insert into public.order_events(workspace_id,order_id,event_type,metadata)
    values(p.workspace_id,p.order_id,'payment.recovery_update',
      jsonb_build_object('payment_id',p.id,'phase',next_phase,'code',left(error_code,80)));
  end if;
  return true;
end $$;

create function public.wayne_claim_pos_payment_recovery(job_token uuid)
returns setof uuid language sql security definer set search_path='' as $$
  with due as (
    select r.payment_id from public.pos_payment_recovery r join public.payments p on p.id=r.payment_id
    where p.status='pending' and r.phase<>'resolved' and r.next_check_at<=now()
      and (r.worker_expires_at is null or r.worker_expires_at<=now())
    order by r.next_check_at limit 6 for update of r skip locked
  )
  update public.pos_payment_recovery r
  set worker_token=job_token,worker_expires_at=now()+interval '2 minutes',checks=r.checks+1
  from due where r.payment_id=due.payment_id
  returning r.payment_id;
$$;

create function public.wayne_finish_pos_payment_recovery(job_token uuid,target_payment_id uuid,error_code text)
returns void language sql security definer set search_path='' as $$
  update public.pos_payment_recovery set
    phase=case when checks>=5 and phase<>'cancel_requested' then 'review' else phase end,
    code=left(coalesce(error_code,code),80),updated_at=now(),worker_token=null,worker_expires_at=null,
    next_check_at=now()+make_interval(secs=>least(3600,15 * (1 << least(checks,8))))
  where payment_id=target_payment_id and worker_token=job_token and phase<>'resolved';
$$;

revoke all on function public.wayne_note_pos_payment(uuid,text,text),
  public.wayne_claim_pos_payment_recovery(uuid),public.wayne_finish_pos_payment_recovery(uuid,uuid,text)
from public,anon,authenticated;
grant execute on function public.wayne_note_pos_payment(uuid,text,text),
  public.wayne_claim_pos_payment_recovery(uuid),public.wayne_finish_pos_payment_recovery(uuid,uuid,text)
to service_role;

insert into public.scheduled_job_tokens(name,token)
values('pos_payment_recovery',replace(gen_random_uuid()::text||gen_random_uuid()::text,'-',''))
on conflict(name) do nothing;

create function public.wayne_call_pos_payment_recovery()
returns bigint language plpgsql security definer set search_path='' as $$
declare
  secret text;
  job_request bigint;
begin
  if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then return null; end if;
  select token into secret from public.scheduled_job_tokens where name='pos_payment_recovery';
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 60000)'
    into job_request using 'https://app.hanafymedia.com/api/pos/payment-recovery/worker','{}'::jsonb,
    jsonb_build_object('content-type','application/json','x-wayne-job-token',secret);
  return job_request;
end $$;
revoke all on function public.wayne_call_pos_payment_recovery() from public,anon,authenticated;

do $cron$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null then
    perform cron.schedule('wayne-pos-payment-recovery','* * * * *','select public.wayne_call_pos_payment_recovery()');
  end if;
end
$cron$;

-- Return only the verified duplicate portion of the late Payarc capture.
-- Conflicting ledger activity stays in the review queue.
create function public.wayne_prepare_pos_excess_refund(target_payment_id uuid)
returns setof public.refunds language plpgsql security definer set search_path='' as $$
declare
  p public.payments%rowtype;
  o public.orders%rowtype;
  existing public.refunds%rowtype;
  allocation_id uuid;
  reason_text constant text := 'Duplicate POS payment after alternative tender';
  retained integer;
  excess integer;
  refund_key text := 'pos-excess-' || target_payment_id::text;
begin
  select * into p from public.payments where id=target_payment_id for update;
  if not found or p.provider<>'payarc' or p.status<>'captured' or p.provider_payment_id is null
     or p.metadata->>'entry' not in ('payarc_connect','pos_keyed_card') then return; end if;
  select * into o from public.orders where id=p.order_id for update;
  select * into existing from public.refunds where idempotency_key=refund_key;
  if found then return next existing; return; end if;
  if o.status='cancelled' or o.payment_status<>'paid' or coalesce((p.metadata->>'void_requested')::boolean,false) then return; end if;
  if not exists (select 1 from public.pos_payment_recovery where payment_id=p.id and overpaid_cents>0)
    or exists (select 1 from public.refunds where order_id=o.id and status in ('pending','completed'))
    then return; end if;
  select coalesce(sum(amount_cents),0) into retained from public.payments
    where order_id=o.id and status='captured' and id<>p.id;
  excess := least(p.amount_cents, retained+p.amount_cents-o.total_cents);
  if excess<=0 then return; end if;
  insert into public.payment_refund_requests(payment_id,workspace_id,order_id,idempotency_key,amount_cents,tip_cents,reason)
  values(p.id,o.workspace_id,o.id,refund_key,excess,0,reason_text) returning id into allocation_id;
  insert into public.refunds(payment_id,order_id,workspace_id,location_id,amount_cents,tip_cents,
    reason,status,idempotency_key,allocation_request_id,provider_payment_id)
  values(p.id,o.id,o.workspace_id,o.location_id,excess,0,reason_text,'pending',refund_key,allocation_id,p.provider_payment_id)
  returning * into existing;
  return next existing;
end $$;

create function public.wayne_finish_pos_excess_refund(target_payment_id uuid)
returns void language plpgsql security definer set search_path='' as $$
declare
  r public.refunds%rowtype;
begin
  select * into r from public.refunds where idempotency_key='pos-excess-'||target_payment_id::text and status='completed';
  if not found then return; end if;
  update public.orders o set payment_status=case when public.wayne_order_paid_cents(o.id)>=o.total_cents then 'paid' else 'unpaid' end
  where o.id=r.order_id and o.status<>'cancelled' and not exists (
    select 1 from public.refunds other where other.order_id=o.id and other.status='completed'
      and other.id<>r.id and other.idempotency_key is distinct from 'pos-excess-'||other.payment_id::text
  );
  update public.pos_payment_recovery set overpaid_cents=0, code='DUPLICATE_REFUNDED',
    worker_token=null,worker_expires_at=null,updated_at=now() where payment_id=target_payment_id;
end $$;

-- Complete payment/refund accounting in the same transaction, whether the
-- authoritative refund confirmation comes from a webhook or the worker.
create function public.wayne_complete_pos_excess_refund()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.status='completed' and old.status is distinct from new.status and new.idempotency_key='pos-excess-'||new.payment_id::text then
    perform public.wayne_finish_pos_excess_refund(new.payment_id);
  end if;
  return new;
end $$;
-- The existing settlement function sets the refund status before updating the
-- order. Defer this trigger until both writes have completed.
create constraint trigger complete_pos_excess_refund after update on public.refunds
deferrable initially deferred for each row execute function public.wayne_complete_pos_excess_refund();

create function public.wayne_claim_pos_excess_refunds(job_token uuid)
returns setof uuid language sql security definer set search_path='' as $$
  with due as (
    select r.payment_id from public.pos_payment_recovery r join public.payments p on p.id=r.payment_id
    where p.provider='payarc' and p.status='captured' and r.overpaid_cents>0
      and r.next_check_at<=now() and (r.worker_expires_at is null or r.worker_expires_at<=now())
    order by r.next_check_at limit 2 for update of r skip locked
  )
  update public.pos_payment_recovery r set worker_token=job_token,
    worker_expires_at=now()+interval '2 minutes',next_check_at=now()+interval '15 minutes'
  from due where r.payment_id=due.payment_id returning r.payment_id;
$$;
revoke all on function public.wayne_prepare_pos_excess_refund(uuid),public.wayne_finish_pos_excess_refund(uuid),
  public.wayne_complete_pos_excess_refund(),public.wayne_claim_pos_excess_refunds(uuid) from public,anon,authenticated;
grant execute on function public.wayne_prepare_pos_excess_refund(uuid),public.wayne_finish_pos_excess_refund(uuid),
  public.wayne_claim_pos_excess_refunds(uuid) to service_role;

-- A verified later capture may supersede a non-capture, but never resurrect
-- a charge previously captured and later voided.
do $migration$
declare
  target regprocedure;
  definition text;
  revised text;
begin
  target := 'public.wayne_settle_payment(jsonb)'::regprocedure;
  definition := pg_get_functiondef(target);
  revised := replace(definition, $old$or payment_row.status in ('failed', 'voided') then$old$,
    $new$or (payment_row.status in ('failed', 'voided') and not (
       next_status='captured' and payment_row.provider='payarc' and payment_row.captured_at is null
       and coalesce((payload->>'verified_payarc_capture')::boolean,false))) then$new$);
  if revised=definition then raise exception 'Review Payarc capture transition in %',target; end if;
  execute revised;

  target := 'public.wayne_settle_payarc_connect_payment(uuid,jsonb)'::regprocedure;
  definition := pg_get_functiondef(target);
  revised := replace(definition,$old$if p.status <> 'pending' then return p.status; end if;$old$,
    $new$if p.status <> 'pending' and not (outcome='captured' and p.status in ('failed','voided') and p.captured_at is null) then return p.status; end if;$new$);
  revised := replace(revised,$old$'status', outcome,$old$,$new$'status', outcome, 'verified_payarc_capture', outcome='captured',$new$);
  if revised=definition then raise exception 'Review PAX capture transition in %',target; end if;
  execute revised;

  target := 'public.wayne_settle_payarc_payment(uuid,jsonb)'::regprocedure;
  definition := pg_get_functiondef(target);
  revised := replace(definition,$old$or p.status in ('voided','failed') then$old$,
    $new$or (p.status in ('voided','failed') and not (outcome='captured' and p.captured_at is null)) then$new$);
  revised := replace(revised,$old$'status',outcome,'provider_status'$old$,
    $new$'status',outcome,'verified_payarc_capture',outcome='captured','provider_status'$new$);
  if revised=definition then raise exception 'Review keyed Payarc capture transition in %',target; end if;
  execute revised;
end
$migration$;

create function public.wayne_close_verified_pos_attempt(target_payment_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare p public.payments%rowtype;
begin
  select * into p from public.payments where id=target_payment_id for update;
  if not found or not public.wayne_has_permission('payments.manage') or
    not coalesce(public.hanafy_can_access_workspace_data(p.workspace_id,array['payments.manage']),false)
    then raise exception 'Payment management permission required' using errcode='42501'; end if;
  if p.status<>'pending' or p.provider<>'payarc' or p.metadata->>'entry' not in ('payarc_connect','pos_keyed_card')
    or p.provider_payment_id is not null or p.authorized_at is not null or p.captured_at is not null then return false; end if;
  perform public.wayne_settle_payment(jsonb_build_object('payment_id',p.id,'status','voided',
    'provider_status','OPERATOR_VERIFIED_NO_CHARGE','failure_reason','Manager confirmed no approval in Payarc and the device is idle.'));
  insert into public.order_events(workspace_id,order_id,event_type,actor_user_id,metadata)
  values(p.workspace_id,p.order_id,'payment.recovery_verified',auth.uid(),jsonb_build_object('payment_id',p.id));
  return true;
end $$;
revoke all on function public.wayne_close_verified_pos_attempt(uuid) from public,anon;
grant execute on function public.wayne_close_verified_pos_attempt(uuid) to authenticated;

-- Claim the one permitted submission before calling Payarc. Recovery and
-- submission lock the attempt in the same order, so a crashed pre-dispatch
-- request can be proven unsent without racing a late server invocation.
create function public.wayne_claim_pos_reader_submission(target_payment_id uuid,sale_fingerprint text)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  perform 1 from public.payments where id=target_payment_id and status='pending' for update;
  if not found then return false; end if;
  if sale_fingerprint is null or sale_fingerprint !~ '^[0-9a-f]{64}$' then return false; end if;
  update public.pos_payment_recovery r set phase='submitted',updated_at=now(),sale_fingerprint=wayne_claim_pos_reader_submission.sale_fingerprint
  where r.payment_id=target_payment_id and r.phase='created' and exists (
    select 1 from public.pos_reader_dispatch d where d.payment_id=r.payment_id and d.expires_at>now()
  );
  return found;
end $$;

create function public.wayne_expire_unsent_pos_reader_attempt(target_payment_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  perform 1 from public.payments where id=target_payment_id and status='pending' and terminal_checkout_id is null for update;
  if not found or not exists (
    select 1 from public.pos_payment_recovery r join public.pos_reader_dispatch d using(payment_id)
    where r.payment_id=target_payment_id and r.phase='created' and d.expires_at<=now()
  ) then return false; end if;
  perform public.wayne_settle_payment(jsonb_build_object('payment_id',target_payment_id,'status','failed',
    'provider_status','DISPATCH_NEVER_CLAIMED','failure_reason','The previous request stopped before sending a sale to Payarc.'));
  return true;
end $$;
revoke all on function public.wayne_claim_pos_reader_submission(uuid,text),public.wayne_expire_unsent_pos_reader_attempt(uuid)
from public,anon,authenticated;
grant execute on function public.wayne_claim_pos_reader_submission(uuid,text),public.wayne_expire_unsent_pos_reader_attempt(uuid)
to service_role;

create function public.wayne_claim_pos_reader_replay(target_payment_id uuid,sale_fingerprint text)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  perform 1 from public.payments where id=target_payment_id and status='pending'
    and terminal_checkout_id is null for update;
  if not found then return false; end if;
  update public.pos_payment_recovery r set phase='submitted',code='IDEMPOTENT_REPLAY',updated_at=now(),sale_replayed_at=now()
  where r.payment_id=target_payment_id and r.phase in ('submitted','unknown')
    and r.sale_replayed_at is null and r.sale_fingerprint=wayne_claim_pos_reader_replay.sale_fingerprint
    and exists(select 1 from public.pos_reader_dispatch d where d.payment_id=r.payment_id and d.expires_at>now());
  return found;
end $$;
revoke all on function public.wayne_claim_pos_reader_replay(uuid,text) from public,anon,authenticated;
grant execute on function public.wayne_claim_pos_reader_replay(uuid,text) to service_role;

-- Automatic refunds must still be correct at the moment the processor
-- submission is claimed. An order can change after the refund was allocated.
create or replace function public.wayne_claim_payarc_refund(target_refund_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  allocation public.refunds%rowtype;
  charged public.payments%rowtype;
  ticket public.orders%rowtype;
  captured integer;
  other_refunds integer;
begin
  select * into allocation from public.refunds where id=target_refund_id;
  if not found then return false; end if;
  if allocation.idempotency_key='pos-excess-'||allocation.payment_id::text then
    select * into charged from public.payments where id=allocation.payment_id for update;
    select * into ticket from public.orders where id=allocation.order_id for update;
    if charged.status is distinct from 'captured' or charged.provider_payment_id is distinct from allocation.provider_payment_id
       or ticket.payment_status is distinct from 'paid' or ticket.status='cancelled'
       or coalesce((charged.metadata->>'void_requested')::boolean,false) then return false; end if;
    select coalesce(sum(amount_cents),0) into captured from public.payments where order_id=ticket.id and status='captured';
    select coalesce(sum(amount_cents),0) into other_refunds from public.refunds
    where order_id=ticket.id and id<>allocation.id and status in ('pending','completed');
    if captured-other_refunds-allocation.amount_cents<ticket.total_cents then return false; end if;
  end if;
  update public.refunds r set payarc_submitted_at=now() from public.payments p
  where r.id=target_refund_id and r.payment_id=p.id and p.provider='payarc' and r.status='pending' and r.payarc_submitted_at is null;
  return found;
end $$;

create table public.pos_payment_recovery_heartbeat (
  singleton boolean primary key default true check(singleton),
  ran_at timestamptz not null default now(),
  checked_attempts integer not null,
  checked_refunds integer not null
);
alter table public.pos_payment_recovery_heartbeat enable row level security;
revoke all on public.pos_payment_recovery_heartbeat from public,anon,authenticated;
grant select,insert,update on public.pos_payment_recovery_heartbeat to service_role;

-- A slow original login may fail after the cashier has already taken over
-- the unsent attempt. Only the still-unclaimed attempt can be failed here.
create function public.wayne_fail_unsent_reader_login(target_payment_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  perform 1 from public.payments where id=target_payment_id and status='pending' for update;
  if not found or not exists(select 1 from public.pos_payment_recovery
    where payment_id=target_payment_id and phase='created') then return false; end if;
  perform public.wayne_settle_payarc_connect_payment(target_payment_id, jsonb_build_object(
    'status','failed','provider_status','LOGIN_FAILED','failure_reason','Payarc Connect could not sign in before sending the sale.'));
  return true;
end $$;
revoke all on function public.wayne_fail_unsent_reader_login(uuid) from public,anon,authenticated;
grant execute on function public.wayne_fail_unsent_reader_login(uuid) to service_role;
