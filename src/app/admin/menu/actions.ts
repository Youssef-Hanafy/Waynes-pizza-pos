"use server";

import { revalidatePath, updateTag } from "next/cache";
import { PUBLIC_MENU_CACHE_TAG } from "@/lib/menu/queries";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requirePermission } from "@/lib/auth/access";
import { uploadOptimizedImage } from "@/lib/images/upload";
import {
  modifierSizeRuleSchema,
  menuItemPayloadSchema,
  parseMoneyToCents,
  parseSignedMoneyToCents,
} from "@/lib/menu/schemas";
import { parsePosColor } from "@/lib/menu/pos-colors";
import { bundleComponentInputSchema } from "@/lib/menu/bundle-specials";
import { createServerSupabaseClient } from "@/lib/supabase/server";

const categorySchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000),
  image_alt: z.string().trim().max(300),
  sort_order: z.coerce.number().int().min(-100_000).max(100_000),
  customer_visible: z.boolean(),
});
const editorConfigSchema = z.object({
  variants: z
    .array(z.object({ id: z.uuid().optional(), name: z.string(), price: z.string(), sku: z.string() }))
    .max(100),
  modifier_groups: z
    .array(
      z.object({
        id: z.uuid().optional(),
        name: z.string(),
        customer_label: z.string(),
        min_select: z.number().int(),
        max_select: z.number().int(),
        required: z.boolean(),
        allow_quantities: z.boolean(),
        // Left / right halves on the POS (owner, 2026-10-20). Kept on every save.
        allow_halves: z.boolean().default(false),
        size_rules: z.array(modifierSizeRuleSchema).max(101).optional(),
        choices: z
          .array(
            z.object({
              name: z.string(),
              price: z.string(),
              default_selected: z.boolean(),
              use_shared_price: z.boolean().optional(),
              // Phase 14: per-size price overrides, keyed by the size's own
              // name (e.g. "Small", "Large"). Empty for items with no sizes.
              variant_prices: z.record(z.string(), z.string()).default({}),
            }),
          )
          .max(100),
      }),
    )
    .max(50),
});

function text(formData: FormData, name: string) {
  return String(formData.get(name) ?? "");
}
function checkbox(formData: FormData, name: string) {
  return formData.get(name) === "on";
}
function cents(value: string) {
  return parseMoneyToCents(value) ?? Number.NaN;
}
function signedCents(value: string) {
  return parseSignedMoneyToCents(value) ?? Number.NaN;
}
function menuRedirect(error?: string): never {
  redirect(
    error
      ? `/admin/menu?error=${encodeURIComponent(error)}`
      : "/admin/menu?saved=1",
  );
}

export async function createCategoryAction(formData: FormData) {
  await requirePermission("menu.manage", "/admin/menu");
  const parsed = categorySchema.safeParse({
    name: text(formData, "name"),
    description: text(formData, "description"),
    image_alt: text(formData, "image_alt"),
    sort_order: text(formData, "sort_order"),
    customer_visible: checkbox(formData, "customer_visible"),
  });
  if (!parsed.success) menuRedirect(parsed.error.issues[0]?.message);
  let imagePath: string | null = null;
  try {
    const image = formData.get("image");
    if (image instanceof File)
      imagePath = await uploadOptimizedImage(image, "categories");
  } catch (error) {
    menuRedirect(
      error instanceof Error ? error.message : "Image upload failed",
    );
  }
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase
    .from("menu_categories")
    .insert({ ...parsed.data, image_path: imagePath });
  if (error) menuRedirect(error.message);
  revalidateMenu();
  menuRedirect();
}

