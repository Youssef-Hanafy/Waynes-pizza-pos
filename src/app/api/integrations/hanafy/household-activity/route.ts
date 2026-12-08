import { z } from "zod";
import { secureTokenEquals } from "@/lib/integrations/hanafy";
import { createServiceSupabaseClient } from "@/lib/supabase/server";

const input = z.object({ customer_ids: z.array(z.uuid()).min(1).max(100) });

export async function POST(request: Request) {
  const token = process.env.INTEGRATION_INBOUND_TOKEN;
  const authorization = request.headers.get("authorization") ?? "";
  if (!token || !secureTokenEquals(authorization, `Bearer ${token}`)) {
    return Response.json({ error: "Unauthorized." }, { status: 401 });
  }

  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Send 1 to 100 POS customer IDs." }, { status: 400 });
  const { data, error } = await createServiceSupabaseClient().rpc("wayne_crm_household_activity", parsed.data);
  if (error) return Response.json({ error: "Household activity is unavailable." }, { status: 503 });
  return Response.json(data, { headers: { "Cache-Control": "no-store" } });
}
