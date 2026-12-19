"use client";

import { logDevice } from "@/lib/pos/device-log";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ticketNumber } from "@/lib/orders/ticket-number";
import { useVisiblePolling } from "@/components/ops/use-visible-polling";
import { Button } from "@/components/ui/button";
import { formatCents } from "@/lib/menu/schemas";
import { heldCardSchema, parseTipInput, tipRetrySchema, tipRoom, type HeldCard, type TipRetry } from "@/lib/tips/schemas";
import { tipSaveState } from "@/lib/tips/drafts";
import { workspaceStorageKey } from "@/lib/tenancy/active-workspace";
import { getClientWorkspaceScope } from "@/lib/tenancy/client-scope";
import { clearTipDrafts, loadTipDrafts, refreshTipDrafts, setTipDraft, syncTipDrafts, useTipDrafts } from "@/stores/tip-drafts";
import { TipSavedNote, TipsSavedBanner } from "./tip-saved-note";

const brandNames: Record<string, string> = { visa: "Visa", mastercard: "Mastercard", amex: "Amex", american_express: "Amex", discover: "Discover", test: "Test card" };
const sourceNames: Record<string, string> = { pos: "Counter", phone: "Phone", online: "Online" };

/** The last list of cards, so a restart with no connection still shows them with the tips typed. */
function cardsCacheKey() {
  return workspaceStorageKey(getClientWorkspaceScope().workspaceId, "pos-tip-cards.v1");
}
function readCachedCards(): { at: string; cards: HeldCard[] } | null {
  try {
    const raw = JSON.parse(window.localStorage.getItem(cardsCacheKey()) ?? "null") as { at?: unknown; cards?: unknown } | null;
    const cards = heldCardSchema.array().safeParse(raw?.cards);
    return cards.success && typeof raw?.at === "string" ? { at: raw.at, cards: cards.data } : null;
  } catch {
    return null;
  }
}

function when(iso: string) {
  return new Date(iso).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" });
}

/** Pending pickup/counter cards, embedded below the driver runs in Deliveries.
 * Delivery cards always stay with dispatch and the driver's cash-out, even
 * before a driver has been assigned. Tip drafts keep their existing storage.
 */
