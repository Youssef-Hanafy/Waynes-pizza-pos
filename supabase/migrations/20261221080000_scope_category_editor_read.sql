-- Authorize once for the selected workspace before reading the category.
-- Per-row ownership checks on every variant price can time out for large menus.
create or replace function public.wayne_category_options_editor(target_category_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  category_workspace uuid;
  result jsonb;
begin
  select c.workspace_id into category_workspace from public.menu_categories c
    where c.id = target_category_id and c.archived_at is null;
  if category_workspace is null
    or category_workspace is distinct from (public.hanafy_current_workspace_access()->>'workspace_id')::uuid
    or not coalesce(public.wayne_has_permission(category_workspace, 'menu.manage'), false) then
    raise exception 'Menu management permission required' using errcode = '42501';
  end if;

  with items as (
    select id, name, sort_order from public.menu_items
    where category_id = target_category_id and workspace_id = category_workspace and archived_at is null
  ), variants as (
    select v.id, v.menu_item_id, v.name, v.sort_order
    from public.menu_item_variants v join items i on i.id = v.menu_item_id
    where v.active and v.archived_at is null and v.workspace_id = category_workspace
  ), links as (
    select l.menu_item_id, l.modifier_group_id, l.sort_order
    from public.menu_item_modifier_groups l join items i on i.id = l.menu_item_id
    where l.active and l.workspace_id = category_workspace
  ), groups as (
    select g.id, g.customer_label, g.min_select, g.max_select, g.required, g.allow_quantities, g.allow_halves
    from public.modifier_groups g where g.active and g.archived_at is null and g.workspace_id = category_workspace
      and exists (select 1 from links l where l.modifier_group_id = g.id)
  ), choices as (
    select c.id, c.modifier_group_id, c.name, c.price_delta_cents, c.sort_order
    from public.modifier_choices c join groups g on g.id = c.modifier_group_id
    where c.active and c.archived_at is null and c.workspace_id = category_workspace
  ), prices as (
    select p.modifier_choice_id, p.menu_item_variant_id, p.price_delta_cents
    from public.modifier_choice_variant_prices p
    join choices c on c.id = p.modifier_choice_id
    join variants v on v.id = p.menu_item_variant_id
    where p.workspace_id = category_workspace
  ), rules as (
    select r.modifier_group_id, r.size_name, r.included_count, r.max_portions, r.extra_each_cents
    from public.modifier_group_size_rules r join groups g on g.id = r.modifier_group_id
    where r.workspace_id = category_workspace
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(i order by i.sort_order, i.name, i.id) from items i), '[]'),
    'variants', coalesce((select jsonb_agg(v order by v.sort_order, v.name, v.id) from variants v), '[]'),
    'links', coalesce((select jsonb_agg(l order by l.sort_order, l.modifier_group_id) from links l), '[]'),
    'groups', coalesce((select jsonb_agg(g) from groups g), '[]'),
    'choices', coalesce((select jsonb_agg(c order by c.sort_order, c.name, c.id) from choices c), '[]'),
    'prices', coalesce((select jsonb_agg(p) from prices p), '[]'),
    'rules', coalesce((select jsonb_agg(r) from rules r), '[]')) into result;
  return result;
end;
$$;
