-- Reader identity and amount conflicts require reconciliation rather than a retry.
do $$
declare
  routine regprocedure;
  definition text;
  patched text;
  expected_conflicts integer;
  old_state constant text := 'using errcode = ''40001''';
  new_state constant text := 'using errcode = ''22023''';
begin
  foreach routine in array array[
    'public.wayne_begin_payarc_connect_payment(uuid,uuid,uuid,uuid,text,text,integer,integer,uuid)'::regprocedure,
    'public.wayne_settle_payarc_connect_payment(uuid,jsonb)'::regprocedure
  ] loop
    definition := pg_get_functiondef(routine);
    expected_conflicts := case when routine = 'public.wayne_settle_payarc_connect_payment(uuid,jsonb)'::regprocedure then 1 else 4 end;
    patched := replace(definition, old_state, new_state);
    if patched <> definition then
      if (length(definition) - length(replace(definition, old_state, ''))) / length(old_state) <> expected_conflicts then
        raise exception 'Unexpected reader conflict checks in %', routine;
      end if;
      execute patched;
    end if;
  end loop;
end;
$$;
