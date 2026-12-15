"use client";

import { isAvailableForOnlineFulfillment } from "@/lib/menu/availability";

import Link from "next/link";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatCents, parseMoneyToCents, type PublicMenu } from "@/lib/menu/schemas";
import {
  CART_STORAGE_KEY,
  cartLineUnitCents,
  cartSubtotalCents,
  describeLineModifiers,
  findMenuItem,
  readCart,
} from "@/lib/orders/cart";
import { checkoutInputSchema, orderCreatedSchema, type CartLine } from "@/lib/orders/schemas";
import { rewardsConsentText } from "@/lib/wayne/rewards";
import { useStorefrontBrand } from "@/components/site/storefront-brand";
import { SAVED_PROMO_STORAGE_KEY } from "@/lib/promotions/member-offers";
import {
  promoQuoteResultSchema,
  totalsWithPromo,
  type AppliedPromo,
} from "@/lib/promotions/quote";
import {
  cardCheckoutResultSchema,
  stripeConfirmResultSchema,
  stripeIntentResultSchema,
  type CheckoutPaymentConfig,
} from "@/lib/payments/schemas";
import {
  SquareCardField,
  type Tokenizer,
} from "@/components/payments/square-card-field";
import { PayarcCardField } from "@/components/payments/payarc-card-field";
import { StripeCardField, type StripeCardConfirm } from "@/components/payments/stripe-card-field";
import { GoogleAddressInput } from "@/components/checkout/google-address-input";
import {
  ORDER_DETAILS_STORAGE_KEY,
  readOrderDetails,
  residenceLabels,
  type OrderDetails,
} from "@/lib/orders/order-details";
import { uuid } from "@/lib/uuid";

type Fulfillment = "pickup" | "delivery";
type Props = {
  customTipsEnabled?: boolean;
  fulfillment: Fulfillment;
  menu: PublicMenu;
  /** Present only when the owner has switched real card payment on. */
  paymentConfig: CheckoutPaymentConfig | null;
  settings: {
    delivery_enabled: boolean;
    delivery_fee_cents: number;
    delivery_minimum_cents: number;
    pickup_enabled: boolean;
    pickup_minimum_cents: number;
    suggested_tip_percentages: number[];
    tax_rate_basis_points: number;
    test_ordering_enabled: boolean;
    tips_enabled: boolean;
  };
};

