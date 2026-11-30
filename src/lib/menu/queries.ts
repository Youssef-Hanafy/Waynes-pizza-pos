import "server-only";

import { cache } from "react";
import { createClient } from "@supabase/supabase-js";
import { getPublicSupabaseEnvironment } from "@/lib/supabase/env";
import { publicMenuSchema, type PublicMenu } from "./schemas";
import { logger } from "@/lib/logging/logger";
import { requestHost } from "@/lib/content/queries";

/**
 * The menu of the business that owns the request host (Phase 13).  The host
 * is the cache key, and an unknown host gets an empty menu — never another
 * business's.
 */
export const PUBLIC_MENU_CACHE_TAG = "public-storefront-menu";

export async function getPublicMenu(): Promise<PublicMenu> {
  return (await getPublicMenuResult()) ?? [];
}

/** Null means the menu could not be read. An empty menu is a successful read. */
export async function getPublicMenuResult() {
  return getPublicMenuForHost(await requestHost());
}

const getPublicMenuForHost = cache(async (host: string): Promise<PublicMenu | null> => {
  const environment = getPublicSupabaseEnvironment();
  const supabase = createClient(environment.NEXT_PUBLIC_SUPABASE_URL, environment.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: (input, init) => fetch(input, {
        ...init,
        next: { revalidate: 30, tags: [PUBLIC_MENU_CACHE_TAG] },
      }),
    },
  });
  const load = () => supabase.rpc("hanafy_public_menu", { target_hostname: host }, { get: true });
  const first = await load();
  const { data, error } = first.error?.code === "57014" ? await load() : first;
  if (error) {
    logger.error("menu.public_menu_failed", new Error(error.message), { code: error.code });
    return null;
  }
  if (data === null) return [];
  const parsed = publicMenuSchema.safeParse(data);
  if (!parsed.success) {
    logger.error("menu.public_menu_invalid", { issue: parsed.error.issues[0]?.message, path: parsed.error.issues[0]?.path.join(".") });
    return null;
  }
  return parsed.data;
});
