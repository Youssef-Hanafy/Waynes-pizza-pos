-- Assemble the same public menu in batches. Modifier groups and choices can be
-- shared across many items, so their prices and rules only need one lookup.
create or replace function public.hanafy_workspace_menu(target_workspace_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with categories as materialized (
    select id, name, description, image_path, image_alt, sort_order
    from public.menu_categories
    where workspace_id = target_workspace_id and customer_visible and archived_at is null
  ), items as materialized (
    select item.*
    from public.menu_items item join categories category on category.id = item.category_id
    where item.workspace_id = target_workspace_id and item.customer_visible
      and item.archived_at is null and not item.special
  ), links as materialized (
    select link.menu_item_id, link.modifier_group_id, link.sort_order
    from public.menu_item_modifier_groups link
    join items item on item.id = link.menu_item_id
    join public.modifier_groups g on g.id = link.modifier_group_id
    where link.active and g.active and g.archived_at is null and g.workspace_id = target_workspace_id
  ), linked_groups as materialized (
    select distinct modifier_group_id from links
  ), size_rules as (
    select r.modifier_group_id, jsonb_agg(jsonb_build_object(
      'variant_name', r.size_name, 'included_count', r.included_count,
      'max_portions', r.max_portions, 'extra_each_cents', r.extra_each_cents
    ) order by r.size_name) as payload
    from public.modifier_group_size_rules r
    join linked_groups linked on linked.modifier_group_id = r.modifier_group_id
    group by r.modifier_group_id
  ), groups as materialized (
    select g.id, g.name, g.customer_label, g.min_select, g.max_select, g.required, g.allow_quantities,
      coalesce(r.payload, '[]'::jsonb) as size_rules
    from public.modifier_groups g
    join linked_groups linked on linked.modifier_group_id = g.id
    left join size_rules r on r.modifier_group_id = g.id
  ), choices as materialized (
    select c.id, c.modifier_group_id, c.name, c.use_shared_price, c.price_delta_cents,
      c.default_selected, c.sort_order, sauce.price_cents as shared_price_cents
    from public.modifier_choices c join groups g on g.id = c.modifier_group_id
    left join public.menu_shared_sauce_prices sauce on sauce.workspace_id = c.workspace_id
      and sauce.choice_key = lower(btrim(c.name)) and c.use_shared_price
      and public.wayne_is_sauce_option(g.customer_label, c.name)
    where c.active and c.archived_at is null
  ), variants as (
    select variant.menu_item_id, jsonb_agg(jsonb_build_object(
      'id', variant.id, 'name', variant.name, 'price_cents', variant.price_cents, 'sku', variant.sku
    ) order by variant.sort_order, variant.name) as payload
    from public.menu_item_variants variant join items item on item.id = variant.menu_item_id
    where variant.active and variant.archived_at is null
    group by variant.menu_item_id
  ), variant_prices as (
    select scoped.menu_item_id, vp.modifier_choice_id, jsonb_agg(jsonb_build_object(
      'variant_id', vp.menu_item_variant_id, 'price_delta_cents', vp.price_delta_cents
    ) order by vp.menu_item_variant_id) as payload
    from public.modifier_choice_variant_prices vp
    join public.menu_item_variants scoped on scoped.id = vp.menu_item_variant_id
    join items item on item.id = scoped.menu_item_id
    join choices c on c.id = vp.modifier_choice_id
    group by scoped.menu_item_id, vp.modifier_choice_id
  ), item_choices as (
    select link.menu_item_id, link.modifier_group_id, jsonb_agg(jsonb_build_object(
      'id', c.id, 'name', c.name, 'shared_price_cents', c.shared_price_cents,
      'use_shared_price', c.use_shared_price, 'price_delta_cents', c.price_delta_cents,
      'default_selected', c.default_selected or included.modifier_choice_id is not null,
      'variant_prices', coalesce(vp.payload, '[]'::jsonb)
    ) order by c.sort_order, c.name) as payload
    from links link
    join choices c on c.modifier_group_id = link.modifier_group_id
    left join public.menu_item_included_choices included
      on included.menu_item_id = link.menu_item_id and included.modifier_choice_id = c.id
    left join variant_prices vp on vp.menu_item_id = link.menu_item_id and vp.modifier_choice_id = c.id
    group by link.menu_item_id, link.modifier_group_id
  ), item_groups as (
    select link.menu_item_id, jsonb_agg(jsonb_build_object(
      'id', g.id, 'name', g.name, 'customer_label', g.customer_label, 'min_select', g.min_select,
      'max_select', g.max_select, 'required', g.required, 'allow_quantities', g.allow_quantities,
      'size_rules', g.size_rules, 'choices', coalesce(c.payload, '[]'::jsonb)
    ) order by link.sort_order, g.name) as payload
    from links link join groups g on g.id = link.modifier_group_id
    left join item_choices c on c.menu_item_id = link.menu_item_id and c.modifier_group_id = g.id
    group by link.menu_item_id
  ), category_items as (
    select item.category_id, jsonb_agg(jsonb_build_object(
      'id', item.id, 'name', item.name, 'description', item.description, 'image_path', item.image_path,
      'image_alt', item.image_alt, 'base_price_cents', item.base_price_cents,
      'included_count_label', item.included_count_label, 'sold_out', item.sold_out, 'featured', item.featured,
      'available_days', item.available_days, 'available_start', item.available_start, 'available_end', item.available_end,
      'variants', coalesce(v.payload, '[]'::jsonb), 'modifier_groups', coalesce(g.payload, '[]'::jsonb)
    ) order by item.sort_order, item.name) as payload
    from items item left join variants v on v.menu_item_id = item.id left join item_groups g on g.menu_item_id = item.id
    group by item.category_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'name', c.name, 'description', c.description, 'image_path', c.image_path, 'image_alt', c.image_alt,
    'items', coalesce(i.payload, '[]'::jsonb)
  ) order by c.sort_order, c.name), '[]'::jsonb)
  from categories c left join category_items i on i.category_id = c.id;
$$;
