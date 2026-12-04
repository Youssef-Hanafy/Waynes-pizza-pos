-- Hosted PostgREST can retry SQLSTATE 40001 as a serialization failure.
-- These business rules need a staff decision, so return them as validation errors.
do $$
declare
  routine regprocedure;
  definition text;
  patched text;
  payment_conflict constant text := $message$raise exception 'A card payment is in progress on this order. Finish or cancel it first.' using errcode = $message$;
  item_conflict constant text := $message$raise exception 'An item on this order changed meanwhile. Open the order again.' using errcode = $message$;
begin
  foreach routine in array array[
    'public.wayne_pos_edit_items(uuid,jsonb)'::regprocedure,
    'public.wayne_pos_add_items(uuid,jsonb)'::regprocedure
  ] loop
    definition := pg_get_functiondef(routine);
    if strpos(definition, payment_conflict || quote_literal('40001')) = 0
      and strpos(definition, payment_conflict || quote_literal('22023')) = 0 then
      raise exception 'Expected pending payment check in %', routine;
    end if;
    patched := replace(definition, payment_conflict || quote_literal('40001'), payment_conflict || quote_literal('22023'));
    if routine = 'public.wayne_pos_edit_items(uuid,jsonb)'::regprocedure then
      if strpos(definition, item_conflict || quote_literal('40001')) = 0
        and strpos(definition, item_conflict || quote_literal('22023')) = 0 then
        raise exception 'Expected changed item check in %', routine;
      end if;
      patched := replace(patched, item_conflict || quote_literal('40001'), item_conflict || quote_literal('22023'));
    end if;
    if patched <> definition then
      execute patched;
    end if;
  end loop;
end;
$$;
