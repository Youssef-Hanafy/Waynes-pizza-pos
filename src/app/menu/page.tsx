import type { Metadata } from "next";
import { SiteFooter } from "@/components/site/site-footer";
import { SiteHeader } from "@/components/site/site-header";
import { getStoreSettings, storefrontSettings } from "@/lib/content/queries";
import { brandNames } from "@/lib/content/schemas";
import { isOnlineOrderingAvailable } from "@/lib/payments/queries";
import { getPublicMenuResult } from "@/lib/menu/queries";
import { isAvailableForOnlineFulfillment } from "@/lib/menu/availability";
import { findMenuItem } from "@/lib/orders/cart";
import { getLimitedTimeFlavorGroup } from "@/lib/menu/limited-time";
import { OrderMenuClient } from "./order-menu-client";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const settings = await getStoreSettings();
  return {
    title: settings.seo_menu_title,
    description: settings.seo_menu_description,
    alternates: {
      canonical: settings.canonical_url
        ? `${settings.canonical_url}/menu`
        : "/menu",
    },
  };
}

export default async function MenuPage({
  searchParams,
}: {
  searchParams: Promise<{ fulfillment?: string; item?: string; flavor?: string }>;
}) {
  const [settings, menu, params] = await Promise.all([
    storefrontSettings("online_ordering"),
    getPublicMenuResult(),
    searchParams,
  ]);
  const item = params.item && menu ? findMenuItem(menu, params.item) : undefined;
  const requested = params.fulfillment === "delivery" ? "delivery" : "pickup";
  const alternate = requested === "pickup" ? "delivery" : "pickup";
  const supports = (mode: "pickup" | "delivery") =>
    (mode === "pickup" ? settings.pickup_enabled : settings.delivery_enabled)
      && (!item || isAvailableForOnlineFulfillment(item, mode));
  const fulfillment = supports(requested) ? requested : supports(alternate) ? alternate : requested;
  const initialItemId = item && supports(fulfillment) ? item.id : undefined;
  const initialChoiceId = item && initialItemId
    ? getLimitedTimeFlavorGroup(item)?.choices.find((choice) => choice.id === params.flavor)?.id
    : undefined;
  const orderingOpen = await isOnlineOrderingAvailable(settings);
  return (
    <div className="storefront flex min-h-screen flex-col">
      <SiteHeader settings={settings} />
      <main id="main-content">
        <section className="menu-intro">
          <div className="site-container">
            <div>
              <p className="eyebrow">FRESH FROM {brandNames(settings).shortName.toUpperCase()}</p>
              <h1>Good food. Great choices.</h1>
              <p>
                Pick your favorites. Make them yours. We’ll take it from here.
              </p>
            </div>
            <div className="menu-intro-note">
              <span>YOUR NEXT GREAT MEAL</span>
              <strong>starts right here.</strong>
            </div>
          </div>
        </section>
        {menu?.length ? (
          <OrderMenuClient
            initialFulfillment={fulfillment}
            initialItemId={initialItemId}
            initialChoiceId={initialChoiceId}
            pickupMinutes={settings.pickup_prep_minutes}
            deliveryMinutes={settings.delivery_estimate_minutes}
            menu={menu}
            orderingOpen={orderingOpen}
            pickupEnabled={settings.pickup_enabled}
            deliveryEnabled={settings.delivery_enabled}
            timezone={settings.timezone}
          />
        ) : (
          <div className="mx-auto max-w-2xl px-5 py-24 text-center">
            <h2 className="font-display text-3xl font-black">
              {menu === null ? "The online menu couldn't load." : "The online menu is being prepared."}
            </h2>
            <p className="mt-3 text-wayne-muted">
              Please call {settings.public_phone || settings.store_name} for current
              selections.
            </p>
            {menu === null ? <a className="mt-4 inline-block font-bold underline" href={`/menu?fulfillment=${fulfillment}`}>Try again</a> : null}
          </div>
        )}
      </main>
      <SiteFooter settings={settings} />
    </div>
  );
}