export async function updateCategoryAction(id: string, formData: FormData) {
  await requirePermission("menu.manage", "/admin/menu");
  const categoryId = z.uuid().safeParse(id);
  const parsed = categorySchema.safeParse({
    name: text(formData, "name"),
    description: text(formData, "description"),
    image_alt: text(formData, "image_alt"),
    sort_order: text(formData, "sort_order"),
    customer_visible: checkbox(formData, "customer_visible"),
  });
  if (!categoryId.success || !parsed.success)
    menuRedirect(
      parsed.success ? "Invalid category" : parsed.error.issues[0]?.message,
    );
  let imagePath: string | null = null;
  try {
    const image = formData.get("image");
    if (image instanceof File)
      imagePath = await uploadOptimizedImage(image, "categories");
  } catch (error) {
    menuRedirect(
      error instanceof Error ? error.message : "Image upload failed",
    );
  }
  const supabase = await createServerSupabaseClient();
  const payload = imagePath
    ? { ...parsed.data, image_path: imagePath }
    : parsed.data;
  const { error } = await supabase
    .from("menu_categories")
    .update(payload)
    .eq("id", categoryId.data);
  if (error) menuRedirect(error.message);
  revalidateMenu();
  menuRedirect();
}

export async function setCategoryArchivedAction(id: string, archived: boolean) {
  await requirePermission("menu.manage", "/admin/menu");
  const parsed = z.uuid().safeParse(id);
  if (!parsed.success) menuRedirect("Invalid category");
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase
    .from("menu_categories")
    .update({ archived_at: archived ? new Date().toISOString() : null })
    .eq("id", parsed.data);
  if (error) menuRedirect(error.message);
  revalidateMenu();
  menuRedirect();
}

export async function setItemStateAction(
  id: string,
  field: "sold_out" | "archived_at",
  enabled: boolean,
) {
  await requirePermission("menu.manage", "/admin/menu");
  const parsed = z.uuid().safeParse(id);
  if (!parsed.success) menuRedirect("Invalid menu item");
  const value =
    field === "archived_at"
      ? enabled
        ? new Date().toISOString()
        : null
      : enabled;
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase
    .from("menu_items")
    .update({ [field]: value })
    .eq("id", parsed.data);
  if (error) menuRedirect(error.message);
  revalidateMenu();
  menuRedirect();
}

export async function createMenuItemAction(formData: FormData) {
  return await writeMenuItem(null, formData);
}
export async function updateMenuItemAction(id: string, formData: FormData) {
  return await writeMenuItem(id, formData);
}

