import Image from "next/image";
import type { CSSProperties } from "react";
import Link from "next/link";
import { MenuImage } from "./menu-image";
import { SiteIcon } from "./site-icon";
import { getLimitedTimeFlavorGroup, isComingSoonItem } from "@/lib/menu/limited-time";
import { isMenuItemAvailableNow } from "@/lib/menu/availability";
import { formatCents, type PublicMenu } from "@/lib/menu/schemas";
import { choicePriceDeltaCents } from "@/lib/orders/cart";

const flavorArtwork = new Map([
  ["sweet asian chilli", { path: "/limited-time/sweet-asian-chilli.webp", description: "Non-breaded. Sweet, tangy and sticky.", tone: "#b42423", glow: "#ed382e" }],
  ["mango habanero", { path: "/limited-time/mango-habanero.webp", description: "Non-breaded. Sweet mango with a fiery kick.", tone: "#e86816", glow: "#ff9519" }],
  ["garlic parm", { path: "/limited-time/garlic-parm.webp", description: "Non-breaded. Rich, savory and garlicky.", tone: "#14583b", glow: "#21a661" }],
]);

export function LimitedTimeBanner({ orderable }: { orderable: boolean }) {
  return (
    <a className="limited-time-banner" href="#limited-time-items">
      <span className="limited-time-banner-burst" aria-hidden="true">✷</span>
      <span className="limited-time-banner-callout">FLAVOR DROP!</span>
      <strong>{orderable ? "Order our limited-time items" : "Explore our limited-time menu"}</strong>
      <span className="limited-time-banner-action">Grab ’em <SiteIcon name="arrow" size={19} /></span>
      <span className="limited-time-banner-burst" aria-hidden="true">✷</span>
    </a>
  );
}

export function LimitedTimeMenu({ category, orderingAvailable, timezone }: {
  category: PublicMenu[number];
  orderingAvailable: boolean;
  timezone: string;
}) {
  return (
    <section aria-labelledby="limited-time-items-title" className="site-container limited-time-section" id="limited-time-items">
      <div className="section-heading">
        <div>
          <p className="eyebrow">LIMITED TIME ONLY</p>
          <h2 id="limited-time-items-title">The limited-time menu.</h2>
          <p className="limited-time-subtitle">Grab your favorites while they’re here!</p>
        </div>
        <Link className="text-link" href={`/menu#category-${category.id}`}>
          View on our menu <SiteIcon name="arrow" size={18} />
        </Link>
      </div>
      <div className="limited-time-grid">
        {category.items.flatMap((item) => {
          const flavors = getLimitedTimeFlavorGroup(item)?.choices;
          return flavors?.length
            ? flavors.map((flavor) => (
              <LimitedTimeCard key={flavor.id} item={item} flavor={flavor} orderingAvailable={orderingAvailable} timezone={timezone} />
            ))
            : <LimitedTimeCard key={item.id} item={item} orderingAvailable={orderingAvailable} timezone={timezone} />;
        })}
      </div>
    </section>
  );
}

type MenuItem = PublicMenu[number]["items"][number];

function LimitedTimeCard({ item, flavor, orderingAvailable, timezone }: {
  item: MenuItem;
  flavor?: MenuItem["modifier_groups"][number]["choices"][number];
  orderingAvailable: boolean;
  timezone: string;
}) {
  const comingSoon = isComingSoonItem(item);
  const unavailable = item.sold_out || !isMenuItemAvailableNow(item, timezone);
  const flavorPrice = (variantId: string | null) => flavor ? choicePriceDeltaCents(flavor, variantId) : 0;
  const price = item.variants.length
    ? Math.min(...item.variants.map((variant) => variant.price_cents + flavorPrice(variant.id)))
    : item.base_price_cents + flavorPrice(null);
  const name = flavor ? `${flavor.name} Wings` : item.name;
  const artwork = flavor ? flavorArtwork.get(flavor.name.toLowerCase()) : undefined;
  const href = `/menu?item=${item.id}${flavor ? `&flavor=${flavor.id}` : ""}`;
  return (
    <article className="limited-time-card group" style={artwork ? { "--limited-photo-tone": artwork.tone, "--limited-glow-tone": artwork.glow } as CSSProperties : undefined}>
      <div className="limited-time-photo">
        {artwork ? (
          <div className="menu-photo">
            <Image alt={name} className="menu-photo-img" fill unoptimized sizes="(max-width: 600px) 44vw, (max-width: 900px) 44vw, 300px" src={artwork.path} />
          </div>
        ) : (
          <MenuImage alt={item.image_alt || name} name={name} category="Limited Time" path={item.image_path} sizes="(max-width: 600px) 44vw, (max-width: 900px) 44vw, 300px" />
        )}
        <span className="limited-time-tag">{comingSoon ? "Coming soon" : item.sold_out ? "Sold out" : "Limited time"}</span>
        {flavor && <span className="limited-time-fresh-wings">Fresh Wings</span>}
      </div>
      <div className="limited-time-copy">
        <h3>{name}</h3>
        <p>{artwork?.description ?? item.description}</p>
        {flavor && <p className="limited-time-portions">10 wings · one flavor or two (5 each)</p>}
        <div className="limited-time-bottom">
          {comingSoon ? <strong className="limited-time-coming">Coming soon</strong> : (
            <>
              <strong>{item.variants.length > 1 ? "From " : ""}{formatCents(price)}</strong>
              {unavailable ? <span>{item.sold_out ? "Sold out" : "Unavailable now"}</span> : (
                <Link aria-label={`${orderingAvailable ? "Order" : "View"} ${name}`} className="order-button" href={href}>
                  {orderingAvailable ? "Order now" : "View item"} <SiteIcon name="arrow" size={17} />
                </Link>
              )}
            </>
          )}
        </div>
      </div>
    </article>
  );
}
