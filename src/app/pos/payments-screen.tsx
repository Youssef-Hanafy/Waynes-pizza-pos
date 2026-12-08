"use client";

import { logDevice } from "@/lib/pos/device-log";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { useOpenOrders } from "@/stores/open-orders";
import { Button } from "@/components/ui/button";
import { OriginalCardTender } from "@/components/payments/original-card-tender";
import { PayarcKeyedTender } from "@/components/payments/payarc-keyed-tender";
import { posDrawerSchema } from "@/lib/cash/schemas";
import { formatCents, parseMoneyToCents } from "@/lib/menu/schemas";
import { type OpenOrder } from "@/lib/orders/status";
import type { CheckoutPaymentConfig } from "@/lib/payments/schemas";
import { changeDueCents, quickCashAmounts } from "@/lib/pos/tender";
import { wakePrintStation } from "@/lib/printing/release-print";
import { requestReceipt } from "@/lib/printing/request-receipt";
import { uuid } from "@/lib/uuid";
import { ticketLabel, ticketNumber } from "@/lib/orders/ticket-number";
import { customerScreenRecentlyOnline, showOnCustomerScreen, useCustomerScreen } from "@/stores/customer-display-link";
import { CustomerSignStep, CustomerTipStep, thankCustomer } from "./customer-steps";
import { tipRoute, type TipRoute } from "@/lib/pos/checkout-steps";
import { parseTipDollars, parseTipPercent, tipCentsFor } from "@/lib/pos/delivery-tip";
import { beginCriticalWork } from "@/lib/pos/update-activity";

const terminalSchema = z.object({ id: z.uuid(), label: z.string(), payarc_connect: z.literal(true).optional() });
type Terminal = z.infer<typeof terminalSchema>;
const readerPaymentSchema = z.object({
  state: z.enum(["none", "pending", "authorized", "captured", "failed", "voided"]),
  payment_id: z.uuid().optional(),
  amount_cents: z.number().int().positive().optional(),
  reason: z.string().optional(),
  reconciling: z.boolean().optional(),
  retry_reader: z.boolean().optional(),
});

const readerHoldSchema = z.object({
  payment_id: z.uuid(), order_id: z.uuid(), daily_number: z.number().int().nullable(),
  amount_cents: z.number().int().positive(), can_release: z.boolean(),
});
type ReaderHold = z.infer<typeof readerHoldSchema>;

