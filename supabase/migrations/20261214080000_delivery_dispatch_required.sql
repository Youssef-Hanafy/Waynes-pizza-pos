-- Driver assignment and delivery completion are handled by the delivery workflow.
-- Keep older registers and direct status requests from skipping that workflow.
create or replace function public.wayne_transition_order(target_order_id uuid, expected_status text, next_status text, reason text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  order_row public.orders%rowtype;
  open_statuses constant text[] := array['placed', 'accepted', 'in_kitchen', 'ready', 'out_for_delivery'];
  clean_reason text := nullif(btrim(coalesce(reason, '')), '');
  event_metadata jsonb := '{}'::jsonb;
  released integer := 0;
begin
  if next_status is null or next_status not in ('out_for_delivery', 'completed', 'cancelled') then
    raise exception 'Invalid order status change' using errcode = '22023';
  end if;
  if next_status = 'cancelled' then
    if not public.wayne_has_permission('orders.cancel') then raise exception 'Order cancellation permission required' using errcode = '42501'; end if;
    if clean_reason is null or char_length(clean_reason) not between 3 and 500 then raise exception 'A cancellation reason of at least 3 characters is required' using errcode = '22023'; end if;
  elsif not public.wayne_has_permission('orders.manage') then
    raise exception 'Order management permission required' using errcode = '42501';
  end if;

  select * into order_row from public.orders where id = target_order_id for update;
  if not found then raise exception 'Order not found' using errcode = 'P0002'; end if;
  if order_row.status = next_status then return jsonb_build_object('status', order_row.status, 'duplicate', true); end if;
  if expected_status is null or order_row.status <> expected_status then
    raise exception 'Order changed on another screen. Refresh and try again.' using errcode = '40001';
  end if;
  if not (order_row.status = any(open_statuses)) then raise exception 'Only open orders can be changed' using errcode = '22023'; end if;
  if order_row.fulfillment_type = 'delivery' and next_status <> 'cancelled' then
    raise exception 'Use Deliveries to assign a driver and finish this order.' using errcode = '22023';
  end if;
  if next_status = 'out_for_delivery' then
    raise exception 'Only delivery orders can go out for delivery' using errcode = '22023';
  end if;

  if next_status = 'completed' then
    event_metadata := jsonb_build_object('completed_from', order_row.status, 'skipped_kitchen_steps', order_row.status not in ('ready', 'out_for_delivery'));
  elsif next_status = 'cancelled' then
    -- Give promotion uses back so total and per-customer limits stay truthful.
    update public.promotions promotion set uses_count = greatest(promotion.uses_count - 1, 0)
    from public.order_discounts discount
    where discount.order_id = order_row.id and discount.promotion_id = promotion.id;
    get diagnostics released = row_count;
    event_metadata := jsonb_build_object(
      'reason', clean_reason,
      'payment_status_at_cancel', order_row.payment_status,
      'payment_method', order_row.payment_method,
      'refund_required', order_row.payment_status in ('paid', 'authorized', 'partially_refunded'),
      'promotion_uses_released', released);
  end if;

  update public.orders set
    status = next_status,
    out_for_delivery_at = case when next_status = 'out_for_delivery' then now() else out_for_delivery_at end,
    completed_at = case when next_status = 'completed' then now() else completed_at end,
    cancelled_at = case when next_status = 'cancelled' then now() else cancelled_at end
  where id = order_row.id;

  insert into public.order_events (order_id, event_type, from_status, to_status, actor_user_id, metadata)
  values (order_row.id, 'order.' || next_status, order_row.status, next_status, auth.uid(), event_metadata);

  if next_status = 'cancelled' then
    perform public.wayne_write_audit('order.cancelled', 'orders', order_row.id::text,
      'Cancelled order ' || order_row.order_number || ': ' || clean_reason,
      jsonb_build_object('status', jsonb_build_object('from', order_row.status, 'to', 'cancelled')), event_metadata);
  end if;
  return jsonb_build_object('status', next_status, 'duplicate', false);
end;
$$;

comment on function public.wayne_transition_order(uuid, text, text, text) is
  'General order status actions. Delivery dispatch and completion are handled by the delivery workflow.';