async function writeMenuItem(id: string | null, formData: FormData) {
  await requirePermission(
    "menu.manage",
    id ? `/admin/menu/items/${id}` : "/admin/menu/new",
  );
  let rawConfiguration: unknown;
  try {
    rawConfiguration = JSON.parse(text(formData, "configuration") || "{}");
  } catch {
    return { error: "Invalid variants or modifiers" };
  }
  const configuration = editorConfigSchema.safeParse(rawConfiguration);
  if (!configuration.success)
    return { error: configuration.error.issues[0]?.message ?? "Invalid variants or modifiers" };
  const revision = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).safeParse(formData.get("expected_revision"));
  if (id && (!formData.has("expected_revision") || !revision.success)) return { error: "Reload this item before saving." };
  if (id && formData.get("save_mode") === "prices") {
    const prices = z.object({
      base: z.number().int().min(0).max(1_000_000),
      variants: z.array(z.object({ id: z.uuid(), price_cents: z.number().int().min(0).max(1_000_000) })),
    }).safeParse({ base: cents(text(formData, "base_price")), variants: configuration.data.variants.map(v => ({ id: v.id, price_cents: cents(v.price) })) });
    if (!prices.success) return { error: "Enter prices like 14.25, between $0.00 and $10,000.00. Save size changes with Save menu item first." };
    const supabase = await createServerSupabaseClient();
    try {
      const result = await supabase.rpc("wayne_set_menu_prices", { target_item_id: id, expected_revision: revision.data, base_price_cents: prices.data.base, variant_prices: prices.data.variants });
      if (result.error) return { error: result.error.message };
      if (result.data !== id) return { error: "The database did not confirm this save. Reload to verify the current price before retrying." };
    } catch {
      return { error: "Could not confirm the database save. Reload to verify the current price before retrying." };
    }
    revalidateMenu();
    revalidatePath(`/admin/menu/items/${id}`);
    redirect(`/admin/menu/items/${id}?saved=${encodeURIComponent("Prices saved to the database.")}`);
  }
  const image = formData.get("image");
  let imagePath: string | null = null;
  try {
    if (image instanceof File)
      imagePath = await uploadOptimizedImage(image, "items");
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Image upload failed" };
  }
  const payload = menuItemPayloadSchema.safeParse({
    category_id: text(formData, "category_id"),
    name: text(formData, "name"),
    description: text(formData, "description"),
    image_path: imagePath,
    image_alt: text(formData, "image_alt"),
    base_price_cents: cents(text(formData, "base_price")),
    tax_category: text(formData, "tax_category"),
    included_count_label: text(formData, "included_count_label"),
    sold_out: checkbox(formData, "sold_out"),
    customer_visible: checkbox(formData, "customer_visible"),
    pos_visible: checkbox(formData, "pos_visible"),
    featured: checkbox(formData, "featured"),
    kitchen_route: text(formData, "kitchen_route"),
    available_days: [0, 1, 2, 3, 4, 5, 6].filter((day) =>
      checkbox(formData, `available_day_${day}`),
    ),
    available_start: text(formData, "available_start"),
    available_end: text(formData, "available_end"),
    sort_order: Number(text(formData, "sort_order")),
    variants: configuration.data.variants
      .filter((variant) => variant.name.trim())
      .map((variant, sort_order) => ({
        id: variant.id,
        name: variant.name,
        price_cents: cents(variant.price),
        sku: variant.sku,
        sort_order,
      })),
    modifier_groups: configuration.data.modifier_groups
      .filter((group) => group.name.trim())
      .map((group) => ({
        ...group,
        choices: group.choices
          .filter((choice) => choice.name.trim())
          .map((choice) => ({
            ...choice,
            price_delta_cents: signedCents(choice.price),
            variant_prices: Object.entries(choice.variant_prices)
              .filter(([variantName]) => variantName.trim())
              .map(([variant_name, price]) => ({
                variant_name,
                price_delta_cents: signedCents(price),
              })),
          })),
      })),
  });
  if (!payload.success) {
    if (imagePath) await removeUploadedImage(imagePath);
    return { error: payload.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  const supabase = await createServerSupabaseClient();
  let result: { data: unknown; error: { message: string } | null };
  try {
    result = id
      ? await supabase.rpc("wayne_update_menu_item", {
          target_item_id: id,
          payload: { ...payload.data, expected_revision: revision.data },
        })
      : await supabase.rpc("wayne_create_menu_item", { payload: payload.data });
  } catch {
    // The response can be lost after commit. Keep any uploaded image because
    // the acknowledged database state must be checked before cleanup/retry.
    return { error: "Could not confirm the database save. Reload to verify the current item before retrying." };
  }
  if (result.error) {
    if (imagePath) await removeUploadedImage(imagePath);
    return { error: result.error.message };
  }
  if (!z.uuid().safeParse(result.data).success || (id && result.data !== id)) return { error: "The database did not confirm this save. Reload before retrying." };
  // Same option order on every item in the category (Ehab, 2026-11-01: "the modifiers are moving around").
  await alignCategoryOptionOrder(supabase, payload.data.category_id);
  revalidateMenu();
  if (id) revalidatePath(`/admin/menu/items/${id}`);
  menuRedirect();
}

/*
 * One-photo-at-a-time upload used by the Menu photos board, so the owner can
 * work through every category and item without opening a full edit form for
 * each one. Photos live in Supabase storage and are referenced by image_path,
 * never bundled with the code, so a swap here changes the site immediately.
 */
export async function setMenuPhotoAction(
  kind: "category" | "item",
  id: string,
  formData: FormData,
) {
  await requirePermission("menu.manage", "/admin/menu");
  const target = z.uuid().safeParse(id);
  if (!target.success) photoRedirect("That menu record could not be found.");

  const table = kind === "category" ? "menu_categories" : "menu_items";
  const supabase = await createServerSupabaseClient();

  if (formData.get("remove") === "1") {
    const { data: existing } = await supabase
      .from(table)
      .select("image_path")
      .eq("id", target.data)
      .maybeSingle<{ image_path: string | null }>();
    const { error } = await supabase
      .from(table)
      .update({ image_path: null })
      .eq("id", target.data);
    if (error) photoRedirect(error.message);
    if (existing?.image_path) await removeUploadedImage(existing.image_path);
    revalidateMenu();
    revalidatePath("/admin/menu/photos");
    photoRedirect();
  }

  const image = formData.get("image");
  if (!(image instanceof File) || image.size === 0)
    photoRedirect("Choose a photo first.");

  let imagePath: string | null = null;
  try {
    imagePath = await uploadOptimizedImage(
      image as File,
      kind === "category" ? "categories" : "items",
    );
  } catch (error) {
    photoRedirect(
      error instanceof Error ? error.message : "Image upload failed",
    );
  }
  if (!imagePath) photoRedirect("Image upload failed.");

  const altText = String(formData.get("image_alt") ?? "").trim().slice(0, 300);
  const { data: previous } = await supabase
    .from(table)
    .select("image_path")
    .eq("id", target.data)
    .maybeSingle<{ image_path: string | null }>();
  const { error } = await supabase
    .from(table)
    .update(
      altText
        ? { image_path: imagePath, image_alt: altText }
        : { image_path: imagePath },
    )
    .eq("id", target.data);
  if (error) {
    await removeUploadedImage(imagePath);
    photoRedirect(error.message);
  }
  if (previous?.image_path) await removeUploadedImage(previous.image_path);
  revalidateMenu();
  revalidatePath("/admin/menu/photos");
  photoRedirect();
}

function photoRedirect(error?: string): never {
  redirect(
    error
      ? `/admin/menu/photos?error=${encodeURIComponent(error)}`
      : "/admin/menu/photos?saved=1",
  );
}

async function removeUploadedImage(path: string) {
  const supabase = await createServerSupabaseClient();
  await supabase.storage.from("wayne-menu").remove([path]);
}
function revalidateMenu() {
  updateTag(PUBLIC_MENU_CACHE_TAG);
  revalidatePath("/");
  revalidatePath("/menu");
  revalidatePath("/pos");
  revalidatePath("/admin/menu");
}

/*
 * Category options (owner request 2026-10-08): edit a category's option
 * sections once for every item in it. The database applies each section to
 * every item's matching group (same label), so items keep their own
 * "comes with" toppings while names, prices and limits stay in step.
 */
const categoryOptionsSchema = z.object({
  size_rules: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(160),
        rules: z
          .array(
            z.object({
              size_name: z.string().trim().max(120),
              included_count: z.number().int().min(0).max(20).nullable(),
              max_portions: z.number().int().min(1).max(20).nullable(),
              extra_each_cents: z.number().int().min(0).max(100_000).nullable(),
            }),
          )
          .max(50),
      }),
    )
    .max(100)
    .default([]),
  sections: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(160),
        customer_label: z.string().trim().min(1).max(160).optional(),
        min_select: z.number().int().min(0).max(200).optional(),
        max_select: z.number().int().min(1).max(200).optional(),
        required: z.boolean().optional(),
        allow_quantities: z.boolean().optional(),
        // Left / right halves on the POS; absent = leave as it is.
        allow_halves: z.boolean().optional(),
        add_to_all_items: z.boolean(),
        choices: z
          .array(
            z.object({
              key: z.string().trim().max(120).nullable(),
              name: z.string().trim().max(120),
              price_cents: z.number().int().min(-100_000).max(100_000).nullable(),
              variant_prices: z.record(
                z.string(),
                z.union([z.number().int().min(-100_000).max(100_000), z.literal("clear"), z.null()]),
              ),
              everywhere: z.boolean(),
              remove: z.boolean(),
            }),
          )
          .max(200),
      }),
    )
    .max(50),
});