export function CheckoutClient({
  customTipsEnabled = false,
  fulfillment,
  menu,
  paymentConfig,
  settings,
}: Props) {
  const router = useRouter();
  const brand = useStorefrontBrand();
  const [cart, setCart] = useState<CartLine[]>([]);
  const [ready, setReady] = useState(false);
  const [presetTipCents, setPresetTipCents] = useState(0);
  const [customTip, setCustomTip] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const tokenizer = useRef<Tokenizer | null>(null);
  const stripeConfirm = useRef<StripeCardConfirm | null>(null);
  const [cardReady, setCardReady] = useState(false);
  /* Whatever the customer told us before they started ordering — their name, and
     for delivery the address — is filled in here so nobody types it twice. */
  const [details, setDetails] = useState<OrderDetails | null>(null);
  /* A code picked with "Use this code" on the member's offers page. */
  const [promoCode, setPromoCode] = useState("");
  /* The code the customer applied and what it takes off — shown before paying. */
  const [appliedPromo, setAppliedPromo] = useState<AppliedPromo | null>(null);
  const [promoMessage, setPromoMessage] = useState("");
  const [promoChecking, setPromoChecking] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const savedPromoCode = useRef("");
  useEffect(() => {
    const savedDetails = readOrderDetails(window.localStorage.getItem(ORDER_DETAILS_STORAGE_KEY));
    let savedPromo = "";
    try {
      savedPromo = (window.localStorage.getItem(SAVED_PROMO_STORAGE_KEY) ?? "").trim().slice(0, 40);
    } catch {
      savedPromo = "";
    }
    savedPromoCode.current = savedPromo;
    queueMicrotask(() => {
      setDetails(savedDetails);
      setPromoCode(savedPromo);
    });
  }, []);
  useEffect(() => {
    const saved = readCart(window.localStorage.getItem(CART_STORAGE_KEY));
    queueMicrotask(() => {
      setCart(saved);
      setReady(true);
    });
  }, []);
  const cartHasUnavailableItems = cart.some((line) => {
    const item = findMenuItem(menu, line.menu_item_id);
    return !item || !isAvailableForOnlineFulfillment(item, fulfillment);
  });
  const subtotal = cartSubtotalCents(menu, cart);
  const typedTip = customTip.trim();
  const customTipCents = typedTip && typedTip !== "."
    ? parseMoneyToCents(typedTip.replace(/^\./, "0.").replace(/\.$/, ""))
    : null;
  const invalidTip = typedTip !== "" && (
    customTipCents === null ||
    customTipCents > subtotal ||
    !checkoutInputSchema.shape.tip_cents.safeParse(customTipCents).success
  );
  const tipCents = typedTip ? (invalidTip ? 0 : customTipCents ?? 0) : presetTipCents;

  const deliveryFee =
    fulfillment === "delivery" ? settings.delivery_fee_cents : 0;
  // The delivery fee is not taxed (owner, 2026-10-11).
  const normalizedPromo = promoCode.trim().toUpperCase();
  const promoApplied = Boolean(appliedPromo && appliedPromo.code === normalizedPromo);
  const promoPending = Boolean(normalizedPromo) && !promoApplied;
  const { discount_cents: discount, tax_cents: tax, total_cents: total } = totalsWithPromo({
    subtotal_cents: subtotal,
    discount_cents: promoApplied && appliedPromo ? appliedPromo.discount_cents : 0,
    delivery_fee_cents: deliveryFee,
    tip_cents: tipCents,
    tax_rate_basis_points: settings.tax_rate_basis_points,
  });
  const minimum =
    fulfillment === "delivery"
      ? settings.delivery_minimum_cents
      : settings.pickup_minimum_cents;
  const enabled =
    settings.test_ordering_enabled &&
    (fulfillment === "delivery"
      ? settings.delivery_enabled
      : settings.pickup_enabled);

  const handleTokenizer = useCallback((next: Tokenizer | null) => {
    tokenizer.current = next;
    setCardReady(Boolean(next));
  }, []);
  const handleStripeConfirm = useCallback((next: StripeCardConfirm | null) => {
    stripeConfirm.current = next;
    setCardReady(Boolean(next));
  }, []);

  /* Checks the code against this cart on the server (same maths as the order)
     and shows the savings. Saves nothing — the order re-checks it when placed. */
  const applyPromo = useCallback(async (rawCode: string, quiet = false) => {
    const code = rawCode.trim().toUpperCase();
    if (!code) {
      setAppliedPromo(null);
      setPromoMessage("");
      return false;
    }
    const form = formRef.current ? new FormData(formRef.current) : null;
    setPromoChecking(true);
    if (!quiet) setPromoMessage("");
    try {
      const response = await fetch("/api/promotions/quote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fulfillment_type: fulfillment,
          promo_code: code,
          phone: String(form?.get("phone") ?? ""),
          sms_opt_in: form?.get("sms_opt_in") === "on",
          items: cart.map((line) => ({
            menu_item_id: line.menu_item_id,
            variant_id: line.variant_id,
            quantity: line.quantity,
            special_instructions: "",
            modifiers: line.modifiers,
            lists_included: true,
          })),
        }),
      });
      const parsed = promoQuoteResultSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        setAppliedPromo(null);
        setPromoMessage("That code couldn't be checked. Please try again.");
        return false;
      }
      if (!parsed.data.ok) {
        setAppliedPromo(null);
        setPromoMessage(parsed.data.message);
        return false;
      }
      setPromoCode(parsed.data.code);
      setAppliedPromo(parsed.data);
      setPromoMessage("");
      return true;
    } catch {
      setAppliedPromo(null);
      setPromoMessage("Connection problem. Check your connection and tap Apply again.");
      return false;
    } finally {
      setPromoChecking(false);
    }
  }, [cart, fulfillment]);

  /* A code saved from the member's offers page is applied as soon as the cart loads. */
  useEffect(() => {
    const saved = savedPromoCode.current;
    if (!ready || !cart.length || !saved) return;
    savedPromoCode.current = "";
    queueMicrotask(() => void applyPromo(saved));
  }, [applyPromo, cart.length, ready]);

  function selectTip(cents: number) {
    setCustomTip("");
    setPresetTipCents(cents);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || cartHasUnavailableItems || invalidTip) return;
    setError("");
    /* Never take payment for a code the customer hasn't seen the savings for:
       apply it first, show the new total, and let them tap Pay again. */
    if (promoPending) {
      const applied = await applyPromo(promoCode);
      setError(applied
        ? "Your promo code is applied. Check your new total, then tap Pay again."
        : "Fix or remove the promo code before placing your order.");
      return;
    }
    setPending(true);
    const form = new FormData(event.currentTarget);
    const idempotencyKey =
      window.sessionStorage.getItem("wayne-order-idempotency-v1") ??
      uuid();
    window.sessionStorage.setItem("wayne-order-idempotency-v1", idempotencyKey);
    const payload = {
      idempotency_key: idempotencyKey,
      fulfillment_type: fulfillment,
      first_name: String(form.get("first_name") ?? ""),
      last_name: String(form.get("last_name") ?? ""),
      phone: String(form.get("phone") ?? ""),
      email: String(form.get("email") ?? ""),
      sms_opt_in: form.get("sms_opt_in") === "on",
      email_opt_in: form.get("email_opt_in") === "on",
      tip_cents: tipCents,
      promo_code: promoApplied ? normalizedPromo : "",
      special_instructions: String(form.get("special_instructions") ?? ""),
      address: {
        address1: String(form.get("address1") ?? ""),
        address2: String(form.get("address2") ?? ""),
        city: String(form.get("city") ?? ""),
        state: String(form.get("state") ?? ""),
        postal_code: String(form.get("postal_code") ?? ""),
        delivery_instructions: fulfillment === "delivery" && details ? residenceLabels[details.residence_type] : "",
      },
      items: cart.map((line) => ({
        menu_item_id: line.menu_item_id,
        variant_id: line.variant_id,
        quantity: line.quantity,
        special_instructions: line.special_instructions,
        modifiers: line.modifiers,
        lists_included: true,
      })),
    };
    // Keep the saved copy in step with whatever they actually submitted, so the
    // address on the menu page is the one the order went to, and their next
    // order starts from the corrected version rather than the old one.
    try {
      window.localStorage.setItem(
        ORDER_DETAILS_STORAGE_KEY,
        JSON.stringify({
          ...(details ?? {}),
          fulfillment,
          first_name: payload.first_name,
          last_name: payload.last_name,
          phone: payload.phone,
          residence_type: details?.residence_type ?? "house",
          ...payload.address,
        }),
      );
    } catch {
      // Storage being unavailable is not a reason to fail an order.
    }

    try {
      if (paymentConfig?.provider === "stripe") {
        if (!stripeConfirm.current) {
          setError("Card entry is still loading. Wait a moment and try again.");
          return;
        }
        const response = await fetch("/api/payments/intent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const body: unknown = await response.json();
        if (!response.ok) {
          setError(typeof body === "object" && body !== null && "error" in body ? String(body.error) : "The payment could not be prepared.");
          return;
        }
        const intent = stripeIntentResultSchema.safeParse(body);
        if (!intent.success) {
          setError("The payment setup was invalid. Please call Wayne's Pizza before paying again.");
          return;
        }
        if (intent.data.payment_status !== "captured") {
          const confirmation = await stripeConfirm.current({
            clientSecret: intent.data.client_secret,
            name: `${payload.first_name} ${payload.last_name}`.trim(),
            email: payload.email || undefined,
            phone: payload.phone,
            postalCode: payload.address.postal_code || undefined,
          });
          const settledResponse = await fetch("/api/payments/intent/confirm", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ payment_id: intent.data.payment_id }),
          });
          const settledBody: unknown = await settledResponse.json();
          const settled = stripeConfirmResultSchema.safeParse(settledBody);
          if (confirmation.error || !settledResponse.ok || !settled.success || settled.data.payment_status === "failed") {
            window.sessionStorage.removeItem("wayne-order-idempotency-v1");
            setError(confirmation.error?.message ?? (typeof settledBody === "object" && settledBody !== null && "error" in settledBody ? String(settledBody.error) : "The card was not charged. Try another card."));
            return;
          }
          window.localStorage.removeItem(CART_STORAGE_KEY);
          window.localStorage.removeItem(SAVED_PROMO_STORAGE_KEY);
          window.sessionStorage.removeItem("wayne-order-idempotency-v1");
          router.push(`/order/${settled.data.id}?token=${settled.data.public_access_token}`);
          return;
        }
        window.localStorage.removeItem(CART_STORAGE_KEY);
        window.localStorage.removeItem(SAVED_PROMO_STORAGE_KEY);
        window.sessionStorage.removeItem("wayne-order-idempotency-v1");
        router.push(`/order/${intent.data.id}?token=${intent.data.public_access_token}`);
        return;
      }

      if (paymentConfig?.provider === "square" || paymentConfig?.provider === "payarc") {
        if (!tokenizer.current) {
          setError("Card entry is still loading. Wait a moment and try again.");
          return;
        }
        // The card is tokenized in the processor's own frame; only a one-time token
        // reaches this code, and the order and the charge happen in one request so a
        // closed tab cannot leave a paid order unplaced.
        const card = await tokenizer.current({
          amountCents: total,
          billingPostalCode: String(form.get("postal_code") ?? "") || undefined,
        });
        const response = await fetch("/api/payments/card", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            order: payload,
            payment: {
              source_id: card.token,
              verification_token: card.verificationToken,
              idempotency_key: idempotencyKey,
            },
          }),
        });
        const body: unknown = await response.json();
        if (!response.ok) {
          setError(
            typeof body === "object" && body !== null && "error" in body
              ? String(body.error)
              : "The payment could not be completed.",
          );
          return;
        }
        const paid = cardCheckoutResultSchema.safeParse(body);
        if (!paid.success) {
          setError(
            `The payment confirmation was invalid. Please call ${brand.storeName} before paying again.`,
          );
          return;
        }
        window.localStorage.removeItem(CART_STORAGE_KEY);
        window.localStorage.removeItem(SAVED_PROMO_STORAGE_KEY);
        window.sessionStorage.removeItem("wayne-order-idempotency-v1");
        router.push(
          `/order/${paid.data.id}?token=${paid.data.public_access_token}`,
        );
        return;
      }

      const response = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json();
      if (!response.ok) {
        setError(
          typeof body === "object" && body !== null && "error" in body
            ? String(body.error)
            : "Order could not be placed.",
        );
        return;
      }
      const result = orderCreatedSchema.safeParse(body);
      if (!result.success) {
        setError(`Order confirmation was invalid. Please call ${brand.storeName}.`);
        return;
      }
      window.localStorage.removeItem(CART_STORAGE_KEY);
      window.localStorage.removeItem(SAVED_PROMO_STORAGE_KEY);
      window.sessionStorage.removeItem("wayne-order-idempotency-v1");
      router.push(
        `/order/${result.data.id}?token=${result.data.public_access_token}`,
      );
    } catch (cause) {
      setError(
        cause instanceof Error && paymentConfig
          ? cause.message
          : "Connection problem. Your cart is safe; please try again.",
      );
    } finally {
      setPending(false);
    }
  }

  if (!ready)
    return <p className="mt-8 text-wayne-muted">Loading your cart…</p>;
  if (!cart.length)
    return (
      <div className="mt-8 rounded-2xl border border-wayne-border bg-white p-8 text-center">
        <h2 className="text-2xl font-black">Your cart is empty</h2>
        <Button asChild className="mt-5">
          <Link href={`/menu?fulfillment=${fulfillment}`}>Return to menu</Link>
        </Button>
      </div>
    );

  return (
    <form
      className="mt-8 grid gap-7 lg:grid-cols-[1fr_22rem]"
      onBlur={(event) => {
        // A members-only or personal code is matched to the phone number once it's typed in.
        const target: EventTarget = event.target;
        if (!(target instanceof HTMLInputElement)) return;
        if (target.name === "phone" && appliedPromo?.needs_phone && promoApplied && target.value.replace(/\D/g, "").length >= 10)
          void applyPromo(appliedPromo.code, true);
      }}
      onSubmit={submit}
      ref={formRef}
    >
      <div className="grid gap-6">
        <section className="rounded-2xl border border-wayne-border bg-white p-6">
          <h2 className="text-2xl font-black">Your details</h2>
          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <Input
              defaultValue={details?.first_name ?? ""}
              key={`first-${details?.first_name ?? ""}`}
              label="First name"
              name="first_name"
              required
            />
            <Input
              defaultValue={details?.last_name ?? ""}
              key={`last-${details?.last_name ?? ""}`}
              label="Last name"
              name="last_name"
              required
            />
            <Input
              defaultValue={details?.phone ?? ""}
              key={`phone-${details?.phone ?? ""}`}
              label="Phone"
              name="phone"
              required
              type="tel"
            />
            <Input label="Email (optional)" name="email" type="email" />
          </div>
        </section>
        {fulfillment === "delivery" ? (
          <section className="rounded-2xl border border-wayne-border bg-white p-6">
            <h2 className="text-2xl font-black">Delivery address</h2>
            {details?.address1 ? (
              /* The address they gave before they started ordering, shown back to
                 them here so a wrong street is caught now and not by a driver. */
              <p className="mt-3 rounded-xl bg-wayne-ok-soft p-3 text-sm font-semibold">
                Delivering to {details.address1}
                {details.address2 ? `, ${details.address2}` : ""} —{" "}
                {residenceLabels[details.residence_type].toLowerCase()}. Change
                anything below if it is not right.
              </p>
            ) : null}
            <div className="mt-5 grid gap-4 sm:grid-cols-2">
              <GoogleAddressInput
                defaultValue={details?.address1 ?? ""}
                key={`address1-${details?.address1 ?? ""}`}
              />
              <Input
                defaultValue={details?.address2 ?? ""}
                key={`address2-${details?.address2 ?? ""}`}
                label="Apartment / unit (optional)"
                name="address2"
              />
              <Input
                defaultValue={details?.city ?? ""}
                key={`city-${details?.city ?? ""}`}
                label="City"
                name="city"
                required
              />
              <Input
                defaultValue={details?.state || brand.state}
                key={`state-${details?.state ?? ""}`}
                label="State"
                name="state"
                required
              />
              <Input
                defaultValue={details?.postal_code ?? ""}
                key={`zip-${details?.postal_code ?? ""}`}
                label="Postal code"
                name="postal_code"
                required
              />
            </div>
          </section>
        ) : null}
        <section className="rounded-2xl border border-wayne-border bg-white p-6">
          <h2 className="text-2xl font-black">Deals</h2>
          <p className="mt-2 text-sm text-wayne-muted">
            Keep up with {brand.shortName} deals if you’d like. These choices are optional
            and do not affect your order updates.
          </p>
          <div className="mt-4 grid gap-3">
            {brand.services.includes("sms") ? <>
              <Check label={`Send me ${brand.brandName} text deals`} name="sms_opt_in" />
              <p className="-mt-1 pl-8 text-xs leading-5 text-wayne-muted">
                {rewardsConsentText(brand.brandName)} See our{" "}
                <Link className="underline" href="/terms">Terms</Link> and{" "}
                <Link className="underline" href="/privacy">Privacy Policy</Link>.
              </p>
            </> : null}
            <Check
              label={`Send me ${brand.brandName} email deals`}
              name="email_opt_in"
            />
          </div>
        </section>
        <section className="rounded-2xl border border-wayne-border bg-white p-6">
          <label className="grid gap-2 font-bold">Order notes (optional)
            <textarea className="rounded-xl border border-wayne-border p-3 font-normal" name="special_instructions" maxLength={1500} rows={3} placeholder="Special requests for the kitchen" />
          </label>
          <p className="mt-2 text-sm text-wayne-muted">Choose priced extras from the menu when available. Requests in notes may cost extra; we will confirm the added charge with you.</p>
        </section>
        {paymentConfig ? (
          <section className="rounded-2xl border border-wayne-border bg-white p-6">
            <h2 className="text-2xl font-black">Card payment</h2>
            <p className="mt-2 text-sm text-wayne-muted">
              Your card is charged for {formatCents(total)} when you place the
              order.
            </p>
            <div className="mt-4">
              {paymentConfig.provider === "stripe" ? (
                <StripeCardField config={paymentConfig} onReady={handleStripeConfirm} onStatus={setError} />
              ) : paymentConfig.provider === "payarc" ? (
                <PayarcCardField config={paymentConfig} onReady={handleTokenizer} onStatus={setError} />
              ) : (
                <SquareCardField config={paymentConfig} onReady={handleTokenizer} onStatus={setError} />
              )}
            </div>
          </section>
        ) : (
          <section className="rounded-2xl border border-wayne-warn/40 bg-wayne-warn-soft p-6">
            <h2 className="text-2xl font-black">TEST / MANUAL payment</h2>
            <p className="mt-2">
              No card information is requested and no payment is collected. This
              order is saved as unpaid test data.
            </p>
          </section>
        )}
      </div>
      <aside className="self-start rounded-2xl border border-wayne-border bg-white p-5 shadow-sm lg:sticky lg:top-5">
        <h2 className="text-2xl font-black capitalize">{fulfillment} order</h2>
        <div className="mt-5 grid gap-4">
          {cart.map((line) => {
            const item = findMenuItem(menu, line.menu_item_id);
            const variant = item?.variants.find(
              (candidate) => candidate.id === line.variant_id,
            );
            return (
              <div
                className="border-b border-wayne-border pb-3"
                key={line.line_id}
              >
                <div className="flex justify-between gap-3">
                  <div>
                    <strong>
                      {line.quantity}× {item?.name ?? "Unavailable item"}
                    </strong>
                    {variant ? (
                      <p className="text-sm text-wayne-muted">{variant.name}</p>
                    ) : null}
                    <CartLineOptions item={item} line={line} />
                  </div>
                  <strong>
                    {formatCents(cartLineUnitCents(menu, line) * line.quantity)}
                  </strong>
                </div>
              </div>
            );
          })}
        </div>
        <div className="mt-5 grid gap-2 text-sm">
          <TotalRow label="Subtotal" value={subtotal} />
          {promoApplied && appliedPromo ? (
            <div className="flex justify-between font-bold text-wayne-ok">
              <span>Promo ({appliedPromo.code})</span>
              <span>−{formatCents(discount)}</span>
            </div>
          ) : null}
          <TotalRow label="Estimated delivery fee" value={deliveryFee} />
          <TotalRow label="Estimated tax" value={tax} />
          <TotalRow label="Tip" value={tipCents} />
          <TotalRow emphasis label="Total" value={total} />
        </div>
        <div className="mt-5 grid gap-2 text-sm font-semibold">
          <label htmlFor="promo_code">Promo code (optional)</label>
          <div className="flex gap-2">
            <input
              autoCapitalize="characters"
              autoComplete="off"
              className="min-h-11 min-w-0 flex-1 rounded-lg border border-wayne-border px-3 uppercase"
              disabled={pending}
              id="promo_code"
              maxLength={40}
              name="promo_code"
              onChange={(event) => {
                setPromoCode(event.target.value);
                setPromoMessage("");
              }}
              onKeyDown={(event) => {
                // Enter applies the code instead of placing the order.
                if (event.key === "Enter") {
                  event.preventDefault();
                  void applyPromo(promoCode);
                }
              }}
              spellCheck={false}
              value={promoCode}
            />
            {promoApplied ? (
              <button
                className="min-h-11 rounded-lg border border-wayne-border px-4 font-bold"
                disabled={pending}
                onClick={() => {
                  setPromoCode("");
                  setAppliedPromo(null);
                  setPromoMessage("");
                  try {
                    window.localStorage.removeItem(SAVED_PROMO_STORAGE_KEY);
                  } catch {
                    // Nothing to clear.
                  }
                }}
                type="button"
              >
                Remove
              </button>
            ) : (
              <button
                className="min-h-11 rounded-lg bg-wayne-ink px-4 font-bold text-white disabled:opacity-50"
                disabled={pending || promoChecking || !normalizedPromo}
                onClick={() => void applyPromo(promoCode)}
                type="button"
              >
                {promoChecking ? "Checking…" : "Apply"}
              </button>
            )}
          </div>
        </div>
        {promoApplied && appliedPromo ? (
          <div aria-live="polite" className="mt-2 rounded-lg bg-wayne-ok-soft p-3 text-sm">
            <strong className="text-wayne-ok">You saved {formatCents(discount)}!</strong>
          </div>
        ) : promoMessage ? (
          <p aria-live="polite" className="mt-2 rounded-lg bg-wayne-alert-soft p-3 text-sm font-bold text-wayne-alert">{promoMessage}</p>
        ) : promoPending ? (
          <p className="mt-2 text-sm text-wayne-muted">Tap Apply to see your savings.</p>
        ) : null}
        {settings.tips_enabled ? (
          <div className="mt-5">
            <strong className="text-sm">Tip</strong>
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                className="rounded-full border px-3 py-2 text-sm font-bold"
                onClick={() => selectTip(0)}
                type="button"
              >
                None
              </button>
              {settings.suggested_tip_percentages.map((percent) => (
                <button
                  className="rounded-full border px-3 py-2 text-sm font-bold"
                  key={percent}
                  onClick={() =>
                    selectTip(Math.round((subtotal * percent) / 100))
                  }
                  type="button"
                >
                  {percent}%
                </button>
              ))}
            </div>
            {customTipsEnabled ? (
              <Input
                className="mt-3 max-w-64"
                error={invalidTip ? `Enter a tip up to ${formatCents(subtotal)}, with up to two decimal places.` : undefined}
                id="custom-tip"
                inputMode="decimal"
                label="Custom tip ($)"
                maxLength={12}
                onChange={(event) => {
                  setPresetTipCents(0);
                  setCustomTip(event.target.value);
                }}
                placeholder="0.00"
                value={customTip}
              />
            ) : null}
          </div>
        ) : null}
        {subtotal < minimum ? (
          <p className="mt-4 rounded-lg bg-wayne-alert-soft p-3 text-sm font-bold text-wayne-alert">
            Add {formatCents(minimum - subtotal)} to meet the {fulfillment}{" "}
            minimum.
          </p>
        ) : null}
        {cartHasUnavailableItems ? (
          <p className="mt-4 rounded-lg bg-wayne-alert-soft p-3 text-sm font-bold text-wayne-alert" role="alert">
            Some items are unavailable for {fulfillment}. Edit your cart or switch the order type.
          </p>
        ) : null}
        {error ? (
          <p
            aria-live="polite"
            className="mt-4 rounded-lg bg-wayne-alert-soft p-3 text-sm font-bold text-wayne-alert"
          >
            {error}
          </p>
        ) : null}
        <Button
          className="mt-5 w-full"
          disabled={
            pending ||
            promoChecking ||
            invalidTip ||
            !enabled ||
            cartHasUnavailableItems ||
            subtotal < minimum ||
            (Boolean(paymentConfig) && !cardReady)
          }
          type="submit"
        >
          {pending
            ? paymentConfig
              ? "Charging once…"
              : "Placing once…"
            : paymentConfig
              ? promoPending ? "Apply code to continue" : `Pay ${formatCents(total)} and place order`
              : "Place test order"}
        </Button>
        <Button asChild className="mt-3 w-full" variant="secondary">
          <Link href={`/menu?fulfillment=${fulfillment}`}>Edit cart</Link>
        </Button>
      </aside>
    </form>
  );
}

function CartLineOptions({
  item,
  line,
}: {
  item: PublicMenu[number]["items"][number] | undefined;
  line: CartLine;
}) {
  if (!item) return null;
  const options = describeLineModifiers(item, line).map((note) => note.label);
  return (
    <>
      {options.length ? (
        <p className="mt-1 text-sm text-wayne-muted">{options.join(", ")}</p>
      ) : null}
      {line.special_instructions ? <p className="mt-1 text-sm text-wayne-muted">Note: {line.special_instructions}</p> : null}
    </>
  );
}

function Check({ label, name }: { label: string; name: string }) {
  return (
    <label className="flex min-h-11 items-center gap-3 text-sm font-semibold">
      <input className="h-5 w-5 accent-wayne-red" name={name} type="checkbox" />
      {label}
    </label>
  );
}

function TotalRow({
  emphasis = false,
  label,
  value,
}: {
  emphasis?: boolean;
  label: string;
  value: number;
}) {
  return (
    <div
      className={`flex justify-between ${emphasis ? "mt-2 border-t pt-3 text-lg font-black" : ""}`}
    >
      <span>{label}</span>
      <span>{formatCents(value)}</span>
    </div>
  );
}
