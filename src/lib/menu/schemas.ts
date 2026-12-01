import { z } from "zod";
import { bundleComponentSchema } from "./bundle-specials";

export const variantSchema = z.object({
  id: z.uuid().optional(),
  name: z.string().trim().min(1).max(120),
  price_cents: z.number().int().min(0).max(1_000_000),
  // The column is nullable and a variant without a SKU is normal, so the database
  // sends null here. Accepting only a string or undefined made every such variant
  // fail to parse, which emptied the customer menu and took the POS down with it.
  sku: z.string().trim().max(80).nullish().transform((value) => value ?? ""),
  sort_order: z.number().int().default(0)
});

// Phase 14: a choice's price can vary by size. `variant_prices` carries one
// override per size the owner has set explicitly; a size with no entry here
// falls back to `price_delta_cents` (also the only price used on items with
// no sizes at all).
export const modifierChoiceVariantPriceSchema = z.object({
  variant_name: z.string().trim().min(1).max(120),
  price_delta_cents: z.number().int().min(-100_000).max(1_000_000)
});

export const modifierChoiceSchema = z.object({
  id: z.uuid().optional(),
  name: z.string().trim().min(1).max(120),
  price_delta_cents: z.number().int().min(-100_000).max(1_000_000),
  default_selected: z.boolean().default(false),
  use_shared_price: z.boolean().optional(),
  variant_prices: z.array(modifierChoiceVariantPriceSchema).max(100).default([])
});

export const modifierSizeRuleSchema = z.object({
  variant_name: z.string().trim().max(120),
  included_count: z.number().int().min(0).max(20),
  max_portions: z.number().int().min(1).max(20).nullable(),
  extra_each_cents: z.number().int().min(0).max(100_000).nullable(),
}).refine(rule => rule.max_portions === null || rule.max_portions >= rule.included_count, { message: "Maximum portions must be at least the included quantity." });

export const modifierGroupSchema = z.object({
  id: z.uuid().optional(),
  name: z.string().trim().min(1).max(120),
  customer_label: z.string().trim().min(1).max(160),
  min_select: z.number().int().min(0).max(100),
  max_select: z.number().int().min(1).max(100),
  required: z.boolean(),
  allow_quantities: z.boolean(),
  /** Left / right halves on a pizza (owner, 2026-10-20). */
  allow_halves: z.boolean().default(false),
  // Legacy cleanup can leave an optional group with no active choices.
  // It must not block an unrelated item/price save. Required groups still
  // need an active choice, and an empty group cannot require selections.
  size_rules: z.array(modifierSizeRuleSchema).max(101).optional(),
  choices: z.array(modifierChoiceSchema).max(100)
}).refine((value) => value.choices.length > 0 || (!value.required && value.min_select === 0), {
  message: "A group requiring selections must contain an active choice.",
  path: ["choices"]
}).refine((value) => value.max_select >= value.min_select, {
  message: "Maximum selections must be at least the minimum.",
  path: ["max_select"]
}).refine((value) => !value.required || value.min_select >= 1, {
  message: "Required modifier groups must require at least one selection.",
  path: ["min_select"]
});

export const menuItemPayloadSchema = z.object({
  category_id: z.uuid(),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000),
  image_path: z.string().nullable(),
  image_alt: z.string().trim().max(300),
  base_price_cents: z.number().int().min(0).max(1_000_000),
  tax_category: z.string().trim().min(1).max(80),
  included_count_label: z.string().trim().max(120),
  sold_out: z.boolean(),
  customer_visible: z.boolean(),
  pos_visible: z.boolean(),
  featured: z.boolean(),
  kitchen_route: z.string().trim().max(120),
  available_days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  available_start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^$/),
  available_end: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^$/),
  sort_order: z.number().int().min(-100_000).max(100_000),
  variants: z.array(variantSchema).max(100).refine(
    variants => new Set(variants.map(v => v.name.trim().toLowerCase())).size === variants.length,
    "Size names must be unique.",
  ),
  modifier_groups: z.array(modifierGroupSchema).max(50)
}).refine((value) => (value.available_start === "") === (value.available_end === ""), {
  message: "Availability requires both a start and end time.",
  path: ["available_end"]
});

