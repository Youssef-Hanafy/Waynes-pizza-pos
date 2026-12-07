alter table public.print_jobs drop constraint print_jobs_job_type_check;
alter table public.print_jobs add constraint print_jobs_job_type_check
  check (job_type in ('kitchen_ticket', 'online_order', 'delivery_receipt', 'receipt_request',
    'drawer_kick', 'tip_slip', 'kitchen_addition', 'delivery_receipt_update'));

-- Registers already open during a release know how to print a receipt request.
-- Keep the real queue type for history and return that supported type on claim.
do $$
declare
  definition text := pg_get_functiondef('public.wayne_claim_print_job(text,text)'::regprocedure);
  revised text;
begin
  revised := replace(definition, 'return to_jsonb(job);', $body$
    if job.job_type = 'delivery_receipt_update' then
      return to_jsonb(job) || jsonb_build_object('job_type', 'receipt_request');
    end if;
    return to_jsonb(job);
  $body$);
  if revised = definition then raise exception 'Receipt compatibility claim did not match'; end if;
  execute revised;
end;
$$;

create function public.wayne_queue_updated_delivery_receipt()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  printer jsonb;
  first_receipt_kind text;
begin
  if new.fulfillment_type <> 'delivery' or new.status = 'cancelled' then
    delete from public.print_jobs
      where order_id = new.id and job_type = 'delivery_receipt_update' and status = 'pending';
    return new;
  end if;

  if old.fulfillment_type <> 'delivery' or old.placed_at is null or new.placed_at is null
    or new.status in ('draft', 'payment_pending') or new.source not in ('phone', 'online', 'pos')
    or new.total_cents = old.total_cents then
    return new;
  end if;

  -- Recording a driver's tip at cashout doesn't need another delivery slip.
  if new.status = 'completed' and new.total_cents - new.tip_cents = old.total_cents - old.tip_cents then
    return new;
  end if;

  select receipt_printer into printer from public.pos_hardware_settings where id;
  if new.source = 'online' then
    if not coalesce((printer ->> 'online_order_slips')::boolean, true) then return new; end if;
    first_receipt_kind := 'online_order';
  else
    if not coalesce((printer ->> 'auto_delivery_receipts')::boolean, true) then return new; end if;
    first_receipt_kind := 'delivery_receipt';
  end if;

  -- The original receipt still waiting to print already reads the current total.
  -- Lock it so a simultaneous claim either sees the edit or gets a follow-up.
  perform 1 from public.print_jobs
    where order_id = new.id and destination = 'receipt' and status = 'pending'
      and job_type = first_receipt_kind
    for update;
  if found then return new; end if;

  insert into public.print_jobs (order_id, destination, job_type, payload, workspace_id, location_id)
  values (new.id, 'receipt', 'delivery_receipt_update', jsonb_build_object(
    'order_number', new.order_number, 'fulfillment_type', new.fulfillment_type, 'delivery_receipt_update', true), new.workspace_id, new.location_id)
  on conflict (order_id, destination, job_type) do update
    set payload = case when print_jobs.status = 'processing'
          then excluded.payload || '{"reprint_after_processing": true}'::jsonb else excluded.payload end,
        status = case when print_jobs.status = 'processing' then 'processing' else 'pending' end,
        created_at = case when print_jobs.status = 'processing' then print_jobs.created_at else now() end,
        attempts = case when print_jobs.status in ('pending', 'processing') then print_jobs.attempts else 0 end,
        lease_token = case when print_jobs.status = 'processing' then print_jobs.lease_token end,
        lease_expires_at = case when print_jobs.status = 'processing' then print_jobs.lease_expires_at end,
        claimed_by = case when print_jobs.status = 'processing' then print_jobs.claimed_by end,
        worker_id = case when print_jobs.status = 'processing' then print_jobs.worker_id end,
        last_error = null, printed_at = null, updated_at = now();
  return new;
end;
$$;

revoke all on function public.wayne_queue_updated_delivery_receipt() from public, anon, authenticated;

create trigger orders_delivery_receipt_update
after update of total_cents, fulfillment_type, status on public.orders
for each row when (old.total_cents is distinct from new.total_cents
  or old.fulfillment_type is distinct from new.fulfillment_type
  or new.status = 'cancelled' and old.status <> 'cancelled')
execute function public.wayne_queue_updated_delivery_receipt();

-- A revision received during a print must preserve that worker's lease. Put the
-- latest receipt back in the queue after the current attempt finishes or releases it.
create function public.wayne_requeue_revised_delivery_receipt()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from public.orders
    where id = new.order_id and fulfillment_type = 'delivery' and status <> 'cancelled') then
    new.status := 'pending';
    new.attempts := 0;
    new.lease_token := null;
    new.lease_expires_at := null;
    new.claimed_by := null;
    new.worker_id := null;
    new.last_error := null;
    new.printed_at := null;
    new.created_at := now();
  end if;
  new.payload := new.payload - 'reprint_after_processing';
  return new;
end;
$$;

revoke all on function public.wayne_requeue_revised_delivery_receipt() from public, anon, authenticated;

create trigger print_jobs_requeue_revised_delivery
before update of status on public.print_jobs
for each row when (old.job_type = 'delivery_receipt_update' and old.status = 'processing'
  and new.status <> 'processing' and old.payload @> '{"reprint_after_processing": true}'::jsonb)
execute function public.wayne_requeue_revised_delivery_receipt();
