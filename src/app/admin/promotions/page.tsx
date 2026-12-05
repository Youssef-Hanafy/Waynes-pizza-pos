import type { Metadata } from "next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { requirePermission } from "@/lib/auth/access";
import { getWorkspaceStoreSettings } from "@/lib/content/queries";
import { formatAdminDateTime } from "@/lib/orders/admin-format";
import { getPromotionAudiences, getPromotionBundleChoices, getPromotionDeliveryStatuses, getPromotionStats, getPromotions, type PromotionDeliveryStatus, type PromotionStats } from "@/lib/promotions/queries";
import { describeDiscount, promotionState, type BundleChoice, type Promotion } from "@/lib/promotions/schemas";
import { utcToZonedLocal } from "@/lib/time/zoned";
import { archivePromotion, publishOffer, savePromotion } from "./actions";
import { CopyPromotionCode, PromotionDeliveryFields, PromotionPriceFields } from "./delivery-fields";

type Segment = { id: string; name: string };
const crmUrl = "https://hanafymedia.com/admin/crm";
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export const metadata: Metadata = { title: "Promotions" };
export const dynamic = "force-dynamic";

export default async function PromotionsPage({ searchParams }: { searchParams: Promise<{ error?: string; saved?: string; view?: string }> }) {
  const access = await requirePermission("promotions.manage", "/admin/promotions");
  const [params, settings] = await Promise.all([searchParams, getWorkspaceStoreSettings()]);
  const showArchived = params.view === "archived";
  const liveOnly = params.view === "live";
  const [{ promotions, readAt }, stats, audiences, deliveries, bundleChoices] = await Promise.all([
    getPromotions(showArchived),
    getPromotionStats().catch(() => new Map<string, PromotionStats>()),
    getPromotionAudiences().catch(() => null),
    getPromotionDeliveryStatuses().catch(() => null),
    getPromotionBundleChoices(access.workspace_id).catch(() => []),
  ]);
  const segments: Segment[] = audiences ?? [];
  const state = (promotion: Promotion) => promotionState(promotion, readAt);
  const livePromotions = promotions.filter((promotion) => state(promotion) === "Live" &&
    (!audiences || !promotion.audience_segment_id || segments.some((group) => group.id === promotion.audience_segment_id)));
  const shownPromotions = liveOnly ? livePromotions : promotions;
  const segmentName = (id: string | null) => segments.find((segment) => segment.id === id)?.name ?? "Unavailable customer group";

  return <main className="mx-auto max-w-6xl px-5 py-10">
    <p className="text-sm font-black uppercase tracking-[0.2em] text-wayne-red">Marketing</p>
    <h1 className="mt-3 text-4xl font-black">Promotion codes</h1>
    <p className="mt-3 max-w-3xl text-wayne-muted">Codes work online and at the POS. Times use the store&apos;s {settings.timezone} clock. Per-customer limits are tracked by phone number, so a limited code needs a customer on POS tickets. Cancelling an order gives its use back.</p>
    <p className="mt-3 max-w-3xl text-wayne-muted">Create one code for a percentage discount, dollar discount, or bundle. Use that same code in your CRM text.</p>
    {params.saved ? <p role="status" className="mt-5 rounded-xl bg-wayne-ok-soft p-4 font-bold text-wayne-ok">{params.saved}</p> : null}
    {params.error ? <p role="alert" className="mt-5 rounded-xl bg-wayne-alert-soft p-4 font-bold text-wayne-alert">{params.error}</p> : null}
    {!audiences && <p role="status" className="mt-4 text-wayne-muted">Customer groups couldn’t be loaded. Refresh before editing a targeted offer.</p>}
    {!showArchived && !liveOnly && <Card className="mt-7 p-5"><h2 className="text-xl font-black">New promotion</h2><PromotionForm segments={segments} bundleChoices={bundleChoices} timeZone={settings.timezone} /></Card>}
    <div className="mt-9 flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-2xl font-black">{showArchived ? "Archived promotions" : liveOnly ? "Live promotions" : "Current promotions"}</h2>
      <nav aria-label="Promotion views" className="flex flex-wrap gap-2">
        <Button asChild variant={!showArchived && !liveOnly ? "primary" : "secondary"}><a href="/admin/promotions">Current</a></Button>
        <Button asChild variant={liveOnly ? "primary" : "secondary"}><a href="/admin/promotions?view=live">Live promotions</a></Button>
        <Button asChild variant={showArchived ? "primary" : "secondary"}><a href="/admin/promotions?view=archived">Archived</a></Button>
        <Button asChild variant="secondary"><a href={`${crmUrl}?view=live&workspace=waynes-pizza`}>CRM live activity</a></Button>
      </nav>
    </div>
    <div className="mt-4 grid gap-4">{shownPromotions.map((promotion) => <Card className="p-5" key={promotion.id}>
      <div className="flex flex-wrap items-start justify-between gap-3"><div><strong className="font-mono text-2xl">{promotion.code}</strong><p className="font-bold">{describeDiscount(promotion)}{promotion.minimum_order_cents ? ` on orders over $${(promotion.minimum_order_cents / 100).toFixed(2)}` : ""}{promotion.fulfillment_type ? ` · ${promotion.fulfillment_type} only` : ""}{promotion.members_only ? " · Rewards members only" : ""}</p><p className="text-sm font-semibold text-wayne-ink">{promotion.audience_segment_id ? `Text audience: ${segmentName(promotion.audience_segment_id)}` : "Shared code"}</p>{promotion.description ? <p className="text-sm text-wayne-muted">{promotion.description}</p> : null}<p className="mt-1 text-sm text-wayne-muted">Used {promotion.uses_count}{promotion.total_usage_limit ? ` of ${promotion.total_usage_limit}` : ""} times{promotion.per_customer_limit ? ` · max ${promotion.per_customer_limit} per customer` : ""}{promotion.starts_at ? ` · starts ${formatAdminDateTime(promotion.starts_at, settings.timezone)}` : ""}{promotion.ends_at ? ` · ends ${formatAdminDateTime(promotion.ends_at, settings.timezone)}` : ""}</p></div><Badge className={state(promotion) === "Live" ? "bg-wayne-ok-soft text-wayne-ok" : "bg-wayne-cream-deep text-wayne-muted"}>{state(promotion)}</Badge></div>
      <OfferNumbers stats={stats.get(promotion.id)} delivery={deliveries?.get(promotion.id)} />
      {!promotion.archived_at && (
        <div className="mt-4 flex flex-wrap gap-2">
          <CopyPromotionCode code={promotion.code} />
          {promotion.code !== "WELCOME450" && (
            <Button asChild variant="secondary"><a href={`${crmUrl}?${new URLSearchParams({ wayne_offer: promotion.id, offer_name: promotion.code })}`}>Use code in CRM text</a></Button>
          )}
        </div>
      )}
      {!promotion.archived_at ? <PublishForm promotion={promotion} segmentName={segmentName(promotion.audience_segment_id)} /> : null}
      {!promotion.archived_at ? <details className="mt-4"><summary className="cursor-pointer font-bold">Edit</summary><PromotionForm promotion={promotion} segments={segments} bundleChoices={bundleChoices} timeZone={settings.timezone} /><form action={archivePromotion} className="mt-3"><input name="id" type="hidden" value={promotion.id} /><Button variant="danger">Archive code</Button></form></details> : null}
    </Card>)}{!shownPromotions.length ? <Card className="p-8 text-center text-wayne-muted">{showArchived ? "No archived promotions." : liveOnly ? "No promotions are live." : "No promotions yet. Create one above."}</Card> : null}</div>
  </main>;
}

