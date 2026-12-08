import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { logger } from "@/lib/logging/logger";
import { tryGetServerSupabaseEnvironment } from "@/lib/supabase/env";
import { checkoutRateLimitKey } from "@/lib/orders/rate-limit";
import { promoQuoteInputSchema, promoQuoteResultSchema } from "@/lib/promotions/quote";
import { requirePublicService } from "@/lib/tenancy/public-service";

const noStore = { "Cache-Control": "no-store" };

/** Checks a promo code against the customer's cart before they pay. Saves nothing. */
export async function POST(request: Request) {
  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return Response.json({ ok: false, message: "Invalid promo code request." }, { status: 400, headers: noStore });
  }
  const parsed = promoQuoteInputSchema.safeParse(input);
  if (!parsed.success)
    return Response.json({ ok: false, message: parsed.error.issues[0]?.message ?? "Check the promo code." }, { status: 400, headers: noStore });

  const service = await requirePublicService("online_ordering");
  if (!service.ok) return service.response;

  const environment = tryGetServerSupabaseEnvironment();
  if (!environment)
    return Response.json({ ok: false, message: "Promo codes can't be checked right now. Your code is still applied when you pay." }, { status: 503, headers: noStore });
  const supabase = createClient(environment.NEXT_PUBLIC_SUPABASE_URL, environment.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // Its own allowance, separate from placing orders, so checking codes can never
  // use up a customer's order attempts — and nobody can guess codes in bulk.
  const quoteKey = createHash("sha256").update(`promo-quote:${checkoutRateLimitKey(request.headers)}`).digest("hex");
  const { data: allowed, error: rateLimitError } = await supabase.rpc("wayne_consume_public_order_rate_limit", { client_key: quoteKey });
  if (rateLimitError) logger.error("promo_quote.rate_limit_unavailable", new Error(rateLimitError.message), { code: rateLimitError.code });
  if (rateLimitError || allowed !== true)
    return Response.json({ ok: false, message: "Too many code checks. Please wait a few minutes and try again." }, { status: 429, headers: { ...noStore, "Retry-After": "300" } });

  const { data, error } = await supabase.rpc("wayne_quote_promotion", { payload: parsed.data });
  if (error) {
    logger.error("promo_quote.failed", new Error(error.message), { code: error.code });
    return Response.json({ ok: false, message: "That code couldn't be checked. Please try again." }, { status: 400, headers: noStore });
  }
  const result = promoQuoteResultSchema.safeParse(data);
  if (!result.success)
    return Response.json({ ok: false, message: "That code couldn't be checked. Please try again." }, { status: 500, headers: noStore });
  return Response.json(result.data, { headers: noStore });
}
