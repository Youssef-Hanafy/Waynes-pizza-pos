-- Promotional copy is editable independently of the item recipe and bundle contents.
alter table public.menu_items add column special_web_description text
  check (char_length(special_web_description) <= 2000);

do $$
declare
  definition text := pg_get_functiondef('public.hanafy_public_specials(text)'::regprocedure);
  updated text := replace(
    definition,
    $old$'description', item.description$old$,
    $new$'description', coalesce(item.special_web_description, item.description)$new$
  );
begin
  if updated = definition then
    raise exception 'Could not add the website description to public specials';
  end if;
  execute updated;
end;
$$;
