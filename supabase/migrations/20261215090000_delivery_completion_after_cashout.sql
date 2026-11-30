-- A driver's confirmation records the drop-off and any cash collected.
-- The order itself closes when staff review the tips and cash out the run.
do $$
declare
  definition text;
  completion text := $block$  update public.orders set status = 'completed', completed_at = now() where id = order_row.id;

  insert into public.order_events (order_id, event_type, from_status, to_status, actor_user_id, metadata)
  values (order_row.id, 'order.completed', order_row.status, 'completed', auth.uid(),
    jsonb_build_object('completed_from', order_row.status, 'skipped_kitchen_steps', false, 'via', 'driver_screen'));
$block$;
  audit_status text := $block$'status', jsonb_build_object('from', order_row.status, 'to', 'completed')$block$;
  default_tip text := $block$    v_tip := least(greatest(coalesce(v_tip, 0), 0), 50000);$block$;
begin
  definition := pg_get_functiondef('public.wayne_driver_update_delivery(uuid,text,integer,text)'::regprocedure);
  if strpos(definition, completion) = 0 or strpos(definition, audit_status) = 0 then
    raise exception 'Driver completion definition changed';
  end if;
  execute replace(replace(definition, completion, ''), audit_status,
    $block$'assignment_status', jsonb_build_object('from', assignment.status, 'to', 'delivered')$block$);

  definition := pg_get_functiondef('public.wayne_pos_driver_cashout(uuid,jsonb,jsonb,jsonb,text)'::regprocedure);
  if strpos(definition, default_tip) = 0 then
    raise exception 'Driver cash-out tip definition changed';
  end if;
  execute replace(definition, default_tip, $block$    if v_tip is null and v_paid_by in ('cash', 'cash_paid', 'card_held', 'card_adjustable') then
      raise exception 'Enter a tip or confirm no extra tip for delivery % before cashing it out.', coalesce(v_order.daily_number::text, v_order.order_number) using errcode = '22023';
    end if;
$block$ || default_tip);
end;
$$;

comment on function public.wayne_driver_update_delivery(uuid,text,integer,text) is
  'Driver records pickup, drop-off and door cash. The POS delivery cash-out processes tips and completes the order.';