export const publicMenuChoiceVariantPriceSchema = z.object({
  variant_id: z.uuid(),
  price_delta_cents: z.number().int()
});
export const publicMenuChoiceSchema = modifierChoiceSchema.extend({
  id: z.uuid(),
  shared_price_cents: z.number().int().nonnegative().nullable().optional(),
  variant_prices: z.array(publicMenuChoiceVariantPriceSchema).default([])
});
// A fresh object (not .safeExtend on modifierGroupSchema) because that schema
// is wrapped in .refine() for the admin-editor form, and TS's inference of
// .safeExtend over a refined schema does not hold up once `choices` carries
// the richer publicMenuChoiceSchema shape (variant_prices included). The two
// refine() checks are input validation for the editor form and have no
// bearing on trusted data read back from the database.
export const publicMenuGroupSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(120),
  customer_label: z.string().trim().min(1).max(160),
  min_select: z.number().int().min(0).max(100),
  max_select: z.number().int().min(1).max(100),
  required: z.boolean(),
  allow_quantities: z.boolean(),
  /** The POS offers Left / Whole / Right for each option (pizza toppings, owner 2026-10-20). */
  allow_halves: z.boolean().optional(),
  /**
   * Included portions per size (owner, 2026-10-12): "a Large comes with 3
   * sauces, up to 5, each extra $0.75".  variant_name "" = any size.
   */
  size_rules: z.array(z.object({
    variant_name: z.string(),
    included_count: z.number().int().min(0),
    max_portions: z.number().int().min(1).nullable(),
    extra_each_cents: z.number().int().min(0).nullable(),
  })).default([]),
  choices: z.array(publicMenuChoiceSchema)
});
export const publicMenuVariantSchema = variantSchema.extend({ id: z.uuid() });
export const publicMenuItemSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string(),
  image_path: z.string().nullable(),
  image_alt: z.string(),
  base_price_cents: z.number().int(),
  included_count_label: z.string(),
  sold_out: z.boolean(),
  featured: z.boolean(),
  /** POS button colour: the item's own, else its category's (owner, 2026-10-19). Only on the POS menu. */
  pos_color: z.string().nullable().optional(),
  /** A special today (Admin → Menu → Specials); the POS lists these under one Specials button. */
  special: z.boolean().optional(),
  special_note: z.string().optional(),
  /**
   * The item IS a special (even one that has ended): POS-only, never in its
   * regular category — it shows only under the Specials button (owner, 2026-10-19).
   */
  special_pickup: z.boolean().optional(),
  special_delivery: z.boolean().optional(),
  special_item: z.boolean().optional(),
  special_online_pickup: z.boolean().optional(),
  special_online_delivery: z.boolean().optional(),
  special_bundle: z.array(bundleComponentSchema).nullish(),
  /** POS: adds itself to the ticket once its first option group is filled, e.g. One Topping Pizza (owner, 2026-10-19). */
  pos_auto_add: z.boolean().optional(),
  available_days: z.array(z.number().int()),
  available_start: z.string().nullable(),
  available_end: z.string().nullable(),
  variants: z.array(publicMenuVariantSchema),
  modifier_groups: z.array(publicMenuGroupSchema)
});
export const publicMenuCategorySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string(),
  image_path: z.string().nullable(),
  image_alt: z.string(),
  pos_color: z.string().nullable().optional(),
  items: z.array(publicMenuItemSchema)
});
export const publicMenuSchema = z.array(publicMenuCategorySchema);

export type MenuItemPayload = z.infer<typeof menuItemPayloadSchema>;
export type PublicMenu = z.infer<typeof publicMenuSchema>;

export function parseMoneyToCents(value: string) {
  const normalized = value.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const [dollars, fraction = ""] = normalized.split(".");
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function parseSignedMoneyToCents(value: string) {
  const normalized = value.trim();
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const sign = normalized.startsWith("-") ? -1 : 1;
  const unsigned = normalized.replace(/^-/, "");
  const [dollars, fraction = ""] = unsigned.split(".");
  const cents = sign * (Number(dollars) * 100 + Number(fraction.padEnd(2, "0")));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function formatCents(value: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value / 100);
}