/**
 * One option order per category, the same on every item (Ehab, 2026-11-01:
 * "the modifiers are moving around and in different spots").  Only moves
 * options, never changes them, so a failure here never blocks the save.
 */
async function alignCategoryOptionOrder(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, categoryId: string) {
  if (!z.uuid().safeParse(categoryId).success) return;
  try {
    await supabase.rpc("wayne_align_category_option_order", { target_category_id: categoryId });
  } catch {
    // Re-aligned on the next save of this category.
  }
}

export async function saveCategoryOptionsAction(
  categoryId: string,
  formData: FormData,
) {
  const back = `/admin/menu/categories/${categoryId}/options`;
  await requirePermission("menu.manage", back);
  let raw: unknown;
  try {
    raw = JSON.parse(text(formData, "configuration") || "{}");
  } catch {
    redirect(`${back}?error=${encodeURIComponent("Could not read the changes")}`);
  }
  const parsed = categoryOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    redirect(
      `${back}?error=${encodeURIComponent(issue ? `${issue.path.join(" › ")}: ${issue.message}` : "Invalid options")}`,
    );
  }
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.rpc("wayne_save_category_menu_options", {
    target_category_id: categoryId,
    payload: { sections: parsed.data!.sections, size_rules: parsed.data!.size_rules },
  });
  if (error) redirect(`${back}?error=${encodeURIComponent(error.message)}`);
  await alignCategoryOptionOrder(supabase, categoryId);
  revalidateMenu();
  revalidatePath("/pos");
  revalidatePath(back);
  const result = (data ?? {}) as { updated?: number; added?: number; removed?: number };
  redirect(
    `${back}?saved=${result.updated ?? 0}-${result.added ?? 0}-${result.removed ?? 0}&revision=${Date.now()}`,
  );
}