function OfferNumbers({ stats, delivery }: { stats?: PromotionStats; delivery?: PromotionDeliveryStatus }) {
  const items = [
    ...(delivery ? [
      ["Queued for CRM", String(delivery.queued)],
      ["Accepted by CRM", String(delivery.accepted)],
      ["Need attention", String(delivery.needs_attention)]
    ] : []),
    ["Orders", String(stats?.orders_count ?? 0)],
    ["Sales from those orders", money(stats?.revenue_cents ?? 0)],
    ["Discount given", money(stats?.discount_cents ?? 0)],
  ];
  return <dl className="mt-4 grid grid-cols-2 gap-3 rounded-xl bg-wayne-cream p-3 text-sm sm:grid-cols-3 lg:grid-cols-6">{items.map(([label, value]) => <div key={label}><dt className="text-wayne-muted">{label}</dt><dd className="text-lg font-black">{value}</dd></div>)}</dl>;
}

function PublishForm({ promotion, segmentName }: { promotion: Promotion; segmentName: string }) {
  if (promotion.code === "WELCOME450") {
    return <p className="mt-4 text-sm text-wayne-muted">The text club welcome workflow uses this code.</p>;
  }
  const audience = promotion.audience_segment_id ? segmentName : "all Rewards members";
  return <form action={publishOffer} className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-wayne-border p-3">
    <input name="id" type="hidden" value={promotion.id} />
    <input name="send_text" type="hidden" value="on" />
    <p className="flex-1 text-sm">Queue the linked CRM text with <strong>{promotion.code}</strong> for {audience}.</p>
    <Button variant="secondary" disabled={!promotion.active}>Queue text for current members</Button>
  </form>;
}

