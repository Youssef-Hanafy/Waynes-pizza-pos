-- Delivery receipt updates follow the item edit itself. Tip and total changes
-- alone no longer create receipt jobs.
drop trigger orders_delivery_receipt_update on public.orders;
drop function public.wayne_queue_updated_delivery_receipt();
delete from public.print_jobs where job_type = 'delivery_receipt_update' and status = 'pending';

do $$
declare
  definition text := pg_get_functiondef('public.wayne_pos_edit_items(uuid,jsonb)'::regprocedure);
begin
  if strpos(definition, '  changed integer := 0;') = 0
    or strpos(definition, '    update public.order_items set quantity = change_qty') = 0
    or strpos(definition, '''added_item_ids'', to_jsonb(new_ids),') = 0 then
    raise exception 'Receipt quantity patch did not match wayne_pos_edit_items';
  end if;
  definition := replace(definition, '  changed integer := 0;', '  changed integer := 0;
  previous_qty integer;
  quantity_deltas jsonb := ''{}''::jsonb;');
  definition := replace(definition, '    update public.order_items set quantity = change_qty',
    $patch$    select quantity into previous_qty from public.order_items where id = (change ->> 'id')::uuid and order_id = main.id;
    if previous_qty is not null and change_qty <> previous_qty then
      quantity_deltas := jsonb_set(quantity_deltas, array[change ->> 'id'],
        to_jsonb(coalesce((quantity_deltas ->> (change ->> 'id'))::integer, 0) + change_qty - previous_qty));
    end if;
    update public.order_items set quantity = change_qty$patch$);
  definition := replace(definition, '''added_item_ids'', to_jsonb(new_ids),',
    '''added_item_ids'', to_jsonb(new_ids), ''quantity_deltas'', quantity_deltas,');
  execute definition;
end;
$$;

create function public.wayne_queue_delivery_item_receipt()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  o public.orders%rowtype;
  job public.print_jobs%rowtype;
  queued_quantities jsonb;
  printer jsonb;
  first_receipt_kind text;
  new_ids jsonb := coalesce(new.metadata -> 'added_item_ids', new.metadata -> 'item_ids', '[]'::jsonb);
  quantity_deltas jsonb := coalesce(new.metadata -> 'quantity_deltas', '{}'::jsonb);
  added_quantities jsonb;
  next_payload jsonb;
begin
  select * into o from public.orders where id = new.order_id;
  if not found or o.fulfillment_type <> 'delivery' or o.placed_at is null
    or o.status in ('draft','payment_pending','cancelled') or o.source not in ('phone','online','pos') then return new; end if;

  select receipt_printer into printer from public.pos_hardware_settings where id;
  if o.source = 'online' then
    if not coalesce((printer ->> 'online_order_slips')::boolean, true) then return new; end if;
    first_receipt_kind := 'online_order';
  else
    if not coalesce((printer ->> 'auto_delivery_receipts')::boolean, true) then return new; end if;
    first_receipt_kind := 'delivery_receipt';
  end if;

  -- The original pending receipt will already show every line and the new total.
  perform 1 from public.print_jobs where order_id = o.id and destination = 'receipt'
    and status = 'pending' and job_type in (first_receipt_kind, 'receipt_request') for update;
  if found then return new; end if;

  select * into job from public.print_jobs where order_id = o.id and destination = 'receipt'
    and job_type = 'delivery_receipt_update' for update;
  queued_quantities := case job.status
    when 'pending' then job.payload -> 'item_quantities'
    when 'processing' then job.payload -> 'next_item_quantities'
  end;

  select jsonb_object_agg(id, quantity) into added_quantities from (
    select i.id, case when new_ids ? i.id::text then i.quantity else least(i.quantity,
      coalesce((queued_quantities ->> i.id::text)::integer, 0)
      + coalesce((quantity_deltas ->> i.id::text)::integer, 0)) end quantity
    from public.order_items i where i.order_id = o.id
  ) lines where quantity > 0;

  if added_quantities is null then
    if job.status = 'pending' then
      delete from public.print_jobs where id = job.id;
    elsif job.status = 'processing' and job.payload ? 'next_item_quantities' then
      update public.print_jobs set payload = payload - 'next_item_quantities' - 'reprint_after_processing' where id = job.id;
    end if;
    return new;
  end if;

  next_payload := jsonb_build_object('order_number', o.order_number, 'fulfillment_type', o.fulfillment_type,
    'delivery_receipt_update', true, 'item_quantities', added_quantities);
  if job.status = 'processing' then
    update public.print_jobs
    set payload = payload || jsonb_build_object('next_item_quantities', added_quantities, 'reprint_after_processing', true)
    where id = job.id;
  else
    insert into public.print_jobs (order_id, destination, job_type, payload, workspace_id, location_id)
    values (o.id, 'receipt', 'delivery_receipt_update', next_payload, o.workspace_id, o.location_id)
    on conflict (order_id, destination, job_type) do update
      set payload = excluded.payload, status = 'pending',
        attempts = case when print_jobs.status = 'pending' then print_jobs.attempts else 0 end,
        created_at = case when print_jobs.status = 'pending' then print_jobs.created_at else now() end,
        lease_token = null, lease_expires_at = null, claimed_by = null, worker_id = null,
        last_error = null, printed_at = null, updated_at = now();
  end if;
  return new;
end;
$$;
revoke all on function public.wayne_queue_delivery_item_receipt() from public, anon, authenticated;

create trigger order_events_delivery_item_receipt after insert on public.order_events
for each row when (new.event_type in ('order.items_added','order.items_edited'))
execute function public.wayne_queue_delivery_item_receipt();

-- Keep the register's current lease and payload intact. If the station hands
-- back a definitely unprinted job, combine it with the additions waiting behind it.
create or replace function public.wayne_requeue_revised_delivery_receipt()
returns trigger language plpgsql set search_path = '' as $$
declare
  next_quantities jsonb := old.payload -> 'next_item_quantities';
  combined jsonb;
begin
  if next_quantities is not null and exists (select 1 from public.orders
    where id = new.order_id and fulfillment_type = 'delivery' and status <> 'cancelled') then
    if new.status = 'pending' then
      select jsonb_object_agg(id, quantity) into combined from (
        select item.id, least(item.quantity, coalesce((old.payload #>> array['item_quantities', item.id::text])::integer, 0)
          + coalesce((next_quantities ->> item.id::text)::integer, 0)) quantity
        from public.order_items item where item.order_id = new.order_id
      ) lines where quantity > 0;
      next_quantities := coalesce(combined, '{}'::jsonb);
    end if;
    new.payload := jsonb_set(new.payload, '{item_quantities}', next_quantities);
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
  new.payload := new.payload - 'next_item_quantities' - 'reprint_after_processing';
  return new;
end;
$$;

create function public.wayne_clear_pending_delivery_item_receipts()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.print_jobs where order_id = new.id and job_type = 'delivery_receipt_update' and status = 'pending';
  return new;
end;
$$;
revoke all on function public.wayne_clear_pending_delivery_item_receipts() from public, anon, authenticated;

create trigger orders_clear_delivery_item_receipts after update of fulfillment_type, status on public.orders
for each row when ((old.fulfillment_type = 'delivery' and new.fulfillment_type <> 'delivery')
  or (old.status <> 'cancelled' and new.status = 'cancelled'))
execute function public.wayne_clear_pending_delivery_item_receipts();
