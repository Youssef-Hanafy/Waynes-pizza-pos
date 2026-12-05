import "server-only";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { z } from "zod";
import { promotionSchema, type BundleChoice } from "./schemas";

const statsSchema = z.array(z.object({
  promotion_id: z.uuid(), codes_issued: z.number().int(), orders_count: z.number().int(),
  revenue_cents: z.coerce.number(), discount_cents: z.coerce.number(),
}));
export type PromotionStats = z.infer<typeof statsSchema>[number];

export async function getPromotions(archived: boolean) {
  const supabase = await createServerSupabaseClient();
  // Each customer's personal code lives under its offer, not in this list.
  let query = supabase.from("promotions").select("*").is("parent_promotion_id", null).order("created_at", { ascending: false }).limit(200);
  query = archived ? query.not("archived_at", "is", null) : query.is("archived_at", null);
  const { data, error } = await query;
  if (error) throw new Error(`Promotions failed: ${error.message}`);
  return { promotions: promotionSchema.array().parse(data ?? []), readAt: Date.now() };
}

/** Codes sent, orders placed with them, and the money those orders brought in. */
export async function getPromotionStats(): Promise<Map<string, PromotionStats>> {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.rpc("wayne_promotion_stats");
  if (error) throw new Error(`Promotion numbers failed: ${error.message}`);
  return new Map(statsSchema.parse(data ?? []).map((row) => [row.promotion_id, row]));
}


export async function getPromotionAudiences() {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.rpc("wayne_promotion_audiences");
  if (error) throw new Error(`Promotion audiences failed: ${error.message}`);
  return z.array(z.object({ id: z.uuid(), name: z.string() })).parse(data ?? []);
}

const deliveryStatus = z.object({
  promotion_id: z.uuid(),
  queued: z.coerce.number().int().nonnegative(),
  accepted: z.coerce.number().int().nonnegative(),
  needs_attention: z.coerce.number().int().nonnegative(),
});
export type PromotionDeliveryStatus = z.infer<typeof deliveryStatus>;

export async function getPromotionDeliveryStatuses() {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.rpc("wayne_promotion_delivery_statuses");
  if (error) throw new Error(`Promotion delivery status failed: ${error.message}`);
  return new Map(deliveryStatus.array().parse(data ?? []).map((row) => [row.promotion_id, row]));
}


export async function getPromotionBundleChoices(workspaceId?: string | null): Promise<BundleChoice[]> {
  if (!workspaceId) return [];
  const supabase = await createServerSupabaseClient();
  const [{ data: items, error: itemError }, { data: variants, error: variantError }] = await Promise.all([
    supabase.from("menu_items").select("id,name").eq("workspace_id", workspaceId).is("archived_at", null).order("name"),
    supabase.from("menu_item_variants").select("id,name,menu_item_id").eq("workspace_id", workspaceId)
      .eq("active", true).is("archived_at", null).order("sort_order"),
  ]);
  if (itemError || variantError) throw new Error("Bundle menu items could not be loaded.");
  const choicesByItem = new Map<string, { id: string; name: string }[]>();
  for (const variant of variants || []) {
    const choices = choicesByItem.get(variant.menu_item_id) || [];
    choices.push(variant);
    choicesByItem.set(variant.menu_item_id, choices);
  }
  return (items || []).flatMap((item): BundleChoice[] => {
    const sizes = choicesByItem.get(item.id);
    return sizes?.length
      ? sizes.map((size) => ({ itemId: item.id, variantId: size.id, name: `${item.name} · ${size.name}` }))
      : [{ itemId: item.id, variantId: null, name: item.name }];
  });
}