function useTerminals() {
  const [terminals, setTerminals] = useState<Terminal[] | null>(null);
  const [setupError, setSetupError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const retry = useCallback(() => {
    setSetupError(false);
    setRetryCount((count) => count + 1);
  }, []);

  useEffect(() => {
    const lifecycle = new AbortController();
    let inFlight = false;
    let loaded = false;
    let retryTimer: number | undefined;

    async function load(retryOnce: boolean) {
      if (inFlight || loaded || lifecycle.signal.aborted) return;
      window.clearTimeout(retryTimer);
      inFlight = true;
      const request = new AbortController();
      const cancel = () => request.abort();
      lifecycle.signal.addEventListener("abort", cancel, { once: true });
      const timeout = window.setTimeout(cancel, 5_000);
      try {
        const response = await fetch("/api/pos/terminal", { cache: "no-store", signal: request.signal });
        const parsed = terminalSchema.array().safeParse(response.ok ? await response.json() : null);
        if (lifecycle.signal.aborted) return;
        if (parsed.success) {
          loaded = true;
          setTerminals(parsed.data);
          setSetupError(false);
          return;
        }
      } catch {
        if (lifecycle.signal.aborted) return;
      } finally {
        inFlight = false;
        window.clearTimeout(timeout);
        lifecycle.signal.removeEventListener("abort", cancel);
      }
      if (retryOnce && navigator.onLine) retryTimer = window.setTimeout(() => { void load(false); }, 1_000);
      else {
        setSetupError(true);
        logDevice("pos.reader_setup_failed", "The register could not load card reader setup.");
      }
    }

    const resume = () => { if (!document.hidden) void load(true); };
    void load(true);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      lifecycle.abort();
      window.clearTimeout(retryTimer);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [retryCount]);

  return { terminals, setupError, retry };
}

export type Done = { order: OpenOrder; method: "cash" | "card"; changeCents: number; tenderedCents: number | null;
  /** A delivery card approved for the order — charged with the tip on the slip at the driver's cash-out. */
  held?: boolean;
  /** The tip included in this card's amount (taken on the phone before the card was approved). */
  tipCents?: number };
type Mode = "choose" | "cash" | "terminal" | "keyed";
type KeyedConfig = Extract<CheckoutPaymentConfig, { provider: "payarc" }>;

const statusLabels: Record<string, string> = { placed: "New", accepted: "Accepted", in_kitchen: "Cooking", ready: "Ready", out_for_delivery: "Out for delivery", payment_pending: "Paying online" };

async function readError(response: Response, fallback: string) {
  const body: unknown = await response.json().catch(() => null);
  return body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : fallback;
}

/**
 * The Payments screen (owner, 2026-09-23).  Every open order on the left;
 * pick one and take the money on the right:
 *
 *   Cash  → type or tap what the customer handed over, the change shows as you
 *           go, Record cash.
 *   Card  → send the total to a card reader linked to the POS, or — while the
 *           reader isn't linked (Boston North's standalone terminals) — run
 *           the total on the reader and tap Approved.
 *
 * Only cash opens the cash drawer (owner, 2026-10-12): recording the cash
 * handed over queues a drawer kick and the print station pulses the drawer on
 * the receipt printer.  Sending an order or a card payment never opens it.
 */
export function PaymentsScreen({ timeZone, initialOrderId = null, keyedCardConfig, onAddItems }: { timeZone: string; initialOrderId?: string | null; keyedCardConfig: Extract<CheckoutPaymentConfig, { provider: "payarc" }> | null; /** Add items to an unpaid order, then pay it all at once. */ onAddItems?: (order: OpenOrder) => void }) {
  const { orders, loaded, error: listError, refresh: load } = useOpenOrders();
  const [selectedId, setSelectedId] = useState<string | null>(initialOrderId);
  // A captured pickup can disappear from the open feed before its reader reply
  // or signature save returns. Keep that checkout mounted until it finishes.
  const [activeCheckout, setActiveCheckout] = useState<OpenOrder | null>(null);
  const readerSetup = useTerminals();
  const [shiftId, setShiftId] = useState("");
  const [showPaid, setShowPaid] = useState(false);
  const [done, setDone] = useState<Done | null>(null);
  /**
   * Opened on one order (Today's Orders / Orders → Take payment): just that
   * order's payment, across the whole screen in one box, so nothing has to be
   * scrolled (owner, 2026-10-24).  "All payments" goes back to the list.
   */
  const [focused, setFocused] = useState(Boolean(initialOrderId));
  const mounted = useRef(true);

  const loadDrawer = useCallback(async () => {
    try {
      const response = await fetch("/api/pos/drawer", { cache: "no-store" });
      const parsed = posDrawerSchema.safeParse(response.ok ? await response.json() : null);
      if (mounted.current && parsed.success) setShiftId(parsed.data.shift?.id ?? "");
    } catch { /* cash stays unavailable until the drawer answers */ }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const first = window.setTimeout(() => { void loadDrawer(); }, 0);
    return () => { mounted.current = false; window.clearTimeout(first); };
  }, [load, loadDrawer]);


  const unpaid = orders.filter((order) => order.payment_status !== "paid" && order.status !== "payment_pending");
  const paid = orders.filter((order) => order.payment_status === "paid");
  const selected = orders.find((order) => order.id === selectedId)
    ?? (activeCheckout?.id === selectedId ? activeCheckout : null);
  const time = (value: string) => new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(new Date(value));

  function finished(result: Done) {
    setDone(result);
    setActiveCheckout(null);
    setSelectedId(null);
    void load();
  }

  function leaveReaderPayment() {
    setActiveCheckout(null);
    setSelectedId(null);
    setFocused(false);
  }

  const row = (order: OpenOrder) => <li key={order.id}>
    <button aria-current={order.id === selectedId ? "true" : undefined} className={`flex min-h-16 w-full items-center justify-between gap-3 rounded-xl border-2 p-3 text-left transition ${order.id === selectedId ? "border-wayne-green bg-wayne-ok-soft" : "border-wayne-border bg-white hover:border-wayne-border-strong"}`} disabled={activeCheckout !== null} onClick={() => { setSelectedId(order.id); setDone(null); }} type="button">
      <span className="min-w-0"><strong className="block text-lg">{ticketLabel(order)} · {order.customer_name || "Walk-in"}</strong><span className="block text-sm capitalize text-wayne-muted">{order.fulfillment_type} · {order.source} · {time(order.placed_at)} · {statusLabels[order.status] ?? order.status}</span></span>
      <span className="text-right"><strong className="block text-xl">{formatCents(order.payment_status === "paid" ? order.total_cents : Math.max(0, order.total_cents - order.paid_cents))}</strong><span className={`text-xs font-black uppercase ${order.payment_status === "paid" ? "text-wayne-ok" : "text-wayne-red"}`}>{order.payment_status === "paid" ? `Paid · ${order.payment_method}` : order.paid_cents > 0 ? `Still owed · ${formatCents(order.paid_cents)} paid` : "Unpaid"}</span></span>
    </button>
  </li>;

  if (focused && (done || selected || !loaded)) {
    return <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto bg-wayne-cream-deep p-2">
      <section aria-label="Take payment" className="w-full rounded-3xl border border-wayne-border bg-white px-4 py-3 shadow-xl">
        <div className="mb-2 flex justify-end"><Button disabled={activeCheckout !== null} onClick={() => { setFocused(false); setDone(null); }} size="sm" variant="secondary">‹ All payments</Button></div>
        {done ? <PaidSummary done={done} onNext={() => { setDone(null); setFocused(false); }} />
          : selected ? <PaymentPage keyedCardConfig={keyedCardConfig} key={selected.id} onAddItems={onAddItems ? () => onAddItems(selected) : undefined} onCheckoutLock={setActiveCheckout} onDrawerChanged={loadDrawer} onPaid={finished} onReaderDeferred={leaveReaderPayment} order={selected} shiftId={shiftId} readerSetup={readerSetup} />
          : <p className="p-6 text-center font-bold text-wayne-muted">Loading the order…</p>}
      </section>
    </div>;
  }

  return <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto p-3 lg:grid-cols-[minmax(20rem,28rem)_1fr] lg:overflow-hidden">
    <section aria-label="Orders to pay" className="flex flex-col rounded-2xl bg-white p-3 shadow-sm lg:min-h-0">
      <div className="flex items-center justify-between gap-2"><h1 className="text-2xl font-black">Payments</h1><span className="text-sm font-bold text-wayne-muted">{unpaid.length} unpaid</span></div>
      {listError ? <p className="mt-2 rounded-xl bg-wayne-alert-soft p-2 text-sm font-bold text-wayne-alert" role="alert">{listError}</p> : null}
      <ul className="mt-3 grid gap-2 pr-1 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
        {unpaid.map(row)}
        {loaded && !unpaid.length && !listError ? <li className="rounded-xl border border-dashed border-wayne-border p-6 text-center text-wayne-muted">Every open order is paid.</li> : null}
        {paid.length ? <li><button className="mt-2 min-h-11 text-sm font-bold underline" onClick={() => setShowPaid((value) => !value)} type="button">{showPaid ? "Hide" : "Show"} paid orders ({paid.length})</button></li> : null}
        {showPaid ? paid.map(row) : null}
      </ul>
    </section>

    <section aria-label="Take payment" className="rounded-2xl bg-white p-4 shadow-sm lg:min-h-0 lg:overflow-y-auto">
      {done ? <PaidSummary done={done} onNext={() => setDone(null)} />
        : selected ? <PaymentPage keyedCardConfig={keyedCardConfig} key={selected.id} onAddItems={onAddItems ? () => onAddItems(selected) : undefined} onCheckoutLock={setActiveCheckout} onDrawerChanged={loadDrawer} onPaid={finished} onReaderDeferred={leaveReaderPayment} order={selected} shiftId={shiftId} readerSetup={readerSetup} />
        : <div className="grid h-full place-items-center p-8 text-center text-wayne-muted"><p className="text-lg font-bold">Choose an order on the left to take payment.</p></div>}
    </section>
  </div>;
}

function PaidSummary({ done, onNext }: { done: Done; onNext: () => void }) {
  const [note, setNote] = useState("");
  // A card in the store needs nothing more from the cashier (owner, 2026-10-13):
  // the screen moves on to the next order by itself.  Cash waits — the change has to be handed over.
  const autoNext = done.method === "card" && !done.held;
  const [nextIn, setNextIn] = useState(autoNext ? 5 : 0);
  const onNextRef = useRef(onNext);
  useEffect(() => { onNextRef.current = onNext; }, [onNext]);
  useEffect(() => {
    if (!autoNext || nextIn <= 0) return;
    const timer = window.setTimeout(() => { if (nextIn <= 1) onNextRef.current(); else setNextIn(nextIn - 1); }, 1000);
    return () => window.clearTimeout(timer);
  }, [autoNext, nextIn]);
  return <div className="mx-auto max-w-xl text-center">
    <p className="text-sm font-black uppercase tracking-[0.2em] text-wayne-ok">Paid · {ticketLabel(done.order)}</p>
    {done.method === "cash" ? <>
      <p className="mt-6 text-lg font-bold">Change due</p>
      <p className="text-7xl font-black text-wayne-ok">{formatCents(done.changeCents)}</p>
      <p className="mt-2 text-wayne-muted">Received {formatCents(done.tenderedCents ?? done.order.total_cents)} for {formatCents(done.order.total_cents)}</p>
    </> : done.held ? <>
      <p className="mt-6 text-5xl font-black">Card approved · {formatCents(done.order.total_cents)}</p>
      {done.tipCents ? <p className="mt-2 text-lg font-bold">Order {formatCents(done.order.total_cents - done.tipCents)} + {formatCents(done.tipCents)} driver tip — one approval.</p> : null}
      <p className="mt-2 text-wayne-muted">{done.order.fulfillment_type === "delivery"
        ? done.tipCents
          ? `The ${formatCents(done.tipCents)} tip is saved for the driver's cash-out and won't be charged again. If the signed slip shows an extra tip, type only the extra in Deliveries.`
          : "A tip & signature slip prints for the driver. When they bring it back signed, type the tip in Deliveries and cash them out — the card is charged once, order + tip."
        : "A tip & signature slip prints. Keep the signed slip: at the end of the night type its tip in Tips — the card is charged once, order + tip."}</p>
    </> : <>
      <p className="mt-6 text-5xl font-black">{formatCents(done.order.total_cents)} on card</p>
      <p className="mt-2 font-bold text-wayne-ok">Charged — order closed. It&apos;s in Today&apos;s Orders.</p>
    </>}
    {done.order.is_test ? <p className="mt-3 rounded-xl bg-wayne-warn-soft p-2 text-sm font-bold">🧪 Test order — no real card was charged.</p> : null}
    {done.method === "cash" ? <p className="mt-6 rounded-xl bg-wayne-cream p-3 font-bold">The cash drawer is opening.</p> : null}
    <div className="mt-6 grid gap-2 sm:grid-cols-2">
      <Button onClick={() => { setNote("Printing…"); void requestReceipt(done.order.id).then((result) => setNote(result.message)); }} size="lg" variant="secondary">Print receipt</Button>
      <Button onClick={onNext} size="lg">{autoNext && nextIn > 0 ? `Next order (${nextIn})` : "Next order"}</Button>
    </div>
    {note ? <p aria-live="polite" className="mt-2 text-sm font-bold">{note}</p> : null}
  </div>;
}

function PaymentPage({ order: openedOrder, shiftId, readerSetup, onPaid: finishPayment, onDrawerChanged, keyedCardConfig, onPayLater, onAddItems, onCheckoutLock, onReaderDeferred }: { onCheckoutLock?: (order: OpenOrder | null) => void; order: OpenOrder; shiftId: string; readerSetup: ReturnType<typeof useTerminals>; onPaid: (done: Done) => void; onDrawerChanged: () => Promise<void>; keyedCardConfig: KeyedConfig | null; /** Shown when the payment prompt opens right after an order is sent. */ onPayLater?: () => void; /** Back to the menu to add items to this same unpaid order, then one payment for everything (owner, 2026-10-16). */ onAddItems?: () => void; onReaderDeferred?: () => void }) {
  const { terminals, setupError, retry } = readerSetup;
  const [mode, setMode] = useState<Mode>("choose");
  const [error, setError] = useState("");
  // Every message shown here goes to the device log too, so a "couldn't" on the Elo can be read back (owner, 2026-10-28).
  useEffect(() => { if (error) logDevice("pos.error_shown", error, { screen: "payments", order: openedOrder.order_number, daily: openedOrder.daily_number ?? null }); }, [error, openedOrder.order_number, openedOrder.daily_number]);
  const [busy, setBusy] = useState(false);
  // The customer screen (owner, 2026-10-11): a tip before the card, a signature after.
  const screen = useCustomerScreen();
  // Items added after a payment (owner, 2026-10-19): the same order, and this screen takes only what is still owed.
  const [paidBefore, setPaidBefore] = useState(openedOrder.payment_status === "paid" ? 0 : Math.max(0, openedOrder.paid_cents));
  const [cardPayment, setCardPayment] = useState<{ amountCents: number; partial: boolean; resumeId?: string } | null>(null);
  const [paymentIndex, setPaymentIndex] = useState(0);
  const [paymentNote, setPaymentNote] = useState("");
  const [paymentLocked, setPaymentLocked] = useState(false);
  const lockPayment = useCallback((locked: boolean) => {
    setPaymentLocked(locked);
    onCheckoutLock?.(locked ? openedOrder : null);
  }, [onCheckoutLock, openedOrder]);
  const [order, setOrder] = useState<OpenOrder>(() => paidBefore ? { ...openedOrder, total_cents: openedOrder.total_cents - paidBefore } : openedOrder);
  const [tipAsked, setTipAsked] = useState(false);
  // Chosen once, when Card reader is tapped (owner, 2026-10-29): a connection blip can't skip an unanswered tip, and a card already sent to the reader isn't swapped back.
  const [tipRouteTaken, setTipRouteTaken] = useState<TipRoute | null>(null);
  const [signing, setSigning] = useState<Done | null>(null);
  useEffect(() => {
    if (openedOrder.payment_status !== "paid") showOnCustomerScreen({ phase: "pay", order_number: ticketNumber(openedOrder), total_cents: openedOrder.total_cents - paidBefore });
  }, [openedOrder, paidBefore]);
  const tipDone = useCallback((next: OpenOrder) => { setOrder(next); setTipAsked(true); }, []);
  const onPaid = useCallback((done: Done) => {
    wakePrintStation();
    const remaining = order.total_cents - done.order.total_cents;
    if (remaining > 0) {
      lockPayment(false);
      setPaidBefore((paid) => paid + done.order.total_cents);
      setOrder((current) => ({ ...current, total_cents: remaining, paid_cents: current.paid_cents + done.order.total_cents, payment_status: "unpaid" }));
      setPaymentNote(`${formatCents(done.order.total_cents)} ${done.method === "cash" ? "cash recorded" : "card approved"}${done.method === "cash" ? ` · change ${formatCents(done.changeCents)}` : ""}. ${formatCents(remaining)} remaining.`);
      setCardPayment(null); setPaymentIndex((index) => index + 1); setTipRouteTaken("card");
      return;
    }
    if (done.method === "card" && !done.held && (screen.screenOnline || customerScreenRecentlyOnline())) {
      lockPayment(true);
      setSigning(done);
      return;
    }
    lockPayment(false);
    if (!done.held) thankCustomer(done.method === "cash" ? done.changeCents : null);
    finishPayment(done);
  }, [finishPayment, lockPayment, screen.screenOnline, order.total_cents]);
  const signed = useCallback(() => { if (signing) finishPayment(signing); }, [finishPayment, signing]);
  const due = order.total_cents;
  const partialCard = cardPayment?.partial ?? false;
  const paymentOrder = partialCard ? { ...order, total_cents: cardPayment!.amountCents } : order;
  const cardProps = { ...(partialCard ? { amountCents: cardPayment!.amountCents } : {}), onLock: lockPayment };
  const shownDue = due;
  const pax = mode === "terminal" && !order.is_test ? terminals?.find((terminal) => terminal.payarc_connect) : null;

  async function startCardPayment(amountCents: number) {
    if (pax) {
      setBusy(true); setError("");
      try {
        const response = await fetch("/api/pos/terminal", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({ action: "resume", order_id: order.id, terminal_id: pax.id, idempotency_key: uuid() }),
        });
        if (!response.ok) throw new Error(await readError(response, "The reader could not be checked."));
        const existing = readerPaymentSchema.parse(await response.json());
        if (existing.state === "pending" && existing.payment_id && existing.amount_cents) {
          setTipRouteTaken("card");
          setCardPayment({ amountCents: existing.amount_cents, partial: existing.amount_cents < due, resumeId: existing.payment_id });
          lockPayment(true);
          return;
        }
      } catch (cause) {
        setError(cause instanceof Error && cause.name !== "TimeoutError"
          ? cause.message : "The reader status check timed out. Try the reader again.");
        return;
      } finally { setBusy(false); }
    }
    setCardPayment({ amountCents, partial: amountCents < due });
    setTipRouteTaken(tipRoute({ screenOnline: Boolean(pax) || screen.screenOnline, recentlyOnline: customerScreenRecentlyOnline(), tipAsked, paidBefore: amountCents < due ? 1 : paidBefore, current: null }));
  }

  if (signing) return <CustomerSignStep onFinished={signed} order={signing.order} tipCents={Math.max(0, signing.order.total_cents - (openedOrder.total_cents - paidBefore))} />;
  const alreadyPaid = order.payment_status === "paid";
  const cardHeld = order.payment_status === "authorized";
  // Delivery (owner, 2026-10-11): a phone card is keyed in and the slip's tip is
  // added at the driver's cash-out; cash is collected at the door by the driver.
  const isDelivery = order.fulfillment_type === "delivery";

  // Once a way to pay is picked the buttons shrink to one row, so the cash
  // keypad and Record cash fit on one screen with no scrolling (owner, 2026-10-19).
  const compact = mode !== "choose";
  // Once a way to pay is picked, "Add items" joins the same row (saves a whole row on the cash screen).
  const buttonCount = (onPayLater ? 4 : 3) + (onAddItems && compact ? 1 : 0);
  const buttonColumns = buttonCount === 5 ? "md:grid-cols-5" : buttonCount === 4 ? "md:grid-cols-4" : "md:grid-cols-3";
  const option = (value: Exclude<Mode, "choose">, icon: string, title: string, note: string, disabled = false) => (
    <button aria-pressed={mode === value} className={`flex items-center justify-center rounded-2xl border-2 p-2 text-center transition disabled:opacity-40 ${compact ? "min-h-12 gap-2" : "min-h-24 flex-col"} ${mode === value ? "border-wayne-green bg-wayne-green text-white" : "border-wayne-border bg-wayne-cream hover:border-wayne-green"}`} disabled={disabled || busy || paymentLocked} key={value} onClick={() => {
      setCardPayment(null); setTipRouteTaken(null); setPaymentIndex((index) => index + 1);
      setMode(value); setError("");
    }} type="button">
      <span aria-hidden className={`${compact ? "text-xl" : "text-2xl"} leading-none`}>{icon}</span>
      <strong className={`${compact ? "" : "mt-1 "}text-lg font-black leading-tight`}>{title}</strong>
      {compact ? null : <span className="text-xs font-bold text-wayne-muted">{note}</span>}
    </button>
  );

  return <div>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>{onPayLater && !compact ? <h2 className="mb-1 text-2xl font-black">How are they paying?</h2> : null}<p className="text-sm font-black uppercase tracking-[0.2em] text-wayne-muted">{ticketLabel(order)} · {order.customer_name || "Walk-in"}</p><p className="mt-1 text-sm capitalize text-wayne-muted">{order.fulfillment_type} · {order.source === "pos" ? "in store" : order.source}</p></div>
      <div className="text-right"><p className="text-sm font-bold">{paidBefore ? "Remaining balance" : "Amount due"}</p><p className={`${compact ? "text-4xl" : "text-5xl"} font-black tabular-nums`}>{formatCents(shownDue)}</p>{paidBefore ? <p className="text-sm font-bold text-wayne-muted">Order {formatCents(openedOrder.total_cents)} · {formatCents(paidBefore)} already paid</p> : null}</div>
    </div>
    {alreadyPaid ? <p className="mt-6 rounded-xl bg-wayne-ok-soft p-4 text-lg font-bold text-wayne-ok">Already paid ({order.payment_method}).</p>
      : cardHeld && !paidBefore ? <p className="mt-6 rounded-xl bg-wayne-ok-soft p-4 text-lg font-bold text-wayne-ok">Paid by card — approved and held for the tip on the signed slip. {isDelivery ? "Add the tip in Deliveries at the driver's cash-out (a tip taken on the phone is already on the card — add only an extra)" : "Add the tip in Tips at the end of the night"}; the card is charged once, order + tip.</p> : <>
      {order.is_test ? <p className={`rounded-xl bg-wayne-warn-soft font-bold ${compact ? "mt-2 px-3 py-1.5 text-sm" : "mt-5 p-3"}`}>🧪 Test order — Card reader and Key in card are simulated here. Everything works the same, but no card is charged.</p> : null}
      {paymentNote ? <p aria-live="polite" className="mt-2 rounded-xl bg-wayne-ok-soft p-3 font-bold text-wayne-ok">{paymentNote}</p> : null}
      {order.source === "online" && paidBefore > 0 && !order.is_test && keyedCardConfig?.provider === "payarc" ? <OriginalCardTender orderId={order.id} due={due} busy={busy} setBusy={setBusy} onLock={lockPayment} onPaid={(cents) => { const done: Done = { order: { ...order, total_cents: cents }, method: "card", changeCents: 0, tenderedCents: null }; if (cents < due) onPaid(done); else finishPayment(done); }} /> : null}
      {onAddItems && !compact ? <button className={`flex w-full flex-wrap items-center justify-center gap-x-2 rounded-2xl border-2 border-wayne-green bg-white px-4 font-black text-wayne-green transition active:scale-[0.99] disabled:opacity-40 mt-4 min-h-14 text-lg`} disabled={busy || paymentLocked || tipAsked} onClick={onAddItems} type="button">＋ Add more items to this order<span className="text-sm font-bold text-wayne-muted">same ticket · one payment</span></button> : null}
      <div className={`grid grid-cols-2 ${compact ? "mt-2 gap-2" : "mt-5 gap-3"} ${buttonColumns}`}>
        {onAddItems && compact ? <button className="flex min-h-12 items-center justify-center gap-2 rounded-2xl border-2 border-wayne-green bg-white p-2 text-center font-black text-wayne-green transition active:scale-[0.99] disabled:opacity-40" disabled={busy || paymentLocked || tipAsked || mode === "terminal"} onClick={onAddItems} type="button"><span aria-hidden className="text-xl leading-none">＋</span><strong className="text-lg font-black leading-tight">Add items</strong></button> : null}
        {option("cash", "💵", "Cash", isDelivery ? "Paid now, at the counter" : "Change shown")}
        {option("terminal", "💳", "Card reader", terminals?.length ? "Send payment to the reader" : terminals ? "Run on the separate terminal" : setupError ? "Reader setup unavailable" : "Connecting…", !terminals && !order.is_test)}
        {option("keyed", "⌨️", "Key in card", isDelivery ? (keyedCardConfig || order.is_test ? keyedCardConfig?.provider === "payarc" ? "Phone order · add tip before payment" : `Phone order · add tip now or at cash-out${order.is_test ? " (test)" : ""}` : "Payment setup needed") : order.is_test ? "Test card" : keyedCardConfig ? "Card over the phone" : "Payment setup needed", !keyedCardConfig && !order.is_test)}
        {onPayLater ? <button className={`flex items-center justify-center rounded-2xl border-2 border-dashed border-wayne-border-strong bg-white p-2 text-center transition hover:border-wayne-green disabled:opacity-40 ${compact ? "min-h-12 gap-2" : "min-h-24 flex-col"}`} disabled={busy || paymentLocked} onClick={onPayLater} type="button"><span aria-hidden className={`${compact ? "text-xl" : "text-2xl"} leading-none`}>{isDelivery ? "🚗" : "⏱"}</span><strong className={`${compact ? "" : "mt-1 "}text-lg font-black leading-tight`}>{isDelivery ? "Cash at the door" : "Pay later"}</strong>{compact ? null : <span className="text-xs font-bold text-wayne-muted">{isDelivery ? "Driver collects · cash out in Deliveries" : "At pickup / the door"}</span>}</button> : null}
      </div>
      {setupError && !order.is_test ? <div className="mt-2 flex flex-wrap items-center gap-2" role="status">
        <span className="text-sm font-bold text-wayne-muted">Card reader setup could not load.</span>
        <Button disabled={busy || paymentLocked} onClick={retry} size="sm" type="button" variant="secondary">Retry card reader</Button>
      </div> : null}
      {error ? <p className={`${compact ? "mt-2 p-2" : "mt-4 p-3"} rounded-xl bg-wayne-alert-soft font-bold text-wayne-alert`} role="alert">{error}</p> : null}
      {mode === "cash" ? <CashTender key={paymentIndex} busy={busy} due={due} onDrawerChanged={onDrawerChanged} onError={setError} onPaid={onPaid} order={order} setBusy={setBusy} shiftId={shiftId} /> : null}
      {(mode === "terminal" || mode === "keyed") && !cardPayment ? <AmountKeypad key={`${mode}-${paymentIndex}`} busy={busy} cash={false} due={due} initialAmount={pax ? due : undefined} onPay={(amountCents) => { void startCardPayment(amountCents); }} /> : null}
      {mode === "terminal" && cardPayment ? (tipRoute({ screenOnline: screen.screenOnline, recentlyOnline: false, tipAsked, paidBefore: partialCard ? Math.max(1, paidBefore) : paidBefore, current: tipRouteTaken }) === "screen"
        ? <CustomerTipStep onDone={tipDone} order={paymentOrder} requireAnswer={Boolean(pax)} />
        // No second tap (owner, 2026-10-12): once the tip is picked the total goes straight to the reader.
        : order.is_test ? <TestCardTender key={paymentIndex} {...cardProps} autoStart busy={busy} entry="card_reader" onError={setError} onPaid={onPaid} order={paymentOrder} setBusy={setBusy} />
        : <CardTender key={paymentIndex} {...cardProps} autoStart busy={busy} onError={setError} onPaid={onPaid} onDeferred={onReaderDeferred ?? onPayLater} order={paymentOrder} resumeId={cardPayment.resumeId} setBusy={setBusy} terminals={terminals ?? []} tipCents={tipAsked ? Math.max(0, due - (openedOrder.total_cents - paidBefore)) : 0} />) : null}
      {mode === "keyed" && cardPayment && order.is_test ? <div className="mt-5"><TestCardTender key={paymentIndex} {...cardProps} busy={busy} entry="test_keyed" onError={setError} onPaid={onPaid} order={paymentOrder} setBusy={setBusy} /></div>
        : mode === "keyed" && cardPayment && keyedCardConfig ? <div className="mt-2"><PayarcKeyedTender key={paymentIndex} allowTip={paidBefore === 0 && !partialCard} busy={busy} config={keyedCardConfig} customerName={paymentOrder.customer_name || "Customer"} onError={setError} onLock={lockPayment} onPaid={(totalCents) => onPaid({ order: { ...paymentOrder, total_cents: totalCents }, method: "card", changeCents: 0, tenderedCents: null })} onTotalChanged={(totalCents) => setOrder((current) => ({ ...current, total_cents: totalCents }))} orderId={paymentOrder.id} setBusy={setBusy} splitCents={partialCard ? cardPayment!.amountCents : undefined} totalCents={paymentOrder.total_cents} /></div> : null}
    </>}
  </div>;
}

/**
 * The payment prompt that opens the moment an order is sent (owner,
 * 2026-09-30): Cash, Card reader, Key in card, or Pay later.  Pay later
 * leaves the order unpaid; it is in Payments whenever the customer pays.
 */
export function PaymentPrompt({ order, keyedCardConfig, onPayLater, onFinished, onAddItems }: { order: OpenOrder; keyedCardConfig: KeyedConfig | null; onPayLater: () => void; /** Paid: straight back to taking orders, no "Next order" screen (owner, 2026-10-19). */ onFinished: (done: Done) => void; onAddItems?: () => void }) {
  const readerSetup = useTerminals();
  const [shiftId, setShiftId] = useState("");
  const mounted = useRef(true);

  const loadDrawer = useCallback(async () => {
    try {
      const response = await fetch("/api/pos/drawer", { cache: "no-store" });
      const parsed = posDrawerSchema.safeParse(response.ok ? await response.json() : null);
      if (mounted.current && parsed.success) setShiftId(parsed.data.shift?.id ?? "");
    } catch { /* cash stays unavailable until the drawer answers */ }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const first = window.setTimeout(() => { void loadDrawer(); }, 0);
    return () => { mounted.current = false; window.clearTimeout(first); };
  }, [loadDrawer]);

  return <PaymentPage keyedCardConfig={keyedCardConfig} onAddItems={onAddItems} onDrawerChanged={loadDrawer} onPaid={onFinished} onPayLater={onPayLater} order={order} shiftId={shiftId} readerSetup={readerSetup} />;
}

type TenderProps = { onLock?: (locked: boolean) => void; amountCents?: number; order: OpenOrder; busy: boolean; setBusy: (value: boolean) => void; onError: (message: string) => void; onPaid: (done: Done) => void };

/** Both cash and cards use the same amount entry; a smaller payment leaves the balance open. */
function AmountKeypad({ due, cash, busy, initialAmount, onPay }: { due: number; cash: boolean; busy: boolean; initialAmount?: number; onPay: (cents: number) => void }) {
  const [raw, setRaw] = useState(() => initialAmount === undefined ? "" : (initialAmount / 100).toFixed(2));
  const cents = parseMoneyToCents(raw) ?? 0;
  const valid = cents > 0 && cents <= 10_000_000 && (cash || cents <= due);
  const applied = Math.min(due, cents);
  const change = cash ? changeDueCents(due, cents) : null;
  function press(key: string) {
    if (key === "clear") { setRaw(""); return; }
    const digits = String(cents || "");
    const next = key === "back" ? digits.slice(0, -1) : (digits + key).replace(/^0+/, "").slice(0, 8);
    setRaw(next ? (Number(next) / 100).toFixed(2) : "");
  }
  return <div className="mt-2 grid gap-3 md:grid-cols-[1fr_22rem] lg:grid-cols-[1fr_26rem]">
    <div className="grid content-start gap-2">
      <div className="rounded-2xl border-2 border-wayne-border px-4 py-2.5">
        <label className="flex flex-wrap items-baseline justify-between gap-3 text-sm font-bold">{cash ? "Cash received" : "Card amount"}<input aria-label={cash ? "Cash amount" : "Card amount"} className="min-h-14 w-48 rounded-lg border border-wayne-border px-2 text-right text-4xl font-black tabular-nums" data-pos-keypad disabled={busy} inputMode="none" onChange={(event) => setRaw(event.target.value)} placeholder="0.00" value={raw} /></label>
        <p aria-live="polite" className={`mt-1 text-2xl font-black ${!cash && cents > due ? "text-wayne-red" : "text-wayne-ok"}`}>{!cash && cents > due ? "Amount exceeds the remaining balance" : !cents ? "Enter the amount" : cents < due ? `${formatCents(due - cents)} will remain` : cash ? `Change ${formatCents(change ?? 0)}` : "Pays the remaining balance"}</p>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {(cash ? quickCashAmounts(due) : [due]).map((amount) => <Button className="min-h-14 text-xl" disabled={busy} key={amount} onClick={() => setRaw((amount / 100).toFixed(2))} variant="secondary">{amount === due ? "Exact" : formatCents(amount)}</Button>)}
      </div>
    </div>
    <div className="grid content-start gap-1.5">
      <div className="grid grid-cols-3 gap-1.5">
        {["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0", "back"].map((key) => <button aria-label={key === "back" ? "Delete last digit" : key} className="min-h-12 rounded-xl border border-wayne-border bg-white text-2xl font-black shadow-sm active:translate-y-px disabled:opacity-40" disabled={busy} key={key} onClick={() => press(key)} type="button">{key === "back" ? "⌫" : key}</button>)}
      </div>
      <div className="grid grid-cols-[auto_1fr] gap-1.5">
        <Button className="min-h-14" disabled={busy} onClick={() => press("clear")} variant="ghost">Clear</Button>
        <Button className="min-h-14 text-lg" disabled={busy || !valid} onClick={() => onPay(cents)}>{busy ? "Saving…" : valid ? `Pay ${formatCents(applied)}${cash && change ? ` · change ${formatCents(change)}` : ""}` : "Pay"}</Button>
      </div>
    </div>
  </div>;
}

function CashTender({ order, due, shiftId, busy, setBusy, onError, onPaid, onDrawerChanged }: TenderProps & { due: number; shiftId: string; onDrawerChanged: () => Promise<void> }) {
  async function record(tendered: number) {
    const applied = Math.min(due, tendered);
    if (applied <= 0) return;
    setBusy(true); onError("");
    try {
      const response = await fetch("/api/pos/drawer", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(applied < due ? { amount_cents: applied } : {}), action: "cash_payment", shift_id: shiftId, order_id: order.id, tendered_cents: tendered, idempotency_key: `pos-cash-${order.id}-${order.paid_cents}-${tendered}` }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error(await readError(response, "The cash could not be recorded."));
      const body = await response.json().catch(() => ({})) as { result?: { change_cents?: number } };
      if (!shiftId) void onDrawerChanged();
      onPaid({ order: { ...order, total_cents: applied }, method: "cash", changeCents: Number(body.result?.change_cents ?? tendered - applied), tenderedCents: tendered });
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "The cash could not be recorded.");
    } finally { setBusy(false); }
  }
  return <AmountKeypad busy={busy} cash due={due} onPay={(cents) => { void record(cents); }} />;
}

