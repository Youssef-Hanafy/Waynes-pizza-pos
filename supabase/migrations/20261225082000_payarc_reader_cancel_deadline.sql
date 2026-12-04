-- Record the start of the reader's payment window on the first trace acknowledgement.
do $$
declare
  definition text := pg_get_functiondef('public.wayne_settle_payarc_connect_payment(uuid,jsonb)'::regprocedure);
  original text := $old$update public.payments set terminal_checkout_id = coalesce(trace_id, p.terminal_checkout_id) where id = p.id;$old$;
  replacement text := $new$update public.payments set
      terminal_checkout_id = coalesce(trace_id, p.terminal_checkout_id),
      metadata = case when trace_id is not null and p.terminal_checkout_id is null
        then p.metadata || jsonb_build_object('payarc_connect_dispatched_at', clock_timestamp())
        else p.metadata end
    where id = p.id;$new$;
begin
  if strpos(definition, replacement) = 0 then
    if strpos(definition, 'if outcome = ''pending'' then' || chr(10) || '    ' || original) = 0 then
      raise exception 'Expected Payarc trace acknowledgement update';
    end if;
    execute replace(definition, 'if outcome = ''pending'' then' || chr(10) || '    ' || original,
      'if outcome = ''pending'' then' || chr(10) || '    ' || replacement);
  end if;
end;
$$;

-- A poll and the background check can race. Only one may send the automatic cancellation.
create or replace function public.wayne_claim_payarc_reader_cancellation(
  target_payment_id uuid, target_trace_id uuid, manual_request boolean default false
)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.payments p
     set metadata = p.metadata || jsonb_build_object(
       case when manual_request then 'payarc_connect_manual_cancel_at' else 'payarc_connect_timeout_cancel_at' end,
       clock_timestamp()
     )
   where p.id = target_payment_id and p.provider = 'payarc' and p.status = 'pending'
     and p.metadata->>'entry' = 'payarc_connect'
     and p.terminal_checkout_id = target_trace_id::text
     and (manual_request or (
       not (p.metadata ?| array['payarc_connect_manual_cancel_at','payarc_connect_timeout_cancel_at'])
       and coalesce((p.metadata->>'payarc_connect_dispatched_at')::timestamptz, p.created_at)
         <= clock_timestamp() - interval '30 seconds'
     ));
  return found;
end;
$$;
revoke all on function public.wayne_claim_payarc_reader_cancellation(uuid,uuid,boolean) from public, anon, authenticated;
grant execute on function public.wayne_claim_payarc_reader_cancellation(uuid,uuid,boolean) to service_role;

-- Reopening a pending order and choosing another tender must fail without a
-- database retry. The existing balance and pending-payment checks still apply.
do $$
declare
  routine regprocedure;
  definition text;
  refusal constant text := $msg$raise exception 'A payment is already open on this order' using errcode = $msg$;
begin
  foreach routine in array array[
    'public.wayne_begin_payment(jsonb)'::regprocedure,
    'public.wayne_take_cash_payment(jsonb)'::regprocedure,
    'public.wayne_record_card_payment(jsonb)'::regprocedure
  ] loop
    definition := pg_get_functiondef(routine);
    if strpos(definition, refusal || quote_literal('40001')) > 0 then
      execute replace(definition, refusal || quote_literal('40001'), refusal || quote_literal('22023'));
    elsif strpos(definition, refusal || quote_literal('22023')) = 0 then
      raise exception 'Expected pending payment check in %', routine;
    end if;
  end loop;
end;
$$;