function PromotionForm({ promotion, segments, bundleChoices, timeZone }: { promotion?: Promotion; segments: Segment[]; bundleChoices: BundleChoice[]; timeZone: string }) {
  const key = promotion?.id ?? "new";
  return <form action={savePromotion} className="mt-4 grid gap-4 md:grid-cols-3">
    {promotion ? <input name="id" type="hidden" value={promotion.id} /> : null}
    {promotion ? <input name="code" type="hidden" value={promotion.code} /> : <Input className="uppercase" id={`code-${key}`} label="Code" maxLength={40} name="code" pattern="[A-Za-z0-9_\-]{2,40}" required />}
    <PromotionPriceFields promotion={promotion} choices={bundleChoices} />
    <div className="md:col-span-3"><Input defaultValue={promotion?.description ?? ""} id={`description-${key}`} label="Description (staff-facing)" maxLength={500} name="description" /></div>
    <Input defaultValue={promotion ? promotion.minimum_order_cents / 100 : 0} id={`minimum-${key}`} label="Minimum order ($)" min="0" name="minimum_order" step="0.01" type="number" />
    <label className="grid gap-2 text-sm font-semibold" htmlFor={`fulfillment-${key}`}>Applies to<select className="min-h-11 rounded-lg border border-wayne-border bg-white px-3 font-normal" defaultValue={promotion?.fulfillment_type ?? ""} id={`fulfillment-${key}`} name="fulfillment_type"><option value="">Pickup and delivery</option><option value="pickup">Pickup only</option><option value="delivery">Delivery only</option></select></label>
    <Input defaultValue={utcToZonedLocal(promotion?.starts_at ?? null, timeZone)} id={`starts-${key}`} label="Starts (optional)" name="starts_at" type="datetime-local" />
    <Input defaultValue={utcToZonedLocal(promotion?.ends_at ?? null, timeZone)} id={`ends-${key}`} label="Ends (optional)" name="ends_at" type="datetime-local" />
    <div />
    <PromotionDeliveryFields promotion={promotion} groups={segments} />
    <Input defaultValue={promotion?.total_usage_limit ?? ""} id={`total-${key}`} label="Total uses allowed (blank = unlimited)" min="1" name="total_usage_limit" step="1" type="number" />
    <Input defaultValue={promotion?.per_customer_limit ?? ""} id={`per-${key}`} label="Uses per customer (blank = unlimited)" min="1" name="per_customer_limit" step="1" type="number" />
    <Button className="self-end">{promotion ? "Save changes" : "Create promotion"}</Button>
  </form>;
}