function CardTender({ onLock, amountCents, order, terminals, busy, setBusy, onError, onPaid, onDeferred, resumeId, tipCents, autoStart = false }: TenderProps & { terminals: Terminal[]; resumeId?: string; tipCents: number; autoStart?: boolean; onDeferred?: () => void }) {
  const requestKey = useRef(`pos-terminal-${order.id}-${uuid()}`);
  const [pickedTerminalId, setTerminalId] = useState(terminals[0]?.id ?? "");
  const terminalId = pickedTerminalId || terminals[0]?.id || "";
  const pax = terminals.find((terminal) => terminal.id === terminalId)?.payarc_connect === true;
  const attemptId = useRef(resumeId);
  const [checking, setChecking] = useState(Boolean(resumeId));
  const [note, setNote] = useState("");
  const [charging, setCharging] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  /** An earlier reader payment Payarc never settled, holding the reader. */
  const [readerHold, setReaderHold] = useState<ReaderHold | null>(null);
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [last4, setLast4] = useState("");
  const [approval, setApproval] = useState("");
  const alive = useRef(true);
  const inFlight = useRef(false);
  const manualCancel = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  function showReaderStatus(message: string) {
    if (pax) showOnCustomerScreen({ phase: "pay", order_number: ticketNumber(order), total_cents: order.total_cents, tip_cents: tipCents, message });
  }

  /** A reader linked to the POS: send it the total, then wait for the customer. */
  async function sendToReader() {
    if (!terminalId || inFlight.current) return;
    inFlight.current = true;
    manualCancel.current = false;
    setCancelRequested(false);
    setReaderHold(null); setConfirmRelease(false);
    const finish = beginCriticalWork("card reader payment");
    onLock?.(true); setCharging(true); setBusy(true); onError("");
    setNote(attemptId.current ? "Checking the previous reader payment…" : "Sending the total to the reader…");
    showReaderStatus(attemptId.current ? "Checking your card payment…" : "Connecting to the card reader…");
    let awaitingOutcome = true;
    try {
      setChecking(true);
      let action: "start" | "status" = attemptId.current ? "status" : "start";
      let deadline = Date.now() + (pax ? 75_000 : 5 * 60_000);
      let restarted = false;
      while (alive.current && Date.now() < deadline) {
        const response = await callReader(action);
        if (!alive.current) return;
        if (!response.ok) {
          const body = await response.json().catch(() => null) as { error?: string; retryable_start?: boolean; reader_hold?: unknown } | null;
          if (body?.retryable_start) {
            awaitingOutcome = false;
            setReconciling(false); setChecking(false); onLock?.(false);
          }
          const hold = readerHoldSchema.safeParse(body?.reader_hold);
          if (pax && hold.success) setReaderHold(hold.data);
          throw new Error(body?.error ?? "The card reader could not be reached.");
        }
        const body = readerPaymentSchema.parse(await response.json());
        if (pax && body.payment_id) attemptId.current = body.payment_id;
        if (body.state === "pending") {
          if (body.reconciling) setReconciling(true);
          if (body.reason) {
            setNote(body.reason);
            showReaderStatus("Checking your card payment…");
          } else if (action === "start") {
            setNote("Waiting for the customer to tap, dip or swipe…");
            showReaderStatus("Follow the prompts on the card reader.");
          }
        }
        if (body.state === "captured") {
          awaitingOutcome = false;
          onPaid({ order: { ...order, total_cents: body.amount_cents ?? order.total_cents }, method: "card", changeCents: 0, tenderedCents: null });
          return;
        }
        if (body.state === "voided" || body.state === "failed") {
          setReconciling(false);
          attemptId.current = undefined;
          requestKey.current = `pos-terminal-${order.id}-${uuid()}`;
          if (pax && body.retry_reader && !manualCancel.current && !restarted) {
            restarted = true;
            deadline = Date.now() + 75_000;
            action = "start";
            setNote("Previous attempt closed. Restarting payment on the same order…");
            showReaderStatus("Restarting payment on the card reader…");
            continue;
          }
          awaitingOutcome = false;
          setChecking(false); onLock?.(false);
          throw new Error(body.reason ?? (body.state === "voided" ? "The reader cancelled the payment." : "The card was declined at the reader."));
        }
        action = "status";
        await new Promise((resolve) => setTimeout(resolve, body.reconciling ? 4000 : pax ? 1250 : 2500));
      }
      throw new Error("The reader did not answer in time. Check it before charging again.");
    } catch (cause) {
      if (alive.current) {
        if (pax && awaitingOutcome) setReconciling(true);
        showReaderStatus("Please wait for the cashier.");
        onError(cause instanceof Error ? cause.message : "The card reader could not be reached.");
      }
    } finally {
      inFlight.current = false;
      finish();
      if (alive.current) { setCharging(false); setBusy(false); setNote(""); }
    }
  }

  function callReader(action: "start" | "status" | "cancel") {
    return fetch("/api/pos/terminal", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action, order_id: order.id, terminal_id: terminalId,
        idempotency_key: !pax && action === "cancel" ? `pos-terminal-cancel-${order.id}-${Date.now()}` : requestKey.current,
        amount_cents: amountCents, expected_amount_cents: pax ? order.total_cents : undefined, payment_id: attemptId.current,
      }),
      signal: AbortSignal.timeout(action === "start" || (pax && action === "status") ? 28_000 : 20_000),
    });
  }

  // A single linked reader: send it the total without waiting for a tap.
  const autoSent = useRef(false);
  useEffect(() => {
    if (!autoStart || autoSent.current || terminals.length !== 1 || !terminalId) return;
    autoSent.current = true;
    void sendToReader();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, terminals.length, terminalId]);

  async function cancelOnReader() {
    if (cancelling || cancelRequested) return;
    manualCancel.current = true;
    setCancelling(true);
    onError("");
    try {
      const response = await callReader("cancel");
      if (!response.ok) throw new Error(await readError(response, "The cancellation could not be confirmed."));
      const body = readerPaymentSchema.safeParse(await response.json());
      if (alive.current && inFlight.current) {
        if (pax) setCancelRequested(true);
        setNote(body.success && body.data.reason ? body.data.reason : "Checking the reader for the final result…");
      }
    } catch (cause) {
      if (alive.current && inFlight.current) onError(cause instanceof Error ? cause.message : "The cancellation could not be confirmed.");
    } finally {
      if (alive.current) setCancelling(false);
    }
  }

  /** Free the reader from an attempt Payarc never settled (checked with Payarc on the server first). */
  async function releaseReader() {
    if (!readerHold || releasing) return;
    if (!confirmRelease) { setConfirmRelease(true); return; }
    setReleasing(true); onError("");
    try {
      const response = await fetch("/api/pos/terminal", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "release", order_id: order.id, terminal_id: terminalId, idempotency_key: `pos-reader-release-${readerHold.payment_id}`, payment_id: readerHold.payment_id }),
        signal: AbortSignal.timeout(28_000),
      });
      if (!response.ok) throw new Error(await readError(response, "The reader could not be freed."));
      const body = readerPaymentSchema.parse(await response.json());
      if (body.state === "captured") throw new Error(`Payarc shows order ${readerHold.daily_number ? `#${readerHold.daily_number}` : "that order"} was approved after all — it is now marked paid. Do not charge it again.`);
      if (body.state === "pending") throw new Error("Payarc is still checking that payment. Try again in a moment.");
      if (!alive.current) return;
      setReaderHold(null); setConfirmRelease(false);
      // The reader is free: send this order's total now.
      if (readerHold.order_id === order.id) { attemptId.current = undefined; requestKey.current = `pos-terminal-${order.id}-${uuid()}`; }
      void sendToReader();
    } catch (cause) {
      if (alive.current) { setConfirmRelease(false); onError(cause instanceof Error ? cause.message : "The reader could not be freed."); }
    } finally {
      if (alive.current) setReleasing(false);
    }
  }

  /** A standalone reader (not linked yet): the total was keyed in and approved. */
  async function recordApproved() {
    setBusy(true); onError("");
    try {
      const response = await fetch("/api/pos/payments", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(amountCents !== undefined ? { amount_cents: amountCents } : {}), order_id: order.id, idempotency_key: `pos-card-reader-${order.id}-${order.paid_cents}`, card_last4: last4.trim(), approval_code: approval.trim(), processor: "Card reader" }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error(await readError(response, "The card payment could not be recorded."));
      onPaid({ order, method: "card", changeCents: 0, tenderedCents: null });
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "The card payment could not be recorded.");
    } finally {
      setBusy(false);
    }
  }

  const manualReader = <div className="rounded-2xl border-2 border-wayne-border p-4">
      <h2 className="text-xl font-black">{terminals.length ? "Ran it on a separate terminal" : "Card reader"}</h2>
      <ol className="mt-2 list-decimal pl-5 text-base">
        <li>Key <strong>{formatCents(order.total_cents)}</strong> into the card reader and let the customer pay.</li>
        <li>When the reader says <strong>Approved</strong>, tap the button below.</li>
      </ol>
      <p className="mt-1 text-sm text-wayne-muted">The reader isn&apos;t linked to the POS yet, so it can&apos;t be sent the total automatically. Only tap Approved after the reader approves.</p>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <label className="grid gap-1 text-sm font-bold">Last 4 of card (optional)<input className="min-h-12 rounded-lg border border-wayne-border px-3 text-lg font-bold tracking-widest" inputMode="numeric" maxLength={4} onChange={(event) => setLast4(event.target.value.replace(/\D/g, ""))} value={last4} /></label>
        <label className="grid gap-1 text-sm font-bold">Approval code (optional)<input className="min-h-12 rounded-lg border border-wayne-border px-3 text-lg font-bold uppercase" maxLength={40} onChange={(event) => setApproval(event.target.value)} value={approval} /></label>
      </div>
      <Button className="mt-3 w-full text-xl" disabled={busy || (last4.length > 0 && last4.length < 4)} onClick={() => { void recordApproved(); }} size="lg">{busy && !charging ? "Saving…" : `Approved on the reader · ${formatCents(order.total_cents)}`}</Button>
