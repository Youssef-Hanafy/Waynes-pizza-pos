import { secureTokenEquals } from "@/lib/integrations/hanafy";
import { createServiceSupabaseClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const token = process.env.INTEGRATION_INBOUND_TOKEN;
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
  if (!token || !secureTokenEquals(supplied, token)) {
    return Response.json({ error: "Unauthorized." }, { status: 401 });
  }

  const filters = new URL(request.url).searchParams;
  const { data, error } = await createServiceSupabaseClient().rpc("wayne_offer_recovery", {
    from_date: filters.get("from"),
    through_date: filters.get("through"),
    period: filters.get("period") || "day",
    offer_code: filters.get("code") || null,
    detail_page: Number(filters.get("page") || "1")
  });

  if (error) {
    const invalidFilters = ["22023", "22007", "22008", "22P02"].includes(error.code);
    return Response.json({ error: invalidFilters ? "Choose a valid date range." : "Could not load Wayne’s offer recovery." },
      { status: invalidFilters ? 400 : 500 });
  }
  return Response.json(data, { headers: { "Cache-Control": "private, no-store" } });
}
