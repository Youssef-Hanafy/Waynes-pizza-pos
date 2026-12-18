import type { PublicMenu } from "./schemas";

export const LIMITED_TIME_CATEGORY = "Limited Time";

export function isLimitedTimeCategory(category: Pick<PublicMenu[number], "name">) {
  return category.name.trim().toLowerCase() === LIMITED_TIME_CATEGORY.toLowerCase();
}

/** An unpriced, sold-out limited-time item is a preview of a future release. */
export function isComingSoonItem(item: PublicMenu[number]["items"][number]) {
  return item.sold_out && item.base_price_cents === 0 && item.variants.length === 0;
}

export function getLimitedTimeFlavorGroup(item: PublicMenu[number]["items"][number]) {
  return item.modifier_groups.find((group) => group.name === "Limited Time Wing Flavors");
}