</div>;

  return <div className="mt-5 grid gap-4">
    {terminals.length ? <div className="rounded-2xl border-2 border-wayne-green p-4">
      <h2 className="text-xl font-black">Send to the card reader</h2>
      {terminals.length > 1 ? <label className="mt-2 grid gap-1 text-sm font-bold">Reader<select className="min-h-11 rounded-lg border border-wayne-border bg-white px-3" onChange={(event) => setTerminalId(event.target.value)} value={terminalId}>{terminals.map((terminal) => <option key={terminal.id} value={terminal.id}>{terminal.label}</option>)}</select></label> : null}
      {charging ? <div className="mt-3 flex flex-wrap items-center gap-3"><p aria-live="polite" className="text-lg font-bold">{cancelling ? "Sending cancellation to the reader…" : note}</p><Button disabled={cancelling || cancelRequested} onClick={() => { void cancelOnReader(); }} variant="secondary">{cancelling || cancelRequested ? "Cancelling…" : "Cancel on reader"}</Button></div>
        : <Button className="mt-3 w-full text-xl" disabled={busy || cancelling} onClick={() => { void sendToReader(); }} size="lg">{checking && pax ? "Check reader payment" : `Charge ${formatCents(order.total_cents)} on the reader`}</Button>}
      {readerHold && !charging ? <div className="mt-3 rounded-xl bg-wayne-warn-soft p-3">
        <p className="font-bold">Card reader is busy with {readerHold.order_id === order.id ? "an earlier attempt on this order" : readerHold.daily_number ? `order #${readerHold.daily_number}` : "another order"} ({formatCents(readerHold.amount_cents)}).</p>
        {readerHold.can_release ? <>
          <p className="mt-1 text-sm">{confirmRelease ? "Only if the PAX did NOT approve that card. Tap again to free the reader." : "Check the PAX screen. If that card was not approved, free the reader."}</p>
          <Button className="mt-2 w-full" disabled={releasing || busy} onClick={() => { void releaseReader(); }} variant={confirmRelease ? "primary" : "secondary"}>{releasing ? "Checking with Payarc…" : confirmRelease ? "Yes — not charged, free the reader" : "Not charged — free the reader"}</Button>
        </> : <p className="mt-1 text-sm">It was just sent. Wait a few seconds, then tap Charge again.</p>}
      </div> : null}
      {reconciling && onDeferred ? <Button className="mt-2" onClick={() => {
        showOnCustomerScreen({ phase: "idle" });
        onDeferred();
      }} variant="secondary">Continue with other orders</Button> : null}
    </div> : null}

    {!pax ? manualReader : null}
  </div>;
}