/*
 * POS colours (owner, 2026-10-19): one colour per item, or per category for
 * every item in it that has none of its own.  "" clears it.  Called from the
 * colour picker without leaving the page, so the list stays where it was.
 */
export async function saveMenuColorAction(
  kind: "category" | "item",
  id: string,
  value: string,
): Promise<{ ok: true; color: string | null } | { ok: false; error: string }> {
  await requirePermission("menu.manage", "/admin/menu");
  const target = z.uuid().safeParse(id);
  if (!target.success) return { ok: false, error: "That menu record could not be found." };
  const color = parsePosColor(value);
  if (color === null) return { ok: false, error: "Pick one of the colours." };
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from(kind === "category" ? "menu_categories" : "menu_items")
    .update({ pos_color: color || null })
    .eq("id", target.data)
    .select("id")
    .maybeSingle();
  if (error || !data) return { ok: false, error: error?.message ?? "The colour could not be saved." };
  revalidatePath("/admin/menu");
  revalidatePath("/pos");
  return { ok: true, color: color || null };
}

function specialsRedirect(message: string, key: "error" | "saved" = "saved"): never {
  redirect(`/admin/menu/specials?${key}=${encodeURIComponent(message)}`);
}

export async function saveSpecialWebsiteDetailsAction(formData: FormData) {
  const access = await requirePermission("menu.manage", "/admin/menu/specials");
  if (access.workspace_slug !== "waynes-pizza" || !access.workspace_id) {
    specialsRedirect("Website details are unavailable for this workspace.", "error");
  }
  const id = z.uuid().safeParse(formData.get("id"));
  const revision = z.coerce.number().int().nonnegative().safeParse(text(formData, "expected_revision"));
  if (!id.success || !revision.success) specialsRedirect("Reopen the special before saving.", "error");

  const description = text(formData, "description").trim();
  const imageAlt = text(formData, "image_alt").trim();
  if (description.length > 2000 || imageAlt.length > 300) {
    specialsRedirect("Keep the description within 2,000 characters and the photo description within 300.", "error");
  }

  let imagePath: string | null = null;
  try {
    const image = formData.get("image");
    if (image instanceof File) imagePath = await uploadOptimizedImage(image, "items");
  } catch (error) {
    specialsRedirect(error instanceof Error ? error.message : "Image upload failed.", "error");
  }

  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("menu_items")
    .update({
      special_web_description: description || null,
      image_alt: imageAlt,
      ...(imagePath ? { image_path: imagePath } : {}),
    })
    .eq("id", id.data)
    .eq("workspace_id", access.workspace_id)
    .eq("menu_revision", revision.data)
    .eq("special", true)
    .is("archived_at", null)
    .select("name")
    .maybeSingle();
  // A copied special can still share its previous photo with the regular item.
  // Only clean up the newly uploaded file when the update is known to have failed.
  if (error || !data) {
    if (imagePath && (!error || /^[0-9A-Z]{5}$/.test(error.code))) await removeUploadedImage(imagePath);
    specialsRedirect(error?.message ?? "This special changed. Reopen it before saving.", "error");
  }

  revalidateMenu();
  revalidatePath("/offers");
  revalidatePath("/admin/menu/specials");
  specialsRedirect(`${data.name} website details saved.`);
}

