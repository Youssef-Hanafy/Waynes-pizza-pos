alter table public.phone_calls add column claimed_device_id uuid;

-- Retain the existing call transitions behind the device-aware RPC.
alter function public.wayne_phone_call_action(uuid, text, text, boolean) rename to _wayne_phone_call_action;
revoke all on function public._wayne_phone_call_action(uuid, text, text, boolean) from public, anon, authenticated;

create function public.wayne_phone_call_action(
  target_call_id uuid, action text, terminal text, force boolean, register_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  call_row public.phone_calls%rowtype;
  result jsonb;
  next_device uuid;
begin
  if not public.wayne_has_permission('pos.access') then
    raise exception 'POS access required' using errcode = '42501';
  end if;
  select * into call_row from public.phone_calls where id = target_call_id for update;
  if not found then raise exception 'That call was not found' using errcode = 'P0002'; end if;
  if call_row.status in ('selected', 'order_started') and call_row.claimed_device_id is not null
    and call_row.claimed_device_id is distinct from register_id and not coalesce(force, false)
    and action in ('claim', 'start_order', 'dismiss', 'release') then
    return jsonb_build_object('ok', false, 'reason', 'claimed', 'call', public.wayne_phone_call_json(target_call_id));
  end if;
  result := public._wayne_phone_call_action(target_call_id, action, terminal, coalesce(force, false));
  if not (result ->> 'ok')::boolean then return result; end if;
  next_device := case
    when action in ('claim', 'start_order') then register_id
    when action in ('release', 'dismiss', 'reopen') then null
    else call_row.claimed_device_id
  end;
  update public.phone_calls set claimed_device_id = next_device
    where id = target_call_id and claimed_device_id is distinct from next_device;
  if found then
    result := jsonb_set(result, '{call}', public.wayne_phone_call_json(target_call_id));
  end if;
  return result;
end;
$$;
revoke all on function public.wayne_phone_call_action(uuid, text, text, boolean, uuid) from public, anon;
grant execute on function public.wayne_phone_call_action(uuid, text, text, boolean, uuid) to authenticated;

-- Continue accepting the previous register request shape during deployment.
create function public.wayne_phone_call_action(
  target_call_id uuid, action text, terminal text default '', force boolean default false
)
returns jsonb language sql security definer set search_path = '' as $$
  select public.wayne_phone_call_action(target_call_id, action, terminal, force, null);
$$;
revoke all on function public.wayne_phone_call_action(uuid, text, text, boolean) from public, anon;
grant execute on function public.wayne_phone_call_action(uuid, text, text, boolean) to authenticated;

do $$
declare
  definition text;
  anchor text;
begin
  definition := pg_get_functiondef('public.wayne_phone_call_json(uuid)'::regprocedure);
  anchor := $old$'claimed_terminal', call_row.claimed_terminal,$old$;
  if strpos(definition, anchor) = 0 then raise exception 'Expected phone call JSON fields not found'; end if;
  execute replace(definition, anchor, anchor || $new$ 'claimed_device_id', call_row.claimed_device_id,$new$);

  definition := pg_get_functiondef('public.wayne_record_phone_call(jsonb)'::regprocedure);
  anchor := $old$  if key_value is not null then
    select * into call_row from public.phone_calls where event_key = key_value;$old$;
  if strpos(definition, anchor) = 0 then raise exception 'Expected phone call deduplication fields not found'; end if;
  -- Native Android reports and the store bridge can see the same ring at once.
  -- Serialize the existing lookups before deciding whether to insert.
  execute replace(definition, anchor, $new$
  perform pg_advisory_xact_lock(483520, hashtext(coalesce(normalized, raw_number)));
$new$ || anchor);
end;
$$;