export function TipsScreen({ embedded = false }: { embedded?: boolean }) {
  const [cards, setCards] = useState<HeldCard[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  // Every message shown here goes to the device log too, so a "couldn't" on the Elo can be read back (owner, 2026-10-28).
  useEffect(() => { if (error) logDevice("pos.error_shown", error, { screen: "tips" }); }, [error]);
  // The boxes live in the saved tip store, not in this screen (owner, 2026-10-28: tips went missing).
  const { drafts, lastError: saveError } = useTipDrafts();
  const tips = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [orderId, draft] of Object.entries(drafts)) out[orderId] = draft.raw;
    return out;
  }, [drafts]);
  const [cachedAt, setCachedAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [retryableTips, setRetryableTips] = useState<TipRetry[]>([]);
  useEffect(() => {
    loadTipDrafts();
    // Before the server answers (or with no connection), show the last list this register saw.
    const timer = window.setTimeout(() => {
      const cached = readCachedCards();
      if (!cached) return;
      setCards((current) => (current.length ? current : cached.cards));
      setCachedAt((current) => current || cached.at);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  const [notice, setNotice] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);
  useEffect(() => { if (notice?.tone === "warn") logDevice("pos.error_shown", notice.text, { screen: "tips" }); }, [notice]);

  const load = useCallback(async () => {
    void refreshTipDrafts();
    try {
      const response = await fetch("/api/pos/tips", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body && typeof body === "object" && "error" in body ? String(body.error) : "The cards could not be loaded.");
      const parsed = heldCardSchema.array().safeParse(body);
      if (!parsed.success) throw new Error("The cards could not be read.");
      setCards(parsed.data); setError(""); setLoaded(true); setCachedAt("");
      try { window.localStorage.setItem(cardsCacheKey(), JSON.stringify({ at: new Date().toISOString(), cards: parsed.data })); } catch { /* list shows again once online */ }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The cards could not be loaded.");
      setLoaded(true);
    }
  }, []);

  useVisiblePolling(load, 120_000);

  const here = useMemo(() => cards.filter((card) => !card.with_driver && card.fulfillment_type !== "delivery"), [cards]);
  const entered = here.filter((card) => !card.payarc_tip_recovery).map((card) => ({ card, cents: parseTipInput(tips[card.order_id] ?? "") }));
  const invalid = entered.filter((line) => line.cents === null);
  const tooBig = entered.filter((line) => line.cents !== null && line.cents > tipRoom(line.card));
  const tipTotal = entered.reduce((sum, line) => sum + (line.cents ?? 0), 0);

  async function payarcTipAction(card: HeldCard, action: "retry" | "skip") {
    const recovery = card.payarc_tip_recovery;
    if (!recovery || busy) return;
    if (action === "skip" && !window.confirm(`Skip the ${formatCents(recovery.amount_cents)} extra tip on #${ticketNumber(card)}? The request will remain in payment recovery.`)) return;
    setBusy(true); setNotice(null);
    try {
      const response = await fetch("/api/pos/delivery/payarc-tip", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation_id: recovery.id, action }), signal: AbortSignal.timeout(30_000),
      });
      const body = await response.json() as { state?: string; error?: string };
      if (!response.ok) throw new Error(body.error ?? "The tip could not be checked.");
      if (body.state === "skipped" || body.state === "succeeded") {
        clearTipDrafts([card.order_id]);
        setNotice({ tone: "ok", text: body.state === "skipped" ? "Tip skipped and saved for recovery." : "Tip confirmed." });
      } else setNotice({ tone: "warn", text: "Payarc has not confirmed the tip. Skip to continue processing other cards." });
    } catch (cause) { setNotice({ tone: "warn", text: cause instanceof Error ? cause.message : "The tip could not be checked." }); }
    finally { setBusy(false); void load(); }
  }

  async function charge(lines: { card: HeldCard; cents: number | null }[], retry?: TipRetry) {
    if (busy || !lines.length) return;
    if (lines.some((line) => line.cents === null)) { setNotice({ tone: "warn", text: "One of the tips isn't a number. Fix the boxes in red." }); return; }
    setBusy(true); setNotice(null);
    // Whatever was typed is saved first, so nothing is lost if the charge is interrupted.
    await syncTipDrafts();
    try {
      const response = await fetch("/api/pos/tips", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
        body: JSON.stringify({ tips: retry ? [retry] : lines.map((line) => ({ order_id: line.card.order_id, tip_cents: line.cents ?? 0 })) }),
        signal: AbortSignal.timeout(90_000),
      });
      const body = await response.json().catch(() => ({})) as { charged?: number; tips_cents?: number; problems?: string[]; error?: string; charged_order_ids?: string[]; retryable_tips?: unknown };
      const retryOptions = tipRetrySchema.array().safeParse(body.retryable_tips);
      if (retryOptions.success) {
        setRetryableTips((current) => [...current.filter((option) => !lines.some((line) => line.card.payment_id === option.payment_id)), ...retryOptions.data]);
      }
      if (!response.ok) throw new Error(body.error || "The cards could not be charged.");
      const problems = body.problems ?? [];
      setNotice({ tone: problems.length ? "warn" : "ok", text: `✓ Processed ${body.charged ?? lines.length} card${(body.charged ?? lines.length) === 1 ? "" : "s"} with ${formatCents(body.tips_cents ?? 0)} in tips.${problems.length ? ` ${problems.join(" ")}` : ""}` });
      // Only the cards actually charged are done; a card that couldn't be charged keeps its tip in the box.
      clearTipDrafts(body.charged_order_ids ?? []);
    } catch (cause) {
      setNotice({ tone: "warn", text: cause instanceof Error ? cause.message : "The cards could not be charged." });
    } finally {
      setBusy(false);
      void load();
    }
  }

  return <section className={embedded ? "rounded-3xl border border-wayne-border bg-white p-4 shadow-sm" : "min-h-0 flex-1 overflow-y-auto p-3 sm:p-4"}>
    <div className={embedded ? "grid gap-3" : "mx-auto grid max-w-5xl gap-3"}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-2xl font-black">Other cards · end-of-day processing</h2>
          <p className="text-sm font-bold text-wayne-muted">Pickup and counter orders: add the tip from each signed slip, then process the cards at the end of the day. Blank = no added tip. Delivery cards are processed with their driver’s cash-out above.</p>
        </div>
        <p className="text-sm text-wayne-muted">Payarc: add extra tips to the existing charge before batching. Stripe: capture held cards.</p>
        <Button disabled={busy || !entered.length || tooBig.some((line) => line.card.provider === "payarc")} onClick={() => { void charge(entered); }} size="lg">{busy ? "Processing…" : `Process ${entered.length} card${entered.length === 1 ? "" : "s"}${tipTotal ? ` · ${formatCents(tipTotal)} tips` : ""}`}</Button>
      </div>
      {notice ? <p className={`rounded-xl p-3 text-sm font-bold ${notice.tone === "ok" ? "bg-wayne-ok-soft text-wayne-ok" : "bg-wayne-warn-soft"}`} role="status">{notice.text}</p> : null}
      {error ? <p className="rounded-xl bg-wayne-alert-soft p-3 text-sm font-bold text-wayne-alert">{error}{cachedAt ? ` Showing the list from ${when(cachedAt)} — the tips typed are kept and charging works once the connection is back.` : ""}</p> : null}
      <TipsSavedBanner drafts={drafts} orderIds={here.map((card) => card.order_id)} saveError={saveError} />
      {tooBig.length ? <p className="rounded-xl bg-wayne-warn-soft p-3 text-sm font-bold">{tooBig.length === 1 ? "One tip is" : `${tooBig.length} tips are`} more than the card allows — only the most the card can take will be charged.</p> : null}

      {loaded && !here.length && !error ? <p className="rounded-2xl bg-white p-6 text-center font-bold text-wayne-muted">No cards waiting for a tip. 👍</p> : null}

      {here.length ? <ul className="grid gap-2">
        {here.map((card) => {
          const raw = tips[card.order_id] ?? "";
          const cents = parseTipInput(raw);
          const room = tipRoom(card);
          const over = cents !== null && cents > room;
          const recovery = card.payarc_tip_recovery;
          const retry = retryableTips.find((option) => option.payment_id === card.payment_id);
          return <li className="grid gap-2 rounded-2xl border border-wayne-border bg-white p-3 sm:grid-cols-[minmax(0,1fr)_11rem_auto] sm:items-center" key={card.payment_id}>
            <div className="min-w-0">
              <p className="flex flex-wrap items-baseline gap-x-2 text-lg font-black">
                <span>#{ticketNumber(card)}</span>
                <span className="truncate">{card.customer_name || "Customer"}</span>
                {card.is_test ? <span className="rounded bg-wayne-gold/30 px-1.5 text-xs">TEST</span> : null}
              </p>
              <p className="text-sm font-bold text-wayne-muted">
                {sourceNames[card.source] ?? card.source} · {card.fulfillment_type === "delivery" ? "Delivery" : "Pickup"} · {when(card.authorized_at)} · {brandNames[(card.card_brand ?? "").toLowerCase()] ?? card.card_brand ?? "Card"}{card.card_last4 ? ` •${card.card_last4}` : ""}
              </p>
              <p className="text-sm font-bold">{card.tip_mode === "adjustment" ? "Charged" : "Approved"} {formatCents(card.authorized_cents)}{card.tip_already_cents ? ` (incl. ${formatCents(card.tip_already_cents)} tip already)` : ""}{card.tip_mode === "adjustment" ? " · extra tip only, before Payarc batches" : ` · room for up to ${formatCents(room)} more`}</p>
            </div>
            <label className="grid gap-1 text-xs font-black uppercase tracking-wider text-wayne-muted">{card.tip_mode === "adjustment" ? "Extra tip from slip ($)" : "Tip on slip ($)"}
              <input className={`min-h-12 rounded-xl border-2 px-3 text-xl font-black text-wayne-ink ${cents === null ? "border-wayne-alert" : over ? "border-wayne-gold" : "border-wayne-border"}`} disabled={Boolean(recovery)} inputMode="decimal" onChange={(event) => setTipDraft(card.order_id, event.target.value, parseTipInput(event.target.value) ?? 0, "tips")} placeholder="0.00" value={raw} />
              <TipSavedNote state={tipSaveState(drafts[card.order_id])} terminal={drafts[card.order_id]?.terminal} error={drafts[card.order_id]?.error} />
            </label>
            <div className="text-right">
              <p className="text-xs font-bold text-wayne-muted">Card charged</p>
              <p className="text-xl font-black">{formatCents(card.authorized_cents + Math.min(cents ?? 0, room))}</p>
              {recovery ? <div className="grid gap-1">
                <span className="text-xs font-bold text-wayne-alert">{formatCents(recovery.amount_cents)} tip not applied</span>
                <Button disabled={busy} onClick={() => { void payarcTipAction(card, "retry"); }} size="sm" variant="secondary">{recovery.state === "failed" ? "Retry tip" : "Check tip"}</Button>
                <Button disabled={busy} onClick={() => { void payarcTipAction(card, "skip"); }} size="sm" variant="secondary">Skip tip</Button>
              </div> : <button className="mt-1 min-h-10 rounded-lg border border-wayne-border px-3 text-sm font-black disabled:opacity-40" disabled={busy || cents === null || (card.provider === "payarc" && over)} onClick={() => { void charge([{ card, cents }]); }} type="button">Process this tip</button>}
              {retry ? <Button className="ml-1 mt-1" disabled={busy || cents !== retry.tip_cents} onClick={() => { void charge([{ card, cents }], retry); }} size="sm" variant="secondary">Retry {formatCents(retry.tip_cents)} tip</Button> : null}
            </div>
          </li>;
        })}
      </ul> : null}

      <p className="text-xs text-wayne-muted">Payarc cards are already charged: enter only an extra tip from the signed slip, before batching. Payarc determines eligibility; a declined or uncertain adjustment is kept for review. Stripe: anything still waiting at 4:30 am is charged automatically for the order with no added tip, so no card approval runs out. Tip adjustments depend on the payment processor and the original card approval.</p>
      {invalid.length ? <p className="sr-only">Some tips are not numbers.</p> : null}
    </div>
  </section>;
}
