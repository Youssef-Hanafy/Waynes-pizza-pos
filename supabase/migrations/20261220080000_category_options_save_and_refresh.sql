-- Read the full category in one request. Large categories can exceed both the
-- PostgREST row cap and the URL limit of a request containing every choice ID.
create function public.wayne_category_options_editor(target_category_id uuid)
returns jsonb language sql stable set search_path = '' as $$
  with items as (
    select id, name, sort_order from public.menu_items
    where category_id = target_category_id and archived_at is null
  ), variants as (
    select v.id, v.menu_item_id, v.name, v.sort_order
    from public.menu_item_variants v join items i on i.id = v.menu_item_id
    where v.active and v.archived_at is null
  ), links as (
    select l.menu_item_id, l.modifier_group_id, l.sort_order
    from public.menu_item_modifier_groups l join items i on i.id = l.menu_item_id
    where l.active
  ), groups as (
    select g.id, g.customer_label, g.min_select, g.max_select, g.required, g.allow_quantities, g.allow_halves
    from public.modifier_groups g where g.active and g.archived_at is null
      and exists (select 1 from links l where l.modifier_group_id = g.id)
  ), choices as (
    select c.id, c.modifier_group_id, c.name, c.price_delta_cents, c.sort_order
    from public.modifier_choices c join groups g on g.id = c.modifier_group_id
    where c.active and c.archived_at is null
  ), prices as (
    select p.modifier_choice_id, p.menu_item_variant_id, p.price_delta_cents
    from public.modifier_choice_variant_prices p
    join choices c on c.id = p.modifier_choice_id
    join variants v on v.id = p.menu_item_variant_id
  ), rules as (
    select r.modifier_group_id, r.size_name, r.included_count, r.max_portions, r.extra_each_cents
    from public.modifier_group_size_rules r join groups g on g.id = r.modifier_group_id
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(i order by i.sort_order, i.name, i.id) from items i), '[]'),
    'variants', coalesce((select jsonb_agg(v order by v.sort_order, v.name, v.id) from variants v), '[]'),
    'links', coalesce((select jsonb_agg(l order by l.sort_order, l.modifier_group_id) from links l), '[]'),
    'groups', coalesce((select jsonb_agg(g) from groups g), '[]'),
    'choices', coalesce((select jsonb_agg(c order by c.sort_order, c.name, c.id) from choices c), '[]'),
    'prices', coalesce((select jsonb_agg(p) from prices p), '[]'),
    'rules', coalesce((select jsonb_agg(r) from rules r), '[]'));
$$;
revoke all on function public.wayne_category_options_editor(uuid) from public, anon;
grant execute on function public.wayne_category_options_editor(uuid) to authenticated;

-- The shared-group check runs for each edited group.
create index if not exists menu_item_modifier_groups_active_group_idx
  on public.menu_item_modifier_groups (modifier_group_id, menu_item_id) where active;

create function pg_temp.patch_category_function(old_text text, new_text text)
returns void language plpgsql as $$
declare definition text := pg_get_functiondef('public.wayne_save_category_options(uuid,jsonb)'::regprocedure);
begin
  if strpos(definition, old_text) = 0 then raise exception 'Expected category options writer SQL was not found'; end if;
  execute replace(definition, old_text, new_text);
end;
$$;

select pg_temp.patch_category_function(
  $old$perform 1 from public.menu_categories where id = target_category_id for update;$old$,
  $new$perform 1 from public.menu_categories where id = target_category_id
    and workspace_id = (public.hanafy_current_workspace_access()->>'workspace_id')::uuid for update;$new$);