/** What the payment box shows while a tip is being added (owner, 2026-10-31): order, tip, and the one amount charged. */
export type KeyedPreview = { orderCents: number; tipCents: number; chargeCents: number };

/**
 * The tip on a keyed card.  A phone pickup sees the choices straight away (owner, 2026-10-11).
 * A delivery gets one big "Add tip" button (owner, 2026-10-31); the choices open under it and
 * close again once a tip is picked, so the payment box still fits the screen.
 */
function TipBox({ delivery, orderCents, tipCents, onChange, disabled }: { delivery: boolean; orderCents: number; tipCents: number; onChange: (cents: number) => void; disabled: boolean }) {
  const [open, setOpen] = useState(!delivery);
  if (!delivery) return <TipPicker baseCents={orderCents} disabled={disabled} onChange={onChange} tipCents={tipCents} />;
  if (!open) {
    return tipCents
      ? <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border-2 border-wayne-green p-2">
        <p className="mr-auto text-lg font-black">Driver tip {formatCents(tipCents)}</p>
        <Button disabled={disabled} onClick={() => setOpen(true)} variant="secondary">Change tip</Button>
        <Button disabled={disabled} onClick={() => onChange(0)} variant="secondary">Remove tip</Button>
      </div>
      : <button className="mt-3 flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl border-2 border-wayne-green bg-white px-4 text-lg font-black text-wayne-green transition active:scale-[0.99] disabled:opacity-40" disabled={disabled} onClick={() => setOpen(true)} type="button"><span aria-hidden className="text-xl leading-none">＋</span>Add tip<span className="text-sm font-bold text-wayne-muted">customer tipping on the phone</span></button>;
  }
  return <div>
    <TipPicker baseCents={orderCents} delivery disabled={disabled} onChange={onChange} onPicked={() => setOpen(false)} tipCents={tipCents} />
    <Button className="mt-2 w-full" disabled={disabled} onClick={() => setOpen(false)} variant="secondary">Done</Button>
  </div>;
}