export async function saveBundleSpecialAction(_previousError: string, formData: FormData): Promise<string> {
  await requirePermission("menu.manage", "/admin/menu/specials");
  const id = z.uuid().nullable().safeParse(text(formData, "id") || null);
  const revision = z.coerce.number().int().nonnegative().safeParse(text(formData, "expected_revision"));
  const name = z.string().trim().min(1).max(160).safeParse(text(formData, "name"));
  const price = parseMoneyToCents(text(formData, "price"));
  const endDate = text(formData, "special_ends_on");
  const availability = readSpecialAvailability(formData);
  if (!availability.special_pickup && !availability.special_delivery && !availability.special_online_pickup && !availability.special_online_delivery) return "Choose at least one order channel.";
  const quantities = formData.getAll("component_quantity");
  const components = bundleComponentInputSchema.array().min(1).max(20).safeParse(
    formData.getAll("component").map((value, index) => {
      const [menu_item_id, variant_id] = String(value).split(":");
      return { menu_item_id, variant_id: variant_id || null, quantity: Number(quantities[index]) };
    }),
  );
  if (!id.success || !revision.success) return "Reopen the bundle before saving.";
  if (!name.success || price === null || price < 1 || price > 100_000) {
    return "Enter a name and a bundle price between $0.01 and $1,000.00.";
  }
  if (endDate && !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return "Choose a valid end date.";
  if (!components.success || components.data.length !== quantities.length) return "Choose an item and quantity for each row.";
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.rpc("wayne_save_bundle_special", {
    target_id: id.data,
    payload: {
      name: name.data, price_cents: price, ends_on: endDate || null,
      expected_revision: id.data ? revision.data : null, components: components.data,
      ...availability,
    },
  });
  if (error?.code === "23505") return "A bundle special with that name already exists. Edit it below or choose another name.";
  if (error) return error.message;
  revalidateMenu();
  revalidatePath("/admin/menu/specials");
  revalidatePath("/offers");
  specialsRedirect(`${name.data} saved.`);
}

function readSpecialAvailability(formData: FormData) {
  return {
    special_pickup: checkbox(formData, "special_pickup"),
    special_delivery: checkbox(formData, "special_delivery"),
    special_online_pickup: checkbox(formData, "special_online_pickup"),
    special_online_delivery: checkbox(formData, "special_online_delivery"),
    sold_out: checkbox(formData, "sold_out"),
  };
}

export async function saveSpecialAction(formData: FormData) {
  await requirePermission("menu.manage", "/admin/menu/specials");
  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) specialsRedirect("Choose a menu item.", "error");
  const note = String(formData.get("special_note") ?? "").trim();
  if (note.length > 200) specialsRedirect("Keep the headline under 200 characters.", "error");
  const endsOn = String(formData.get("special_ends_on") ?? "").trim();
  if (endsOn && !z.iso.date().safeParse(endsOn).success) specialsRedirect("Pick a valid end date, or leave it empty.", "error");
  const { special_pickup: pickup, special_delivery: delivery, special_online_pickup: online_pickup, special_online_delivery: online_delivery, sold_out } = readSpecialAvailability(formData);
  if (!pickup && !delivery && !online_pickup && !online_delivery) specialsRedirect("Choose at least one order channel.", "error");

  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.rpc("wayne_save_special", {
    target_item_id: id.data!,
    headline: note,
    ends_on: endsOn || null,
    pickup,
    delivery,
    online_pickup,
    online_delivery,
    sold_out,
  });
  if (error) specialsRedirect(error.message, "error");
  const result = data as { name: string; created: boolean };
  const message = result.created
    ? `${result.name} special added. Set its special prices below.`
    : `${result.name} special saved.`;
  revalidateMenu();
  revalidatePath("/offers");
  revalidatePath("/pos");
  revalidatePath("/admin/menu");
  revalidatePath("/admin/menu/specials");
  specialsRedirect(message);
}

