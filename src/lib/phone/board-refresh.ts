import type { SupabaseClient } from "@supabase/supabase-js";

export async function readPhoneBoardRevision(client: SupabaseClient | null, workspaceId: string | null) {
  if (!client || !workspaceId) return null;
  const { data, error } = await client.from("pos_refresh_signals").select("revision")
    .eq("workspace_id", workspaceId).eq("topic", "phone").eq("signal_key", "")
    .abortSignal(AbortSignal.timeout(2500)).maybeSingle();
  if (error) return null;
  return data ? String(data.revision) : "0";
}

/** Check a small revision row even when the socket reports a healthy connection. */
export function createPhoneBoardRefresh({
  readRevision, refresh, now = Date.now, fallbackMs = 8_000,
}: {
  readRevision: () => Promise<string | null>;
  refresh: () => Promise<boolean>;
  now?: () => number;
  fallbackMs?: number;
}) {
  let appliedRevision: string | undefined;
  let lastBoardRead = -Infinity;
  let checking = false;
  let stopped = false;

  return {
    async check() {
      if (stopped || checking) return;
      checking = true;
      try {
        const revision = await readRevision().catch(() => null);
        if (stopped || (revision === null ? now() - lastBoardRead < fallbackMs : revision === appliedRevision)) return;
        lastBoardRead = now();
        if (await refresh() && revision !== null) appliedRevision = revision;
      } finally {
        checking = false;
      }
    },
    stop() { stopped = true; },
  };
}
