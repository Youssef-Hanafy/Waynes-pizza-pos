alter table public.orders add column crm_purchase_completed boolean not null default false;

-- Keep a purchase counted if an existing order is reopened to add items.
create function public.wayne_remember_crm_purchase_completion()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.crm_purchase_completed :=
    (tg_op = 'UPDATE' and (old.crm_purchase_completed or
      (old.status = 'completed' and not old.is_test and old.parent_order_id is null)))
    or (new.status = 'completed' and not new.is_test and new.parent_order_id is null);
  return new;
end;
$$;
revoke all on function public.wayne_remember_crm_purchase_completion() from public, anon, authenticated;

create trigger orders_remember_crm_purchase_completion
before insert or update on public.orders
for each row execute function public.wayne_remember_crm_purchase_completion();

create or replace function public.wayne_outbox_from_order_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  event_type text;
  order_data jsonb;
  completed_purchase_count bigint;
begin
  if new.is_test then return new; end if;
  event_type := case
    when tg_op = 'INSERT' then 'order.created'
    when new.status = 'completed' and old.status is distinct from new.status then 'order.completed'
    when new.status = 'cancelled' and old.status is distinct from new.status then 'order.cancelled'
    when new.payment_status = 'paid' and old.payment_status is distinct from new.payment_status then 'order.paid'
  end;
  if event_type is null then return new; end if;

  order_data := jsonb_build_object('order_id', new.id, 'order_number', new.order_number,
    'customer_id', new.customer_id, 'status', new.status, 'payment_status', new.payment_status,
    'total_cents', new.total_cents, 'source', new.source, 'fulfillment_type', new.fulfillment_type);

  if event_type <> 'order.completed' then
    perform public.wayne_enqueue_hanafy_event(event_type, order_data, coalesce(new.placed_at, now()));
    if event_type <> 'order.created' or new.status <> 'completed' then return new; end if;
  end if;

  if new.crm_purchase_completed and new.customer_id is not null
    and (tg_op = 'INSERT' or not old.crm_purchase_completed) then
    -- Two registers can finish orders for the same customer at the same time.
    perform pg_advisory_xact_lock(hashtextextended('crm-purchase:' || new.customer_id::text, 0));
    select count(*) into completed_purchase_count
    from public.orders o
    where o.customer_id = new.customer_id and o.workspace_id = new.workspace_id
      and o.parent_order_id is null and not o.is_test
      and (o.crm_purchase_completed or o.status = 'completed');
    order_data := order_data || jsonb_build_object('completed_purchase_count', completed_purchase_count);
  end if;

  perform public.wayne_enqueue_hanafy_event('order.completed', order_data, coalesce(new.placed_at, now()));
  return new;
end;
$$;
