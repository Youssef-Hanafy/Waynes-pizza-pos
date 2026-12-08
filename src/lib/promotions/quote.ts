import { z } from "zod";
import { orderLineSchema } from "@/lib/orders/schemas";

/**
 * Online checkout asks for this before payment so the customer sees what a
 * promo code takes off.  The database works it out with the same maths the
 * order uses (wayne_quote_promotion); the order re-checks it when placed.
 */
export const promoQuoteInputSchema = z.object({
  fulfillment_type: z.enum(["pickup", "delivery"]),
  promo_code: z.string().trim().min(1, "Enter a promo code.").max(40, "That code isn't valid."),
  phone: z.string().trim().max(40).default(""),
  sms_opt_in: z.boolean().default(false),
  items: z.array(orderLineSchema.omit({ open_item: true }).extend({
    special_instructions: z.string().max(500).transform(() => ""),
  })).min(1, "Add something to your cart first.").max(50),
});

export const promoQuoteResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    code: z.string(),
    description: z.string(),
    discount_cents: z.number().int().positive(),
    subtotal_cents: z.number().int().nonnegative(),
    tax_cents: z.number().int().nonnegative(),
    needs_phone: z.boolean(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);

export type PromoQuoteInput = z.input<typeof promoQuoteInputSchema>;
export type PromoQuote = z.infer<typeof promoQuoteResultSchema>;
export type AppliedPromo = Extract<PromoQuote, { ok: true }>;

/** The numbers checkout shows once a code is applied — same rounding as the order. */
export function totalsWithPromo(input: {
  subtotal_cents: number;
  discount_cents: number;
  delivery_fee_cents: number;
  tip_cents: number;
  tax_rate_basis_points: number;
}) {
  const discount = Math.min(Math.max(input.discount_cents, 0), input.subtotal_cents);
  const taxable = input.subtotal_cents - discount;
  // Delivery fee is not taxed (owner, 2026-10-11).
  const tax = Math.round((taxable * input.tax_rate_basis_points) / 10_000);
  return {
    discount_cents: discount,
    tax_cents: tax,
    total_cents: taxable + input.delivery_fee_cents + tax + input.tip_cents,
  };
}
