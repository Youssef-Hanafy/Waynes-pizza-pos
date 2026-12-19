import { z } from "zod";
import { getCurrentAccess } from "@/lib/auth/access";
import { hasPermission } from "@/lib/auth/permissions";
import { recoverPayarcTip, type PayarcTipOperation } from "@/lib/payments/payarc-tip-operation";
import { createServiceSupabaseClient } from "@/lib/supabase/server";

const schema = z.object({ operation_id: z.uuid(), action: z.enum(["retry", "skip"]) });
export async function POST(request: Request) {
  const access = await getCurrentAccess();
  if (!access?.workspace_id || !(hasPermission(access, "cash.manage") || hasPermission(access, "delivery.dispatch"))) return Response.json({ error: "Cash management permission required." }, { status: 403 });
  if (request.headers.get("origin") !== new URL(request.url).origin) return Response.json({ error: "Invalid request origin." }, { status: 403 });
  const input = schema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: "Invalid tip action." }, { status: 400 });
  const service = createServiceSupabaseClient();
  const { data, error } = await service.from("payarc_tip_operations").select("*").eq("id", input.data.operation_id).eq("workspace_id", access.workspace_id).maybeSingle();
  if (error || !data) return Response.json({ error: "Saved tip request unavailable." }, { status: 404 });
  const op = data as PayarcTipOperation;
  if (input.data.action === "skip") {
    const skipped = await service.rpc("wayne_skip_payarc_tip", { target_operation_id: op.id, target_workspace_id: access.workspace_id, actor_id: access.profile_id });
    if (skipped.error || !skipped.data) return Response.json({ error: "The tip could not be skipped. Refresh the delivery and check its current status." }, { status: 409 });
    return Response.json({ state: "skipped" });
  }
  const state = await recoverPayarcTip(service, op, access.profile_id);
  return Response.json({ state });
}