/** Tip asked for on the phone, before the card is charged (owner, 2026-10-11). Dollars or a percentage of the order. */
function TipPicker({ baseCents, tipCents, onChange, disabled, delivery = false, onPicked }: { baseCents: number; tipCents: number; onChange: (cents: number) => void; disabled: boolean; delivery?: boolean; onPicked?: () => void }) {
  const [custom, setCustom] = useState("");
  const [customPercent, setCustomPercent] = useState("");
  const typed = Boolean(custom || customPercent);
  const percent = (value: number) => tipCentsFor({ kind: "percent", percent: value }, baseCents);
  const choice = (label: string, cents: number, key: string) => <button aria-pressed={tipCents === cents && !typed} className={`min-h-14 rounded-xl border-2 px-2 text-center font-black transition disabled:opacity-40 ${tipCents === cents && !typed ? "border-wayne-green bg-wayne-green text-white" : "border-wayne-border bg-white"}`} disabled={disabled} key={key} onClick={() => { setCustom(""); setCustomPercent(""); onChange(cents); onPicked?.(); }} type="button"><span className="block text-base">{label}</span>{cents && label.endsWith("%") ? <span className="block text-xs font-bold opacity-80">{formatCents(cents)}</span> : null}</button>;
  return <div className="mt-3">
    <p className="text-sm font-black">{delivery ? "Driver tip" : "Tip?"} <span className="font-bold text-wayne-muted">Ask on the phone — it&apos;s charged with the order, one charge.</span></p>
    <div className={`mt-2 grid grid-cols-3 gap-2 ${delivery ? "sm:grid-cols-4 lg:grid-cols-5" : "sm:grid-cols-5"}`}>
      {choice("No tip", 0, "none")}
      {delivery ? [300, 500, 1000].map((cents) => choice(formatCents(cents), cents, `d${cents}`)) : null}
      {choice("15%", percent(15), "15")}
      {choice("18%", percent(18), "18")}
      {choice("20%", percent(20), "20")}
      <label className={`flex min-h-14 items-center gap-1 rounded-xl border-2 px-2 ${custom ? "border-wayne-green" : "border-wayne-border"}`}>
        <span className="text-sm font-black">$</span>
        <input aria-label="Custom tip" className="w-full min-w-0 bg-transparent text-base font-black outline-none" disabled={disabled} inputMode="decimal" onChange={(event) => {
          const raw = event.target.value.replace(/[^0-9.]/g, "");
          setCustom(raw); setCustomPercent("");
          const cents = parseTipDollars(raw);
          if (cents !== null) onChange(tipCentsFor({ kind: "amount", cents }, baseCents));
        }} placeholder="Other" value={custom} />
      </label>
      {delivery ? <label className={`flex min-h-14 items-center gap-1 rounded-xl border-2 px-2 ${customPercent ? "border-wayne-green" : "border-wayne-border"}`}>
        <input aria-label="Custom tip percent" className="w-full min-w-0 bg-transparent text-right text-base font-black outline-none" disabled={disabled} inputMode="decimal" onChange={(event) => {
          const raw = event.target.value.replace(/[^0-9.]/g, "");
          setCustomPercent(raw); setCustom("");
          const value = parseTipPercent(raw);
          if (value !== null) onChange(tipCentsFor({ kind: "percent", percent: value }, baseCents));
        }} placeholder="Other" value={customPercent} />
        <span className="text-sm font-black">%</span>
      </label> : null}
    </div>
  </div>;
}

