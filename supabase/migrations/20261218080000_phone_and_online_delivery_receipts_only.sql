create or replace function public.wayne_queue_online_order_print()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  printer jsonb;
  kind text;
begin
  select * into o from public.orders where id = new.id;
  if not found then return new; end if;

  -- Keep manual requests, cash drawer jobs, and print history.
  delete from public.print_jobs
  where order_id = o.id and destination = 'receipt' and status = 'pending'
    and ((job_type = 'online_order' and (o.fulfillment_type <> 'delivery' or o.source <> 'online'))
      or (job_type in ('delivery_receipt', 'tip_slip') and (o.fulfillment_type <> 'delivery' or o.source <> 'phone')));

  if o.fulfillment_type <> 'delivery' or o.source not in ('online', 'phone')
    or o.placed_at is null or o.status not in ('placed', 'accepted', 'in_kitchen', 'ready')
    or o.offline_printed_at is not null then
    return new;
  end if;

  select receipt_printer into printer from public.pos_hardware_settings where id;
  if o.source = 'online' then
    if coalesce((printer ->> 'online_order_slips')::boolean, true) then kind := 'online_order'; end if;
  elsif coalesce((printer ->> 'auto_delivery_receipts')::boolean, true) then
    kind := 'delivery_receipt';
  end if;
  if kind is null then return new; end if;

  insert into public.print_jobs(order_id, destination, job_type, payload)
  values (o.id, 'receipt', kind, jsonb_build_object(
    'order_number', o.order_number, 'customer_name', o.customer_name_snapshot,
    'fulfillment_type', o.fulfillment_type, 'payment_method', o.payment_method))
  on conflict (order_id, destination, job_type) do nothing;
  return new;
end;
$$;

drop trigger orders_online_order_print on public.orders;
create constraint trigger orders_online_order_print
after insert or update of status, fulfillment_type, source on public.orders
deferrable initially deferred
for each row execute function public.wayne_queue_online_order_print();

create or replace function public.wayne_payment_queues_tip_slip()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
begin
  if new.status <> 'authorized' or new.method <> 'card' or (tg_op = 'UPDATE' and old.status = 'authorized') then
    return new;
  end if;
  select * into o from public.orders where id = new.order_id;
  if not found or o.source <> 'phone' or o.fulfillment_type <> 'delivery' then return new; end if;
  insert into public.print_jobs (order_id, destination, job_type, payload, workspace_id, location_id)
  values (o.id, 'receipt', 'tip_slip', jsonb_build_object(
    'order_number', o.order_number, 'customer_name', o.customer_name_snapshot,
    'fulfillment_type', o.fulfillment_type, 'payment_method', 'card'), o.workspace_id, o.location_id)
  on conflict (order_id, destination, job_type) do nothing;
  return new;
end;
$$;

delete from public.print_jobs as job
using public.orders as o
where job.order_id = o.id and job.destination = 'receipt' and job.status = 'pending'
  and ((job.job_type = 'online_order' and (o.fulfillment_type <> 'delivery' or o.source <> 'online'))
    or (job.job_type in ('delivery_receipt', 'tip_slip') and (o.fulfillment_type <> 'delivery' or o.source <> 'phone')));