select pg_temp.patch_category_function(
  $old$and exists (
        select 1 from public.menu_item_modifier_groups other$old$,
  $new$and exists (
        select 1 from jsonb_array_elements(coalesce(payload -> 'sections', '[]')) as edited(value)
        where lower(btrim(edited.value ->> 'key')) = lower(btrim(g.customer_label)))
      and exists (
        select 1 from public.menu_item_modifier_groups other$new$);

-- Apply individual fields only when submitted. This preserves per-item settings
-- and lets two screens save changes to different fields of the same section.
select pg_temp.patch_category_function(
  $old$      customer_label = new_label,
      min_select = min_value,
      max_select = max_value,
      required = coalesce((section ->> 'required')::boolean, required),
      allow_quantities = coalesce((section ->> 'allow_quantities')::boolean, allow_quantities),
      allow_halves = coalesce((section ->> 'allow_halves')::boolean, allow_halves)
    where id = any(gids);$old$,
  $new$      customer_label = case when section ? 'customer_label' then new_label else customer_label end,
      min_select = coalesce((section ->> 'min_select')::integer, min_select),
      max_select = coalesce((section ->> 'max_select')::integer, max_select),
      required = coalesce((section ->> 'required')::boolean, required),
      allow_quantities = coalesce((section ->> 'allow_quantities')::boolean, allow_quantities),
      allow_halves = coalesce((section ->> 'allow_halves')::boolean, allow_halves)
    where id = any(gids) and (
      (section ? 'customer_label' and customer_label is distinct from new_label)
      or (section ? 'min_select' and min_select is distinct from (section ->> 'min_select')::integer)
      or (section ? 'max_select' and max_select is distinct from (section ->> 'max_select')::integer)
      or (section ? 'required' and required is distinct from (section ->> 'required')::boolean)
      or (section ? 'allow_quantities' and allow_quantities is distinct from (section ->> 'allow_quantities')::boolean)
      or (section ? 'allow_halves' and allow_halves is distinct from (section ->> 'allow_halves')::boolean));$new$);

select pg_temp.patch_category_function(
  $old$if min_value < 0 or max_value < 1 or max_value < min_value or max_value > 200 then$old$,
  $new$if min_value < 0 or max_value < 1 or max_value > 200 or exists (
      select 1 from public.modifier_groups g where g.id = any(gids)
        and coalesce((section ->> 'min_select')::integer, g.min_select)
          > coalesce((section ->> 'max_select')::integer, g.max_select)
    ) then$new$);

select pg_temp.patch_category_function(
  $old$where modifier_group_id = any(gids) and lower(btrim(name)) = choice_key and active and archived_at is null;
        if found then$old$,
  $new$where modifier_group_id = any(gids) and lower(btrim(name)) = choice_key and active and archived_at is null
          and (name is distinct from choice_name or (price is not null and price_delta_cents is distinct from price));
        if found then$new$);

select pg_temp.patch_category_function(
  $old$on conflict (modifier_choice_id, menu_item_variant_id) do update set price_delta_cents = excluded.price_delta_cents;$old$,
  $new$on conflict (modifier_choice_id, menu_item_variant_id) do update set price_delta_cents = excluded.price_delta_cents
          where modifier_choice_variant_prices.price_delta_cents is distinct from excluded.price_delta_cents;
        if found and choice_key is not null and not coalesce((choice ->> 'everywhere')::boolean, false) then
          -- A price-only change is also a saved option change.
          updated_choices := updated_choices + 1;
        end if;$new$);

-- Publish one runtime revision per workspace per transaction. Category edits
-- can touch hundreds of price and modifier rows. Display signals remain per event.
create or replace function public.wayne_notify_pos_refresh() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  row_data jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  scope_id uuid;
  topic_value text := tg_argv[0];
  key_value text := '';
begin
  if topic_value = 'display' then
    if tg_op = 'UPDATE' and new.state = old.state and new.response = old.response and new.publisher_id = old.publisher_id then return null; end if;
    key_value := row_data->>'display_key';
  elsif tg_op = 'UPDATE' and (to_jsonb(new) - 'updated_at') = (to_jsonb(old) - 'updated_at') then
    return null;
  end if;
  scope_id := coalesce((row_data->>'workspace_id')::uuid, public.hanafy_legacy_workspace_id());
  if topic_value = 'runtime' and exists (
    select 1 from public.pos_refresh_signals s where s.workspace_id = scope_id and s.topic = 'runtime'
      and s.signal_key = '' and s.xmin = pg_current_xact_id()::xid
  ) then return null; end if;
  insert into public.pos_refresh_signals(workspace_id, topic, signal_key)
    values (scope_id, topic_value, key_value)
    on conflict (workspace_id, topic, signal_key) do update
      set revision = public.pos_refresh_signals.revision + 1;
  return null;
end;
$$;