/**
 * A test order's card (owner, 2026-10-11): the same steps as a real card — the
 * reader, a card keyed in over the phone, a delivery card approved now and
 * charged with the tip at cash-out — but simulated, so nothing is charged.
 */
function TestCardTender({ amountCents, order, entry, busy, setBusy, onError, onPaid, autoStart = false }: TenderProps & { entry: "card_reader" | "test_keyed"; autoStart?: boolean }) {
  const requestKey = useRef(`pos-test-card-${order.id}-${uuid()}`);
  const delivery = order.fulfillment_type === "delivery" && entry === "test_keyed";
  // No tip on what is still owed after items were added to a paid order.  A delivery
  // takes the phone tip before the approval too, like a real keyed card (owner, 2026-10-31).
  const askTip = amountCents === undefined && entry === "test_keyed" && order.paid_cents === 0;
  const [baseCents, setBaseCents] = useState(order.total_cents);
  const [tipCents, setTipCents] = useState(0);
  const [tipSaved, setTipSaved] = useState(0);
  const [payable, setPayable] = useState(order);

  async function approve() {
    setBusy(true); onError("");
    try {
      let current = payable;
      if (askTip && (tipCents !== tipSaved || delivery)) {
        const tipResponse = await fetch(`/api/pos/orders/${order.id}/tip`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tip_cents: tipCents }), signal: AbortSignal.timeout(12_000),
        });
        if (!tipResponse.ok) throw new Error(await readError(tipResponse, "The tip could not be added."));
        const tipped = await tipResponse.json() as { tip_cents: number; total_cents: number };
        current = { ...payable, total_cents: tipped.total_cents };
        setPayable(current); setTipSaved(tipped.tip_cents); setBaseCents(tipped.total_cents - tipped.tip_cents);
        if (tipped.tip_cents !== tipCents || tipped.total_cents !== baseCents + tipCents) {
          throw new Error(`The order now comes to ${formatCents(tipped.total_cents)} (order ${formatCents(tipped.total_cents - tipped.tip_cents)} + ${formatCents(tipped.tip_cents)} tip). Check it and press Approve again.`);
        }
      }
      const response = await fetch("/api/pos/test-payment", {
        method: "POST", headers: { "Content-Type": "application/json" },
        // Like a real card: a delivery is approved and held for the driver's slip; anything else is charged now (owner, 2026-10-13).
        body: JSON.stringify({ ...(amountCents !== undefined ? { amount_cents: amountCents } : {}), order_id: order.id, entry, authorize_only: amountCents === undefined && order.fulfillment_type === "delivery", idempotency_key: requestKey.current }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error(await readError(response, "The test payment could not be recorded."));
      const result = await response.json().catch(() => null) as { payment_status?: string } | null;
      onPaid({ order: current, method: "card", changeCents: 0, tenderedCents: null, held: result?.payment_status === "authorized", tipCents: askTip ? tipCents : 0 });
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "The test payment could not be recorded.");
    } finally {
      setBusy(false);
    }
  }

  // Like the real reader, the test reader starts on its own: the "customer taps" after a few seconds.
  const simulated = entry === "card_reader" && autoStart;
  const [tapIn, setTapIn] = useState<number | null>(simulated ? 4 : null);
  useEffect(() => {
    if (tapIn === null) return;
    const timer = window.setTimeout(() => {
      if (tapIn <= 1) { setTapIn(null); void approve(); return; }
      setTapIn((value) => (value === null ? null : value - 1));
    }, 1000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tapIn]);

  return <div className="mt-5 rounded-2xl border-2 border-dashed border-wayne-gold p-4">
    <h2 className="text-xl font-black">🧪 {entry === "card_reader" ? "Test card reader" : "Test card — keyed in"}</h2>
    {tapIn !== null ? <div aria-live="polite" className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-wayne-green p-4 text-white">
      <p className="text-2xl font-black">Waiting for the customer to tap… ({tapIn})</p>
      <Button onClick={() => setTapIn(null)} variant="secondary">Stop</Button>
    </div> : null}
    <p className="mt-1 text-sm text-wayne-muted">{entry === "card_reader"
      ? `Pretend the customer tapped their card. ${order.fulfillment_type === "delivery" ? "A delivery card is approved and held for the driver's slip" : "It's charged with the tip from the customer screen and the order closes"}, like a real card. Card sales don't open the cash drawer.`
      : delivery ? "Delivery: the test card is approved now for the order plus any tip added here (one approval); a tip from the signed slip goes in Deliveries at the driver's cash-out, like a real one."
      : "Pretend the card number was typed in."}</p>
    {askTip ? <TipBox delivery={delivery} disabled={busy} onChange={setTipCents} orderCents={baseCents} tipCents={tipCents} /> : null}
    <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto]">
      <Button className="text-xl" disabled={busy} onClick={() => { void approve(); }} size="lg">{busy ? "Processing…" : delivery ? `Approve test card · ${formatCents(baseCents + (askTip ? tipCents : 0))}${askTip && tipCents ? ` (incl. ${formatCents(tipCents)} tip)` : ""}` : `Test card approved · ${formatCents(baseCents + (askTip ? tipCents : 0))}`}</Button>
      <Button disabled={busy} onClick={() => onError("Test decline — the card was declined. Try another card.")} size="lg" variant="secondary">Simulate decline</Button>
    </div>
  </div>;
}
