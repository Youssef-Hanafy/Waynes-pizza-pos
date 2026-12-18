"use client";

import { useStorefrontBrand } from "@/components/site/storefront-brand";
import { RewardsButton } from "@/components/site/rewards-experience";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { SiteIcon } from "@/components/site/site-icon";
import { MenuImage } from "@/components/site/menu-image";
import { Button } from "@/components/ui/button";
import { isAvailableForOnlineFulfillment, isMenuItemAvailableNow } from "@/lib/menu/availability";
import { getLimitedTimeFlavorGroup, isComingSoonItem, isLimitedTimeCategory } from "@/lib/menu/limited-time";
import {
  countedPortions,
  groupSizeRule,
  choiceAllowsExtra,
  CART_STORAGE_KEY,
  cartLineUnitCents,
  cartSubtotalCents,
  choicePriceDeltaCents,
  choiceUsesGroupPortionPrice,
  describeLineModifiers,
  findMenuItem,
  includedSelection,
  resizeIncludedSelection,
  isExtraChoice,
  isIncludedChoice,
  isInstructionChoice,
  readCart,
} from "@/lib/orders/cart";
import { formatCents, type PublicMenu } from "@/lib/menu/schemas";
import { OrderStartGate } from "@/components/site/order-start-gate";
import {
  ORDER_DETAILS_STORAGE_KEY,
  estimateRange,
  orderDetailsComplete,
  readOrderDetails,
  residenceLabels,
  type OrderDetails,
} from "@/lib/orders/order-details";
import type { CartLine } from "@/lib/orders/schemas";
import { uuid } from "@/lib/uuid";

type Fulfillment = "pickup" | "delivery";
const FULFILLMENT_STORAGE_KEY = "wayne-fulfillment-v1";
type MenuItem = PublicMenu[number]["items"][number];
type Props = {
  menu: PublicMenu;
  initialFulfillment: Fulfillment;
  orderingOpen: boolean;
  pickupEnabled: boolean;
  deliveryEnabled: boolean;
  timezone: string;
  initialItemId?: string;
  initialChoiceId?: string;
  pickupMinutes: number;
  deliveryMinutes: number;
};