/**
 * The special price for each size (owner, 2026-10-20): set on the Specials page, right
 * beside the regular price.  The database only lets this change a special, never the
 * regular item, so the two prices can't be swapped again.
 */
export async function saveSpecialPricesAction(formData: FormData) {
  await requirePermission("menu.manage", "/admin/menu/specials");
  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) specialsRedirect("That special could not be found.", "error");
  const prices: { variant_id: string; price_cents: number }[] = [];
  for (const [key, value] of formData.entries()) {
    if (!key.startsWith("price_")) continue;
    const variantId = z.uuid().safeParse(key.slice("price_".length));
    const typed = String(value).trim().replace(/^\$/, "");
    if (!variantId.success || !/^\d{1,4}(\.\d{1,2})?$/.test(typed)) specialsRedirect("Type each special price like 7.75.", "error");
    prices.push({ variant_id: variantId.data!, price_cents: Math.round(Number(typed) * 100) });
  }
  if (!prices.length) specialsRedirect("That special has no sizes to price.", "error");
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.rpc("wayne_set_special_prices", { special_item_id: id.data!, prices });
  if (error) specialsRedirect(error.message, "error");
  revalidateMenu();
  revalidatePath("/pos");
  revalidatePath("/admin/menu");
  revalidatePath("/admin/menu/specials");
  revalidatePath("/offers");
  const name = (data as { name?: string } | null)?.name ?? "Special";
  specialsRedirect(`${name} special prices saved. The regular ${name} is unchanged.`);
}

/** Stop a special: its copy is taken off the POS (kept for past orders); the regular item is untouched. */
export async function removeSpecialAction(formData: FormData) {
  await requirePermission("menu.manage", "/admin/menu/specials");
  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) specialsRedirect("That special could not be found.", "error");
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.from("menu_items")
    .update({ archived_at: new Date().toISOString(), pos_visible: false, customer_visible: false })
    .eq("id", id.data!).eq("special", true).is("archived_at", null)
    .select("name").maybeSingle();
  if (error || !data) specialsRedirect(error?.message ?? "That special could not be found.", "error");
  revalidateMenu();
  revalidatePath("/offers");
  revalidatePath("/pos");
  revalidatePath("/admin/menu");
  revalidatePath("/admin/menu/specials");
  specialsRedirect(`The ${data!.name} special is stopped (the regular ${data!.name} stays on the menu).`);
}

/** POS: the item adds itself to the ticket once its first option group is filled (owner, 2026-10-19). */
export async function savePosAutoAddAction(formData: FormData) {
  await requirePermission("menu.manage", "/admin/menu");
  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) redirect("/admin/menu");
  const on = formData.get("pos_auto_add") === "on";
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.from("menu_items").update({ pos_auto_add: on }).eq("id", id.data!).is("archived_at", null);
  revalidatePath("/pos");
  revalidatePath(`/admin/menu/items/${id.data!}`);
  redirect(`/admin/menu/items/${id.data!}?${error ? `error=${encodeURIComponent(error.message)}` : `saved=${encodeURIComponent(on ? "Adds itself to the POS ticket once its first choice is picked." : "Auto-add switched off — the POS waits for Add to ticket.")}`}`);
}


export async function saveSharedSaucePricesAction(formData: FormData) {
  await requirePermission("menu.manage", "/admin/menu/sauces");
  const back = "/admin/menu/sauces";
  let input: unknown;
  try { input = JSON.parse(text(formData, "prices")); } catch { redirect(`${back}?error=Invalid+prices`); }
  const parsed = z.array(z.object({ key: z.string().trim().min(1).max(120), price_cents: z.number().int().min(0).max(100_000) })).min(1).max(200).safeParse(input);
  if (!parsed.success) redirect(`${back}?error=Enter+valid+sauce+prices`);
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.rpc("wayne_save_shared_sauce_prices", { payload: parsed.data });
  if (error) redirect(`${back}?error=${encodeURIComponent(error.message)}`);
  revalidateMenu();
  revalidatePath(back);
  redirect(`${back}?saved=1`);
}
