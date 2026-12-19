import { z } from "zod";

export const payarcTipRecoverySchema = z.object({ id: z.uuid(), state: z.enum(["pending", "failed", "needs_review"]), amount_cents: z.number().int(), skipped: z.boolean() });

/** A card approved and held for the tip on its signed slip (database: wayne_pos_tip_queue). */
export const heldCardSchema = z.object({
  order_id: z.uuid(),
  order_number: z.string(), daily_number: z.number().int().nullable().optional().default(null),
  customer_name: z.string().nullable().transform((value) => value ?? ""),
  source: z.string(),
  fulfillment_type: z.string(),
  total_cents: z.number().int(),
  tip_already_cents: z.number().int(),
  is_test: z.boolean(),
  placed_at: z.string(),
  payment_id: z.uuid(),
  payarc_tip_recovery: payarcTipRecoverySchema.optional(),
  provider: z.string(),
  tip_mode: z.enum(["capture", "adjustment"]).optional(),
  authorized_cents: z.number().int(),
  card_brand: z.string().nullable(),
  card_last4: z.string().nullable(),
  authorized_at: z.string(),
  max_capture_cents: z.number().int(),
  entry: z.string(),
  /** On a driver's run: its tip goes in through Deliveries → cash-out. */
  with_driver: z.boolean(),
});
export type HeldCard = z.infer<typeof heldCardSchema>;

const tipLineSchema = z.object({ order_id: z.uuid(), tip_cents: z.number().int().min(0).max(100_000) });
export const tipRetrySchema = tipLineSchema.extend({
  payment_id: z.uuid(),
  retry_decline_id: z.string().regex(/^ch_[a-zA-Z0-9_]{1,100}$/),
});
export type TipRetry = z.infer<typeof tipRetrySchema>;

export const tipCaptureRequestSchema = z.union([
  z.object({ tips: z.tuple([tipRetrySchema]) }),
  z.object({ tips: z.array(tipLineSchema.strict()).min(1).max(100) }),
]);

/** The most tip that fits on the card (Stripe overcapture). */
export function tipRoom(card: Pick<HeldCard, "authorized_cents" | "max_capture_cents">) {
  return Math.max(0, card.max_capture_cents - card.authorized_cents);
}

/** Dollars typed from a slip ("4", "4.50", "$4.50") as cents; "" is no tip; null is not a number. */
export function parseTipInput(text: string): number | null {
  const clean = text.replace(/[$,\s]/g, "");
  if (!clean) return 0;
  if (!/^\d{1,4}(\.\d{0,2})?$/.test(clean)) return null;
  return Math.round(Number(clean) * 100);
}