export function OrderMenuClient({
  menu,
  initialFulfillment,
  orderingOpen,
  pickupEnabled,
  deliveryEnabled,
  timezone,
  initialItemId,
  initialChoiceId,
  pickupMinutes,
  deliveryMinutes,
}: Props) {
  const requestedFulfillment = useSearchParams().get("fulfillment");
  const brand = useStorefrontBrand();
  const [savedFulfillment, setSavedFulfillment] = useState<Fulfillment | null>(null);
  const explicitFulfillment = requestedFulfillment === "pickup" || requestedFulfillment === "delivery"
    ? requestedFulfillment
    : null;
  const fulfillment = explicitFulfillment ?? savedFulfillment ?? initialFulfillment;
  const [cart, setCart] = useState<CartLine[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [selected, setSelected] = useState<MenuItem | null>(() => {
    const item = initialItemId ? findMenuItem(menu, initialItemId) : undefined;
    return item && isAvailableForOnlineFulfillment(item, initialFulfillment) ? item : null;
  });
  const [prefilledChoice, setPrefilledChoice] = useState(initialChoiceId);
  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState(menu[0]?.id ?? "");
  const [announcement, setAnnouncement] = useState("");
  const normalizedQuery = query.trim().toLowerCase();
  const fulfillmentMenu = useMemo(() => menu.map((category) => ({
    ...category,
    items: category.items.filter((item) => isAvailableForOnlineFulfillment(item, fulfillment)),
  })).filter((category) => category.items.length), [menu, fulfillment]);
  const visibleCategory = fulfillmentMenu.find((category) => category.id === activeCategory) ?? fulfillmentMenu[0];
  const visibleMenu = normalizedQuery
    ? fulfillmentMenu
        .map((category) => ({
          ...category,
          items: category.items.filter((item) =>
            `${item.name} ${item.description}`
              .toLowerCase()
              .includes(normalizedQuery),
          ),
        }))
        .filter((category) => category.items.length)
    : visibleCategory ? [visibleCategory] : [];
  useEffect(() => {
    function followHash() {
      const id = window.location.hash.replace("#category-", "");
      if (menu.some((category) => category.id === id)) {
        setActiveCategory(id);
        setQuery("");
      }
    }
    queueMicrotask(followHash);
    window.addEventListener("hashchange", followHash);
    return () => window.removeEventListener("hashchange", followHash);
  }, [menu]);
  const [editingLine, setEditingLine] = useState<CartLine | null>(null);
  /* Delivery cannot be quoted without an address and pickup cannot be called
     out without a name, so both are asked for before the first item goes in the
     cart rather than at the end. */
  const [details, setDetails] = useState<OrderDetails | null>(null);
  const [detailsReady, setDetailsReady] = useState(false);
  /* null means "decide from what we know": the gate opens by itself when the
     details for this fulfillment are missing. Opening or dismissing it by hand
     overrides that until the fulfillment changes. */
  const [gateManual, setGateManual] = useState<{ fulfillment: Fulfillment; open: boolean } | null>(null);

  useEffect(() => {
    let savedDetails: OrderDetails | null = null;
    let savedMode: Fulfillment | null = null;
    try {
      savedDetails = readOrderDetails(window.localStorage.getItem(ORDER_DETAILS_STORAGE_KEY));
      const storedMode = window.localStorage.getItem(FULFILLMENT_STORAGE_KEY);
      savedMode = storedMode === "pickup" || storedMode === "delivery"
        ? storedMode
        : savedDetails?.fulfillment ?? null;
    } catch {
      // The URL carries the selection when browser storage is unavailable.
    }
    queueMicrotask(() => {
      setDetails(savedDetails);
      setSavedFulfillment(savedMode);
      setDetailsReady(true);
    });
  }, []);
  useEffect(() => {
    if (!explicitFulfillment) return;
    queueMicrotask(() => setSavedFulfillment(explicitFulfillment));
    try {
      window.localStorage.setItem(FULFILLMENT_STORAGE_KEY, explicitFulfillment);
    } catch {
      // The URL carries the selection when browser storage is unavailable.
    }
  }, [explicitFulfillment]);
  useEffect(() => {
    const saved = readCart(window.localStorage.getItem(CART_STORAGE_KEY));
    queueMicrotask(() => {
      setCart(saved);
      setHydrated(true);
    });
  }, []);
  useEffect(() => {
    if (hydrated)
      window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(cart));
  }, [cart, hydrated]);

  const fulfillmentAvailable =
    fulfillment === "pickup" ? pickupEnabled : deliveryEnabled;
  const canCheckout = orderingOpen && fulfillmentAvailable;
  const cartHasUnavailableItems = cart.some((line) => {
    const item = findMenuItem(menu, line.menu_item_id);
    return !item || !isAvailableForOnlineFulfillment(item, fulfillment);
  });
  const subtotal = cartSubtotalCents(menu, cart);
  const itemCount = cart.reduce((sum, line) => sum + line.quantity, 0);
  function changeFulfillment(next: Fulfillment) {
    if (next === fulfillment) return;
    if (selected && !isAvailableForOnlineFulfillment(selected, next)) {
      setSelected(null);
      setEditingLine(null);
    }
    // Delivery and pickup ask for different things, so the question is open again.
    setGateManual(null);
    window.history.replaceState(null, "", `/menu?fulfillment=${next}`);
  }

  function saveDetails(next: OrderDetails) {
    setDetails(next);
    try {
      window.localStorage.setItem(ORDER_DETAILS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // A browser with storage blocked still gets to order; checkout simply asks
      // for the address again rather than failing here.
    }
    setGateManual(null);
  }

  function setOrderPrompt(open: boolean) {
    setGateManual({ fulfillment, open });
  }

  const detailsSet = orderDetailsComplete(details, fulfillment);
  // Ask as soon as the choice is made, not when they try to leave with a cart.
  const gateOpen = detailsReady && (gateManual?.fulfillment === fulfillment
    ? gateManual.open
    : canCheckout && !detailsSet);

  function chooseCategory(categoryId: string) {
    setActiveCategory(categoryId);
    setQuery("");
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#category-${categoryId}`);
    window.requestAnimationFrame(() => document.getElementById(`category-${categoryId}`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  return (
    <div className="site-container ordering-layout">
      <div className="menu-main">
        {detailsSet && details ? (
          <div className="order-gate-summary">
            <SiteIcon name={fulfillment === "delivery" ? "truck" : "bag"} size={17} />
            <span>
              {fulfillment === "delivery" ? (
                <>
                  <strong>{details.address1}</strong>
                  {details.address2 ? `, ${details.address2}` : ""} ·{" "}
                  {residenceLabels[details.residence_type]} ·{" "}
                  {estimateRange(deliveryMinutes)}
                </>
              ) : (
                <>
                  Pickup for <strong>{details.first_name}</strong> ·{" "}
                  {estimateRange(pickupMinutes)}
                </>
              )}
            </span>
            <button onClick={() => setOrderPrompt(true)} type="button">
              Change
            </button>
          </div>
        ) : null}
        <div className="fulfillment-toolbar">
          <div>
            <span className="eyebrow">YOUR ORDER, YOUR WAY</span>
            <p>
              <SiteIcon
                name={fulfillment === "pickup" ? "bag" : "truck"}
                size={16}
              />
              <strong>
                {fulfillment === "pickup" ? "Pickup" : "Delivery"}
              </strong>
              <span>
                · Approx.{" "}
                {fulfillment === "pickup" ? pickupMinutes : deliveryMinutes} min
              </span>
            </p>
          </div>
          <div className="fulfillment-toggle">
            <button
              type="button"
              aria-pressed={fulfillment === "pickup"}
              disabled={!pickupEnabled}
              onClick={() => changeFulfillment("pickup")}
            >
              <SiteIcon name="bag" size={16} />
              Pickup
            </button>
            <button
              type="button"
              aria-pressed={fulfillment === "delivery"}
              disabled={!deliveryEnabled}
              onClick={() => changeFulfillment("delivery")}
            >
              <SiteIcon name="truck" size={16} />
              Delivery
            </button>
          </div>
        </div>
        <label className="menu-search">
          <SiteIcon name="search" size={19} />
          <input
            type="search"
            aria-label="Search the menu"
            placeholder="Search for your next favorite…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery("")}
            >
              <SiteIcon name="close" size={17} />
            </button>
          )}
        </label>
        {!orderingOpen ? (
          <p className="mt-4 rounded-xl border border-wayne-warn/30 bg-wayne-warn-soft p-4 font-semibold">
            Online ordering is currently closed. You can browse, but checkout is
            unavailable.
          </p>
        ) : !fulfillmentAvailable ? (
          <p className="mt-4 rounded-xl border border-wayne-warn/30 bg-wayne-warn-soft p-4 font-semibold">
            Online {fulfillment} is currently unavailable.
          </p>
        ) : null}
        <div className="menu-category-board">
          <p>Pick a category</p>
          <div className="menu-category-cards">
            {fulfillmentMenu.map((category) => (
              <button
                aria-pressed={!query && visibleCategory?.id === category.id}
                className="menu-category-card"
                key={category.id}
                onClick={() => chooseCategory(category.id)}
                type="button"
              >
                <MenuImage
                  alt={category.image_alt || category.name}
                  name={category.name}
                  category={category.name}
                  path={category.image_path}
                  sizes="(max-width: 700px) 45vw, 200px"
                />
                <span>
                  {category.name}
                  <small>
                    {category.items.length} item
                    {category.items.length === 1 ? "" : "s"}
                  </small>
                </span>
              </button>
            ))}
          </div>
        </div>
        <nav aria-label="Menu categories" className="menu-category-nav">
          {fulfillmentMenu.map((category) => (
            <button
              type="button"
              aria-pressed={!query && visibleCategory?.id === category.id}
              key={category.id}
              onClick={() => chooseCategory(category.id)}
            >
              {category.name}
            </button>
          ))}
        </nav>
        <div className="menu-results" aria-live="polite">
          {query && (
            <p>
              {visibleMenu.reduce(
                (sum, category) => sum + category.items.length,
                0,
              )}{" "}
              results for “{query}”
            </p>
          )}
          {!visibleMenu.length && (
            <div className="menu-no-results">
              <SiteIcon name="search" size={36} />
              <h2>No bites just yet.</h2>
              <p>Try “pizza,” “chicken,” or another favorite.</p>
              <button className="text-link" onClick={() => setQuery("")}>
                Browse the menu <SiteIcon name="arrow" size={18} />
              </button>
            </div>
          )}
        </div>
        <div className="mt-6 space-y-14">
          {visibleMenu.map((category) => (
            <section
              className="menu-category-section"
              id={`category-${category.id}`}
              key={category.id}
            >
              <div className="menu-category-heading">
                <h2>{category.name}</h2>
                <span>{category.items.length} delicious choices</span>
              </div>
              {category.description ? (
                <p className="mt-2 max-w-2xl text-wayne-muted">
                  {category.description}
                </p>
              ) : null}
              <div className="menu-product-grid">
                {category.items.map((item) => {
                  const available = isMenuItemAvailableNow(item, timezone);
                  const comingSoon = isLimitedTimeCategory(category) && isComingSoonItem(item);
                  return (
                    <article
                      className={`menu-product group ${item.sold_out || !available ? "opacity-65" : ""}`}
                      key={item.id}
                    >
                      <MenuImage
                        alt={item.image_alt || item.name}
                        name={item.name}
                        category={category.name}
                        sizes="(max-width: 360px) 76px, (max-width: 700px) 96px, (max-width: 1024px) 45vw, 28vw"
                        path={item.image_path}
                      />
                      <div className="menu-product-content">
                        <div className="menu-product-heading">
                          <h3 className="menu-product-name">{item.special ? "⭐ " : ""}{item.name}</h3>
                          <span className="menu-product-price">
                            {comingSoon ? "Coming soon" : item.variants.length
                              ? `From ${formatCents(Math.min(...item.variants.map((variant) => variant.price_cents)))}`
                              : formatCents(item.base_price_cents)}
                          </span>
                        </div>
                        <p className="menu-product-description">
                          {item.special_note || item.description}
                        </p>
                        <Button
                          className="menu-customize-button"
                          disabled={item.sold_out || !available || !canCheckout}
                          onClick={() => { setPrefilledChoice(undefined); setSelected(item); }}
                          type="button"
                        >
                          {comingSoon ? "Coming soon" : item.sold_out ? (
                            "Sold out"
                          ) : !available ? (
                            "Unavailable now"
                          ) : (
                            <>
                              <span>Customize & add</span>
                              <SiteIcon name="plus" size={17} />
                            </>
                          )}
                        </Button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
      <aside className="order-cart" id="cart">
        <p className="eyebrow cart-eyebrow">
          <SiteIcon name="bag" size={16} /> MADE FOR YOU
        </p>
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-black">Your order</h2>
          <span className="rounded-full bg-wayne-cream px-3 py-1 text-sm font-bold">
            {itemCount} item{itemCount === 1 ? "" : "s"}
          </span>
        </div>
        {cart.length ? (
          <div className="mt-5 grid gap-4">
            {cart.map((line) => {
              const item = findMenuItem(menu, line.menu_item_id);
              const variant = item?.variants.find(
                (candidate) => candidate.id === line.variant_id,
              );
              return (
                <div
                  className="border-b border-wayne-border pb-4"
                  key={line.line_id}
                >
                  <div className="flex justify-between gap-3">
                    <div>
                      <strong>{item?.name ?? "Unavailable item"}</strong>
                      {item && !isAvailableForOnlineFulfillment(item, fulfillment) ? (
                        <p className="text-sm font-semibold text-wayne-alert">Unavailable for {fulfillment}</p>
                      ) : null}
                      {variant ? (
                        <p className="text-sm text-wayne-muted">
                          {variant.name}
                        </p>
                      ) : null}
                      <CartLineOptions item={item} line={line} />
                    </div>
                    <strong>
                      {formatCents(
                        cartLineUnitCents(menu, line) * line.quantity,
                      )}
                    </strong>
                  </div>
                  <div className="mt-3 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <button
                        aria-label={`Decrease ${item?.name ?? "item"}`}
                        className="cart-quantity-button"
                        onClick={() =>
                          setCart(
                            updateQuantity(
                              cart,
                              line.line_id,
                              line.quantity - 1,
                            ),
                          )
                        }
                      >
                        −
                      </button>
                      <span className="min-w-5 text-center font-bold">
                        {line.quantity}
                      </span>
                      <button
                        aria-label={`Increase ${item?.name ?? "item"}`}
                        className="cart-quantity-button"
                        onClick={() =>
                          setCart(
                            updateQuantity(
                              cart,
                              line.line_id,
                              line.quantity + 1,
                            ),
                          )
                        }
                      >
                        +
                      </button>
                    </div>
                    <button
                      className="text-sm font-bold underline"
                      onClick={() => {
                        if (!item) return;
                        setEditingLine(line);
                        setSelected(item);
                      }}
                      type="button"
                    >
                      Edit item
                    </button>
                    <button
                      className="text-sm font-bold text-wayne-red underline"
                      onClick={() =>
                        setCart(
                          cart.filter(
                            (candidate) => candidate.line_id !== line.line_id,
                          ),
                        )
                      }
                    >
                      Remove
                    </button>
                  </div>
                </div>
              );
            })}
            <div className="flex justify-between text-lg font-black">
              <span>Subtotal</span>
              <span>{formatCents(subtotal)}</span>
            </div>
            <p className="text-xs text-wayne-muted">
              Delivery fee, discounts, tax, and optional tip are finalized
              securely at checkout.
            </p>
            {cartHasUnavailableItems ? (
              <p className="site-notice">Remove unavailable items or switch the order type to continue.</p>
            ) : canCheckout && detailsSet ? (
              <Link
                className="order-button cart-checkout"
                href={`/checkout?fulfillment=${fulfillment}`}
              >
                Continue to checkout <SiteIcon name="arrow" size={18} />
              </Link>
            ) : canCheckout ? (
              <button
                className="order-button cart-checkout"
                onClick={() => setOrderPrompt(true)}
                type="button"
              >
                {fulfillment === "delivery" ? "Add your address" : "Add your name"}{" "}
                <SiteIcon name="arrow" size={18} />
              </button>
            ) : (
              <p className="site-notice">Checkout is currently closed.</p>
            )}
          </div>
        ) : (
          <div className="cart-empty">
            <div>
              <SiteIcon name="pizza" size={48} />
            </div>
            <h3>Good things go in here.</h3>
            <p>
              Your next favorite is on the menu.
              <br />
              Add something delicious to get started.
            </p>
            <span>Made fresh. Made for you.</span>
          </div>
        )}
        <p className="cart-note">
          <SiteIcon name="check" size={14} /> Customize every bite before
          checkout.
        </p>
        {brand.services.includes("sms") ? <RewardsButton className="cart-rewards-link">Pizza person? Join {brand.rewardsName} →</RewardsButton> : null}
      </aside>

      <div role="status" className={announcement ? "cart-toast" : "sr-only"}>
        {announcement && (
          <>
            <SiteIcon name="check" size={17} />
            <span>{announcement}</span>
            <a href="#cart">View order</a>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => setAnnouncement("")}
            >
              <SiteIcon name="close" size={15} />
            </button>
          </>
        )}
      </div>
      {(
        <a className="mobile-cart-bar" href="#cart">
          <span>
            <SiteIcon name="bag" size={20} />
            View order · {itemCount}
          </span>
          <strong>
            {formatCents(subtotal)} <SiteIcon name="arrow" size={18} />
          </strong>
        </a>
      )}
      {detailsReady ? (
        <OrderStartGate
          key={fulfillment}
          deliveryMinutes={deliveryMinutes}
          fulfillment={fulfillment}
          initial={details}
          onDismiss={() => setOrderPrompt(false)}
          onSave={saveDetails}
          onSwitchToPickup={fulfillment === "delivery" && pickupEnabled ? () => changeFulfillment("pickup") : undefined}
          open={gateOpen}
          pickupMinutes={pickupMinutes}
        />
      ) : null}
      {selected && isAvailableForOnlineFulfillment(selected, fulfillment) && detailsReady && !gateOpen ? (
        <ItemDialog
          item={selected}
          orderingOpen={
            canCheckout &&
            !selected.sold_out &&
            isAvailableForOnlineFulfillment(selected, fulfillment) &&
            isMenuItemAvailableNow(selected, timezone)
          }
          category={
            menu.find((category) =>
              category.items.some((item) => item.id === selected.id),
            )?.name || ""
          }
          initialLine={editingLine}
          initialChoiceId={selected.id === initialItemId ? prefilledChoice : undefined}
          onAdd={(line) => {
            setCart(
              editingLine
                ? cart.map((candidate) =>
                    candidate.line_id === editingLine.line_id
                      ? line
                      : candidate,
                  )
                : [...cart, line],
            );
            setAnnouncement(
              `${selected.name} ${editingLine ? "updated" : "added to your order"}`,
            );
            setEditingLine(null);
            setPrefilledChoice(undefined);
            setSelected(null);
          }}
          onClose={() => {
            setEditingLine(null);
            setPrefilledChoice(undefined);
            setSelected(null);
          }}
        />
      ) : null}
    </div>
  );
}

function ItemDialog({
  item,
  category,
  orderingOpen,
  initialLine,
  initialChoiceId,
  onAdd,
  onClose,
}: {
  item: MenuItem;
  category: string;
  orderingOpen: boolean;
  initialLine: CartLine | null;
  initialChoiceId?: string;
  onAdd: (line: CartLine) => void;
  onClose: () => void;
}) {
  const brand = useStorefrontBrand();
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
      dialog?.close();
      previousFocus?.focus();
    };
  }, []);
  const [variantId, setVariantId] = useState<string | null>(
    initialLine?.variant_id ?? item.variants[0]?.id ?? null,
  );
  const [selectedChoices, setSelectedChoices] = useState<
    Record<string, number>
  >(() => {
    if (initialLine) return Object.fromEntries(
      initialLine.modifiers.map((modifier) => [modifier.choice_id, modifier.quantity]),
    );
    const defaults = includedSelection(item, variantId);
    if (!initialChoiceId) return defaults;
    const group = getLimitedTimeFlavorGroup(item);
    return {
      ...defaults,
      ...Object.fromEntries((group?.choices ?? []).map((choice) => [choice.id, Number(choice.id === initialChoiceId)])),
    };
  });
  const [quantity, setQuantity] = useState(initialLine?.quantity ?? 1);
  const [instructions, setInstructions] = useState(initialLine?.special_instructions ?? "");
  const [error, setError] = useState("");
  const draftLine = useMemo<CartLine>(
    () => ({
      line_id: "draft",
      menu_item_id: item.id,
      variant_id: variantId,
      quantity,
      special_instructions: instructions,
      modifiers: Object.entries(selectedChoices)
        .filter(([, count]) => count > 0)
        .map(([choice_id, count]) => ({ choice_id, quantity: count })),
    }),
    [item.id, quantity, selectedChoices, variantId, instructions],
  );
  const draftMenu = [
    {
      id: "00000000-0000-4000-8000-000000000000",
      name: "",
      description: "",
      image_path: null,
      image_alt: "",
      items: [item],
    },
  ] as PublicMenu;
  // What the item comes with, once each, for the summary at the top.
  const comesWith = item.modifier_groups
    .flatMap((group) =>
      group.choices.filter(isIncludedChoice).map((choice) => ({ group, choice })),
    )
    .filter(
      (entry, index, all) =>
        all.findIndex((other) => other.choice.id === entry.choice.id) === index,
    );

  const sizeName = item.variants.find((variant) => variant.id === variantId)?.name ?? null;
  const flavorGroup = getLimitedTimeFlavorGroup(item);

  function chooseSize(nextVariantId: string) {
    if (!initialLine) setSelectedChoices((current) => resizeIncludedSelection(item, current, variantId, nextVariantId));
    setVariantId(nextVariantId);
  }

  function setChoice(
    group: MenuItem["modifier_groups"][number],
    choiceId: string,
    count: number,
  ) {
    setSelectedChoices({
      ...selectedChoices,
      ...(group.max_select === 1 && count > 0
        ? Object.fromEntries(group.choices.map((option) => [option.id, 0]))
        : {}),
      [choiceId]: count,
    });
  }

  function add() {
    for (const group of item.modifier_groups) {
      const count = group.choices.reduce(
        (sum, choice) => sum + (selectedChoices[choice.id] ?? 0),
        0,
      );
      if (
        count < group.min_select ||
        count > group.max_select ||
        (group.required && count === 0)
      ) {
        setError(
          `${group.customer_label}: choose ${group.min_select === group.max_select ? group.min_select : `${group.min_select}–${group.max_select}`}.`,
        );
        return;
      }
      // Included portions per size: "a Large comes with 3, up to 5".
      const rule = groupSizeRule(group, sizeName);
      if (rule?.max_portions && countedPortions(group, selectedChoices) > rule.max_portions) {
        setError(`${group.customer_label}: up to ${rule.max_portions}${sizeName ? ` on a ${sizeName}` : ""}.`);
        return;
      }
    }
    onAdd({
      ...draftLine,
      line_id: initialLine?.line_id ?? uuid(),
    });
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="item-dialog-title"
      className="item-dialog"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="item-dialog-card">
        <div className="item-dialog-photo">
          <MenuImage
            alt={item.image_alt || item.name}
            name={item.name}
            category={category}
            path={item.image_path}
            sizes="(max-width: 640px) 100vw, 640px"
          />
          <button
            aria-label="Close item"
            className="item-dialog-close"
            onClick={onClose}
          >
            <SiteIcon name="close" />
          </button>
        </div>
        <div className="item-dialog-body">
          <p className="eyebrow">LET’S MAKE IT YOURS</p>
          <h2 id="item-dialog-title">{item.name}</h2>
          {comesWith.length ? (
            <div className="item-comes-with" aria-label="Comes with">
              <p className="item-comes-with-title">Comes with</p>
              <div className="item-comes-with-list">
                {comesWith.map(({ group, choice }) => {
                  const count = selectedChoices[choice.id] ?? 0;
                  const on = count > 0;
                  return (
                    <button
                      aria-pressed={on}
                      className="item-comes-with-chip"
                      data-on={on}
                      key={choice.id}
                      onClick={() => setChoice(group, choice.id, on ? 0 : 1)}
                      type="button"
                    >
                      {on ? "✓ " : "No "}
                      {choice.name}{count > 1 ? ` ×${count}` : ""}
                    </button>
                  );
                })}
              </div>
              <p className="item-comes-with-hint">
                Tap to take something off — it stays the same price.
              </p>
            </div>
          ) : (
            <p className="item-dialog-description">
              {item.description ||
                `Your ${brand.shortName} favorite. Choose your size and make it just right.`}
            </p>
          )}
          {item.variants.length ? (
            <fieldset className="mt-6">
              <legend className="font-black">Choose a size</legend>
              <div className="mt-3 grid gap-2">
                {item.variants.map((variant) => (
                  <label
                    className="item-choice"
                    data-selected={variantId === variant.id}
                    key={variant.id}
                  >
                    <span>
                      <input
                        checked={variantId === variant.id}
                        className="mr-3"
                        name="variant"
                        onChange={() => chooseSize(variant.id)}
                        type="radio"
                      />
                      {variant.name}
                    </span>
                    <strong>{formatCents(variant.price_cents)}</strong>
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
          {item.modifier_groups.map((group) => (
            <fieldset className="mt-6" key={group.id}>
              <legend className="font-black">
                {group.customer_label}{" "}
                <span className="text-sm font-normal text-wayne-muted">
                  ({group.min_select}–{groupSizeRule(group, sizeName)?.max_portions ?? group.max_select})
                </span>
              </legend>
              {(() => {
                const rule = groupSizeRule(group, sizeName);
                if (!rule) return null;
                const used = countedPortions(group, selectedChoices);
                return (
                  <p className="mt-1 text-sm font-bold text-wayne-ok">
                    {rule.included_count} included{sizeName ? ` with a ${sizeName}` : ""} — mix and match
                    {used > rule.included_count
                      ? ` · ${used - rule.included_count} extra${rule.extra_each_cents !== null && group.choices.every(choiceUsesGroupPortionPrice) ? ` at ${formatCents(rule.extra_each_cents)} each` : ""}`
                      : rule.extra_each_cents !== null && group.choices.every(choiceUsesGroupPortionPrice)
                        ? ` · extras ${formatCents(rule.extra_each_cents)} each`
                        : ""}
                  </p>
                );
              })()}
              <div className="mt-3 grid gap-2">
                {[...group.choices]
                  .sort(
                    (a, b) =>
                      Number(isIncludedChoice(b)) - Number(isIncludedChoice(a)),
                  )
                  .map((choice) => {
                  const count = selectedChoices[choice.id] ?? 0;
                  const rule = groupSizeRule(group, sizeName);
                  const usesGroupPrice = !isInstructionChoice(choice) && !isExtraChoice(choice) && choiceUsesGroupPortionPrice(choice);
                  const showGroupPrice = usesGroupPrice && rule?.extra_each_cents != null && group.choices.every(choiceUsesGroupPortionPrice);
                  const optionPrice = choicePriceDeltaCents(choice, variantId);
                  const delta = usesGroupPrice ? rule?.extra_each_cents ?? optionPrice : optionPrice;
                  const included = isIncludedChoice(choice);
                  return (
                    <div
                      className="item-choice"
                      data-included={included}
                      data-removed={included && count === 0}
                      data-selected={count > 0}
                      key={choice.id}
                    >
                      <label className="flex flex-1 items-center">
                        <input
                          checked={count > 0}
                          disabled={group.id === flavorGroup?.id && count === 0 && group.choices.filter((option) => (selectedChoices[option.id] ?? 0) > 0).length >= group.max_select}
                          className="mr-3"
                          onChange={(event) =>
                            setSelectedChoices({
                              ...selectedChoices,
                              ...(group.max_select === 1
                                ? Object.fromEntries(
                                    group.choices.map((option) => [
                                      option.id,
                                      0,
                                    ]),
                                  )
                                : {}),
                              [choice.id]: event.target.checked ? 1 : 0,
                            })
                          }
                          name={`modifier-${group.id}`}
                          type={
                            group.max_select === 1 && group.required
                              ? "radio"
                              : "checkbox"
                          }
                        />
                        <span className="item-choice-name">
                          {choice.name}
                          {included ? (
                            <small className="item-choice-tag">
                              {count ? "Included" : "Removed"}
                            </small>
                          ) : null}
                          {delta && (!included || count > 0) && !showGroupPrice ? (
                            <small className="ml-2 text-wayne-muted">
                              {delta > 0 ? "+" : ""}
                              {formatCents(delta)}
                              {included || rule ? " per extra portion" : ""}
                            </small>
                          ) : null}
                        </span>
                      </label>
                      {choiceAllowsExtra(group, choice) && count > 0 ? (
                        <div className="flex items-center gap-2">
                          <button
                            aria-label={`Less ${choice.name}`}
                            className="cart-quantity-button"
                            onClick={() =>
                              setSelectedChoices({
                                ...selectedChoices,
                                [choice.id]: Math.max(0, count - 1),
                              })
                            }
                          >
                            −
                          </button>
                          <strong>{count}</strong>
                          <button
                            aria-label={`More ${choice.name}`}
                            className="cart-quantity-button"
                            onClick={() =>
                              setSelectedChoices({
                                ...selectedChoices,
                                [choice.id]: Math.min(20, count + 1),
                              })
                            }
                          >
                            +
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </fieldset>
          ))}
          <label className="mt-6 grid gap-2 text-sm font-bold">Item notes (optional)
            <textarea className="rounded-xl border border-wayne-border p-3 font-normal" maxLength={500} rows={2} value={instructions} onChange={(event) => setInstructions(event.target.value)} placeholder="Special requests for this item" />
          </label>
          <p className="mt-2 text-sm text-wayne-muted">Choose priced extras above when available. Requests in notes may cost extra; we will confirm the added charge with you.</p>
          <div className="item-dialog-actions">
            <div className="flex items-center gap-2">
              <button
                aria-label="Decrease quantity"
                className="h-11 w-11 rounded-full border"
                onClick={() => setQuantity(Math.max(1, quantity - 1))}
              >
                −
              </button>
              <strong>{quantity}</strong>
              <button
                aria-label="Increase quantity"
                className="h-11 w-11 rounded-full border"
                onClick={() => setQuantity(Math.min(20, quantity + 1))}
              >
                +
              </button>
            </div>
            <Button
              className="dialog-add-button"
              disabled={!orderingOpen}
              onClick={add}
              type="button"
            >
              {initialLine ? "Save changes" : "Add"} ·{" "}
              {formatCents(cartLineUnitCents(draftMenu, draftLine) * quantity)}
            </Button>
          </div>
          {error ? (
            <p
              aria-live="polite"
              className="mt-4 rounded-lg bg-wayne-alert-soft p-3 text-sm font-bold text-wayne-alert"
            >
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}

function CartLineOptions({
  item,
  line,
}: {
  item: MenuItem | undefined;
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

function updateQuantity(cart: CartLine[], lineId: string, quantity: number) {
  return quantity < 1
    ? cart.filter((line) => line.line_id !== lineId)
    : cart.map((line) =>
        line.line_id === lineId
          ? { ...line, quantity: Math.min(20, quantity) }
          : line,
      );
}
