"use client";

import { isComingSoonItem, isLimitedTimeCategory } from "@/lib/menu/limited-time";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { StoreSettings } from "@/lib/content/schemas";
import { formatCents, type PublicMenu } from "@/lib/menu/schemas";
import { cartLineUnitCents, cartSubtotalCents, describeLineModifiers, findMenuItem } from "@/lib/orders/cart";
import { draftHasTypedAddress, draftLabel, draftToAddItemsPayload, draftToEditPayload, type PosDraft } from "@/lib/orders/drafts";
import { posItemsAddedSchema } from "@/lib/pos/schemas";
import type { CartLine } from "@/lib/orders/schemas";
import type { OpenOrder } from "@/lib/orders/status";
import type { CheckoutPaymentConfig } from "@/lib/payments/schemas";
import { formatPhone } from "@/lib/phone/normalize";
import { draftSync, useSyncState } from "@/stores/draft-sync";
import { requestReceipt } from "@/lib/printing/request-receipt";
import { getHardwareRuntime } from "@/stores/hardware-store";
import { orderActions, orderStore, paymentPromptStore, useActiveDraft, useDrafts } from "@/stores/order-store";
import { showOnCustomerScreen } from "@/stores/customer-display-link";
import { FitGrid } from "./fit-grid";
import { ReorderTiles } from "./reorder-tiles";
import { FitToSpace } from "./fit-to-space";
import { takenBack, useHistoryRestores } from "@/stores/pos-history";
import { ticketNumber } from "@/lib/orders/ticket-number";
import { PosItemDialog } from "./item-dialog";
import { uuid } from "@/lib/uuid";
import { PaymentPrompt, type Done } from "./payments-screen";
import { releaseOrderPrint, releaseOrderPrintNow } from "@/lib/printing/release-print";
import { StartOrderCard } from "./start-order-card";
import { OpenItemDialog } from "./open-item-dialog";
import { DiscountDialog, type AppliedDiscount } from "./discount-dialog";
import { closeOutUnsentTickets, keepSentOrder, restoreLastClosed, unsettledOrder, useLastClosed } from "@/stores/ticket-closeout";
import { beginOfflineOrder, offlineProblem } from "@/stores/offline-orders";
import { FulfillmentEditor } from "./fulfillment-editor";
import { OfflinePayment } from "./offline-payment";

type MenuItem = PublicMenu[number]["items"][number];

type Props = {
  canManageDiscount: boolean;
  menu: PublicMenu;
  settings: StoreSettings;
  onOpenPhone: () => void;
  /** Secure keyed-card connection; null until configured. */
  keyedCardConfig: Extract<CheckoutPaymentConfig, { provider: "payarc" }> | null;
};

/**
 * The ordering screen (build sheet §10).  Everything about the ticket lives in
 * the active draft, so holding it, taking a second call and coming back leaves
 * it exactly as it was (§36), and a refresh does too (test 15).
 */
export function OrderScreen({ canManageDiscount, menu, settings, onOpenPhone, keyedCardConfig }: Props) {
  const draft = useActiveDraft();
  const { drafts, activeId } = useDrafts();
  // Tickets are never held (owner, 2026-10-19); only ones already sent and waiting for the connection stay.
  // Orders taken offline are listed in the bar above (owner, 2026-10-24), never reopened for editing.
  const held = drafts.filter((candidate) => candidate.id !== activeId && candidate.submitPending && !candidate.offline);
  const { remote } = useSyncState();
  const update = orderActions.update;

  const [selectedItem, setSelectedItem] = useState<MenuItem | null>(null);
  const [editingLine, setEditingLine] = useState<CartLine | null>(null);
  /** The open-item box: null closed, "new", or the line being changed. */
  const [openItem, setOpenItem] = useState<CartLine | "new" | null>(null);
  const [discountOpen, setDiscountOpen] = useState(false);
  const lastClosed = useLastClosed();
  const [itemSearch, setItemSearch] = useState("");
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  /** The order just sent, shown with the payment prompt until it is paid or left to pay later. */
  // fresh: sent from this screen and not settled yet — leaving without a payment or Pay later closes it out (owner, 2026-10-19).
  const [created, setCreated] = useState<{ order: OpenOrder; duplicate: boolean; delivery: boolean; added?: "merged" | "add_on"; fresh: boolean } | null>(null);
  /*
   * Back / Forward (owner, 2026-10-29) changed the ticket under this screen:
   * the details card re-reads it, and the payment box closes when Back took
   * that order back to change it (it was cancelled on the server first).
   */
  const restores = useHistoryRestores();
  const [seenRestores, setSeenRestores] = useState(restores);
  if (restores !== seenRestores) {
    setSeenRestores(restores);
    if (created && created.order.id === takenBack.orderId) setCreated(null);
  }
  const [printNote, setPrintNote] = useState("");
  const [paidFlash, setPaidFlash] = useState("");
  useEffect(() => {
    if (!paidFlash) return;
    const timer = window.setTimeout(() => setPaidFlash(""), paidFlash.includes("CHANGE DUE") ? 15_000 : 6_000);
    return () => window.clearTimeout(timer);
  }, [paidFlash]);
  /** The payment screen the cashier left with "Add more items": Cancel and Add both come back to it (owner, 2026-10-16). */
  const [returnTo, setReturnTo] = useState<{ order: OpenOrder; delivery: boolean; fresh: boolean } | null>(null);
  /**
   * The order sent from this screen that nobody has paid or put on Pay later
   * yet.  Leaving New Order (another tab, the phone, paying another order) keeps
   * it like Pay later: unpaid in Today's Orders, kitchen slip printed (owner,
   * 2026-11-01 — it used to be cancelled, which looked like orders cancelling
   * themselves and coming back under the same name).
   */
  useEffect(() => () => {
    const orderId = unsettledOrder.id;
    if (orderId) keepSentOrder(orderId);
  }, []);
  const ticketListRef = useRef<HTMLDivElement>(null);
  // Taking payment for an order saved offline (owner, 2026-10-24).
  const offlinePaying = Boolean(draft.offline && !draft.offline.payment);
  const paying = created !== null || offlinePaying;
  useEffect(() => {
    paymentPromptStore.set(paying);
    return () => paymentPromptStore.set(false);
  }, [paying]);

  /** Through the printer layer only (§23): which printer, and how, is Admin → Hardware's business. */
  async function print(kind: "receipt" | "kitchen") {
    if (!created) return;
    if (kind === "receipt") {
      setPrintNote("Printing…");
      setPrintNote((await requestReceipt(created.order.id)).message);
      return;
    }
    // Still waiting for the payment step: print the queued ticket now instead of a second copy.
    if (await releaseOrderPrintNow(created.order.id)) { setPrintNote("Kitchen ticket is printing now."); return; }
    const runtime = getHardwareRuntime();
    if (!runtime) { setPrintNote("Printing is still starting up. Try again in a moment."); return; }
    setPrintNote("Printing…");
    const result = await runtime.kitchenPrinter.printKitchenTicket(created.order.id);
    setPrintNote(result.ok ? (result.jobId === "print-dialog" ? "Sent to the print dialog." : "Sent to the printer.") : result.reason);
  }

  const [confirmClear, setConfirmClear] = useState(false);

  const visibleMenu = useMemo(() => menu.map((category) => ({ ...category, items: category.items.filter((item) => item.name.toLowerCase().includes(itemSearch.trim().toLowerCase())) })).filter((category) => category.items.length), [itemSearch, menu]);
  const cart = draft.cart;
  const noProfile = draft.customerMode === "walk_in";
  /** Adding items to an order already sent (owner, 2026-10-13). */
  const addTo = draft.addTo;
  const ticketIsDelivery = addTo ? addTo.fulfillment === "delivery" : draft.fulfillment === "delivery" && !noProfile;
  const specialUnavailable = cart.some((line) => {
    const item = findMenuItem(menu, line.menu_item_id);
    return item && isSpecialItem(item) && !specialAvailable(item, ticketIsDelivery);
  });
  const subtotal = cartSubtotalCents(menu, cart);
  const manualInput = Number(draft.manualValue) || 0;
  const previewDiscount = addTo ? 0 : draft.manualType === "fixed" ? Math.min(subtotal, Math.round(manualInput * 100)) : draft.manualType === "percent" ? Math.min(subtotal, Math.round(subtotal * manualInput / 100)) : 0;
  // Added items never pay the delivery fee again.
  const deliveryFee = !addTo && draft.fulfillment === "delivery" ? settings.delivery_fee_cents : 0;
  // Editing a whole order (owner, 2026-10-24): its original lines stay on the ticket above the new ones.
  const editing = Boolean(addTo?.editing);
  const removedIds = new Set(addTo?.removed ?? []);
  const existingLines = editing ? addTo!.existing : [];
  const existingQuantity = (line: { id: string; quantity: number }) => addTo?.quantities[line.id] ?? line.quantity;
  const existingSubtotal = existingLines.filter((line) => !removedIds.has(line.id)).reduce((sum, line) => sum + line.unitCents * existingQuantity(line), 0);
  const originalSubtotal = existingLines.reduce((sum, line) => sum + line.unitCents * line.quantity, 0);
  const ticketSubtotal = subtotal + existingSubtotal;
  // The order's discount is worked out again by the server when it is saved; this keeps the screen close.
  const editDiscount = editing && addTo!.discountCents > 0 && originalSubtotal > 0 ? Math.min(ticketSubtotal, Math.round(addTo!.discountCents * ticketSubtotal / originalSubtotal)) : 0;
  const editChanged = editing && (cart.length > 0 || removedIds.size > 0 || existingLines.some((line) => existingQuantity(line) !== line.quantity) || Boolean(draft.orderNote.trim()));
  // The $2 delivery fee is not taxed (owner, 2026-10-11) — same as the database.
  const tax = Math.round((ticketSubtotal - previewDiscount - editDiscount) * settings.tax_rate_basis_points / 10_000);
  // An edited delivery keeps its delivery fee in the new total.
  const editFee = editing ? addTo!.deliveryFeeCents ?? (addTo!.fulfillment === "delivery" ? settings.delivery_fee_cents : 0) : 0;
  const previewTotal = ticketSubtotal - previewDiscount - editDiscount + deliveryFee + editFee + tax + (editing ? addTo!.tipCents ?? 0 : 0);

  // The customer screen follows the ticket as it is rung up (owner, 2026-10-11).
  useEffect(() => {
    if (created) return;
    if (!cart.length) { showOnCustomerScreen({ phase: "idle" }); return; }
    const lines = cart.map((line) => {
      const item = findMenuItem(menu, line.menu_item_id);
      const variant = item?.variants.find((candidate) => candidate.id === line.variant_id);
      const notes = describeLineModifiers(item, line).map((note) => note.label);
      if (line.open_item) return { name: line.open_item.name, detail: line.special_instructions.slice(0, 200), quantity: line.quantity, cents: line.open_item.price_cents * line.quantity };
      return { name: item?.name ?? "Item", detail: [variant?.name, ...notes].filter(Boolean).join(" · ").slice(0, 200), quantity: line.quantity, cents: cartLineUnitCents(menu, line) * line.quantity };
    });
    showOnCustomerScreen({ phase: "order", lines, subtotal_cents: subtotal, discount_cents: previewDiscount, delivery_fee_cents: deliveryFee, tax_cents: tax, total_cents: previewTotal });
  }, [cart, created, menu, subtotal, previewDiscount, deliveryFee, tax, previewTotal]);

  // The newest item is always in view while ringing up (owner, 2026-10-16).
  const lineCount = cart.length;
  const lastLineCount = useRef(lineCount);
  useEffect(() => {
    const list = ticketListRef.current;
    if (list && lineCount > lastLineCount.current) list.scrollTo({ top: list.scrollHeight, behavior: "smooth" });
    lastLineCount.current = lineCount;
  }, [lineCount]);

  function setCart(next: CartLine[]) { update({ cart: next }); }

  /**
   * An item with nothing to pick — no options and one size, like a 20 oz Coke —
   * goes straight on the ticket (test run, 2026-11-01: it opened an empty
   * options window that said "No modifier group is assigned").  Tapping it on
   * the ticket still opens it for notes.
   */
  function tapMenuItem(item: PublicMenu[number]["items"][number]) {
    if (item.modifier_groups.length || item.variants.length > 1) { setSelectedItem(item); return; }
    const variantId = item.variants[0]?.id ?? null;
    const same = cart.find((line) => !line.open_item && line.menu_item_id === item.id && line.variant_id === variantId && !line.modifiers.length && !line.special_instructions);
    setCart(same ? cart.map((line) => line.line_id === same.line_id ? { ...line, quantity: Math.min(20, line.quantity + 1) } : line)
      : [...cart, { line_id: uuid(), menu_item_id: item.id, variant_id: variantId, quantity: 1, special_instructions: "", modifiers: [] }]);
  }

  /** An original line changed in the item box (owner, 2026-10-24): it is replaced by the edited copy when saved. */
  const [replacing, setReplacing] = useState<string | null>(null);
  function replaceOriginal(id: string, line: CartLine) {
    update((current) => ({ cart: [...current.cart, line], addTo: current.addTo ? { ...current.addTo, removed: [...current.addTo.removed.filter((removed) => removed !== id), id] } : null }));
  }

  const fromCall = Boolean(draft.phoneCallKey);

  /** Add the ticket's items to the order it was opened for (Today's Orders → Add items). */
  async function submitAddition() {
    if (!addTo || submitting) return;
    if (editing && !editChanged) { setError("Nothing was changed."); return; }
    if (editing && !cart.length && existingLines.every((line) => removedIds.has(line.id))) { setError("An order needs at least one item. To call it off, cancel it in Admin → Orders."); return; }
    if (!editing && !cart.length) { setError("Add at least one item."); return; }
    if (specialUnavailable) { setError(SPECIAL_UNAVAILABLE); return; }
    setSubmitting(true); setError("");
    try {
      // Editing (owner, 2026-10-24): take off, change and add in one step; otherwise the older Add items.
      const response = await fetch(`/api/pos/orders/${addTo.orderId}/${editing ? "edit" : "items"}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(editing ? draftToEditPayload(draft) : draftToAddItemsPayload(draft)), signal: AbortSignal.timeout(20_000),
      });
      const body: unknown = await response.json().catch(() => null);
      const parsed = posItemsAddedSchema.safeParse(body);
      if (!response.ok || !parsed.success) throw new Error(body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : "The items could not be added.");
      const result = parsed.data;
      setPrintNote("");
      // Same order, same ticket (owner, 2026-10-19): the payment screen asks for what is still owed.
      const fresh = Boolean(returnTo?.fresh && returnTo.order.id === addTo.orderId);
      // An edited order that is still fully paid (owner, 2026-10-24): nothing to take, straight back to taking orders.
      if (editing && !fresh && result.paid_cents > 0 && result.paid_cents >= result.total_cents) {
        setPaidFlash(`#${result.daily_number ?? addTo.dailyNumber ?? result.order_number.replace(/^W0*/, "")} updated · still paid · the kitchen gets a slip if its ticket was already out`);
        void draftSync.discard(draft);
        orderActions.clearActive();
        setReturnTo(null);
        return;
      }
      setCreated({
        duplicate: result.duplicate, delivery: addTo.fulfillment === "delivery", added: result.mode, fresh,
        order: {
          id: result.order_id, order_number: result.order_number, daily_number: result.daily_number ?? addTo.dailyNumber,
          parent_order_id: result.mode === "add_on" ? (result.parent_order_id ?? addTo.orderId) : null,
          total_cents: result.total_cents, paid_cents: result.paid_cents, customer_name: returnTo?.order.customer_name ?? addTo.customerName, fulfillment_type: addTo.fulfillment, source: returnTo?.order.source ?? addTo.originalSource ?? draft.source,
          status: "placed", payment_method: "", payment_status: result.paid_cents >= result.total_cents ? "paid" : "unpaid", placed_at: returnTo?.order.placed_at ?? new Date().toISOString(), promised_at: null, ready_at: null,
          is_test: draft.isTest,
        },
      });
      unsettledOrder.id = fresh ? result.order_id : null;
      void draftSync.discard(draft);
      orderActions.clearActive();
      setReturnTo(null);
    } catch (cause) {
      // Same key on the next try: the items can never be added twice.
      setError(cause instanceof Error && cause.name !== "TimeoutError" ? cause.message : "No answer — tap Add again (it won't add them twice).");
    } finally {
      setSubmitting(false);
    }
  }

  async function submitOrder() {
    if (addTo) { await submitAddition(); return; }
    if (!cart.length) { setError("Add at least one item to the ticket."); return; }
    if (specialUnavailable) { setError(SPECIAL_UNAVAILABLE); return; }
    if (submitting) return;
    setSubmitting(true); setError("");
    // Only a server answer counts as sent (§30). A dropped connection keeps the
    // ticket and resends it, with the same idempotency key, when it is back.
    // Walk-ins without a profile always go out as pickup (see draftToOrderPayload).
    const delivery = draft.fulfillment === "delivery" && !noProfile;
    const customerName = `${draft.firstName} ${draft.lastName}`.trim();
    const source = draft.source;
    const result = await draftSync.submit(draft.id);
    setSubmitting(false);
    // No connection (owner, 2026-10-24): the order is kept on this register and paid here; it is sent when the connection is back.
    if (!result.ok && result.pending) {
      const current = orderStore.get().drafts.find((candidate) => candidate.id === draft.id);
      const problem = current ? offlineProblem(current) : "";
      if (current && !problem && beginOfflineOrder(current.id)) { setError(""); return; }
      setError(`${result.message}${problem ? ` ${problem}` : ""}`);
      return;
    }
    if (result.ok) {
      setPrintNote("");
      const now = new Date().toISOString();
      // A duplicate answer is an order sent before (e.g. a retry after a dropped connection): never closed out from here.
      unsettledOrder.id = result.order.duplicate ? null : result.order.id;
      setCreated({
        duplicate: result.order.duplicate, delivery, fresh: !result.order.duplicate,
        order: {
          id: result.order.id, order_number: result.order.order_number, total_cents: result.order.total_cents, paid_cents: 0,
          daily_number: result.order.daily_number ?? null, parent_order_id: null,
          customer_name: customerName, fulfillment_type: delivery ? "delivery" : "pickup", source,
          status: "placed", payment_method: "", payment_status: "unpaid", placed_at: now, promised_at: null, ready_at: null,
          is_test: draft.isTest,
        },
      });
      return;
    }
    setError(result.message);
  }

  async function takeOver(id: string) {
    setError("");
    const result = await draftSync.takeOver(id);
    if (!result.ok) setError(result.message);
  }

  function clearTicket() {
    if (draftHasWork(draft) && !confirmClear) { setConfirmClear(true); return; }
    setConfirmClear(false);
    // Closes its phone call too, so the line is free (owner, 2026-10-19).
    closeOutUnsentTickets(); setError("");
  }

  /**
   * Payment screen → "Add more items" (owner, 2026-10-16): back to the menu on the
   * same order, then straight back to payment for the new total.  The kitchen
   * ticket stays held, so it prints once with everything on it.
   */
  function addMoreItems() {
    if (!created) return;
    const order = created.order;
    setReturnTo({ order, delivery: created.delivery, fresh: created.fresh });
    orderActions.addToOrder({ id: order.id, order_number: order.order_number, daily_number: order.daily_number ?? null, customer_name: order.customer_name, fulfillment_type: order.fulfillment_type, source: order.source, paid: (order.paid_cents ?? 0) > 0 });
    setCreated(null); setPrintNote(""); setError("");
  }

  function cancelAddition() {
    void draftSync.discard(draft); orderActions.clearActive(); setError("");
    if (returnTo && addTo && returnTo.order.id === addTo.orderId) setCreated({ order: returnTo.order, delivery: returnTo.delivery, duplicate: false, fresh: returnTo.fresh });
    setReturnTo(null);
  }

  // The kitchen ticket waits for this payment step so it prints PAID / NOT PAID
  // correctly (owner, 2026-10-12); leaving it lets the ticket print.
  function closePayment(done?: Done) {
    if (created) releaseOrderPrint(created.order.id);
    unsettledOrder.id = null;
    setCreated(null);
    // Paid → straight back to taking the next order (owner, 2026-10-19): no
    // "Next order" screen, just a note at the top that clears itself.
    if (done) {
      const label = `#${ticketNumber(done.order)}`;
      setPaidFlash(done.method === "cash"
        ? `${label} paid cash · CHANGE DUE ${formatCents(done.changeCents)}`
        : done.held ? `${label} card approved ${formatCents(done.order.total_cents)} · tip added at cash-out`
        : `${label} paid ${formatCents(done.order.total_cents)} on card`);
    }
  }

  // Saved offline: take payment here, with no connection (owner, 2026-10-24).
  if (offlinePaying) return <OfflinePayment draft={draft} key={draft.id} onDone={(message) => { if (message) setPaidFlash(message); }} />;

  // Sent: ask for payment right away (owner, 2026-09-30).
  if (created) {
    const paidAlready = created.order.paid_cents ?? 0;
    return <FitToSpace className="flex-1 bg-wayne-cream-deep" innerClassName="p-2" min={0.75}>
      {/* The whole width of the screen (owner, 2026-10-20: "about 2 inches of dead space on either side"), so cash fits with no scrolling. */}
      <section aria-label="Take payment" className="w-full rounded-3xl border border-wayne-border bg-white px-4 py-3 shadow-xl">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-2xl bg-wayne-ok-soft px-3 py-1.5">
          <p className="font-black text-wayne-ok">✓ {created.added ? `Added to order #${ticketNumber(created.order)} — same ticket, new total ${formatCents(created.order.total_cents)}${paidAlready ? ` · ${formatCents(paidAlready)} already paid, ${formatCents(Math.max(0, created.order.total_cents - paidAlready))} to pay` : ""}` : created.duplicate ? `Already sent · #${ticketNumber(created.order)}` : `Order #${ticketNumber(created.order)} — take payment or Pay later to send it`}</p>
          <div className="flex flex-wrap items-center gap-2">
            {/* Recalled order whose slip is already out: the change prints on its own kitchen slip (owner, 2026-10-26). */}
            <span className="text-xs font-bold text-wayne-muted">{created.added && !created.fresh ? "The kitchen slip for this change is printing now" : `${created.delivery ? "Kitchen ticket + delivery receipt print" : "Kitchen ticket prints"} once, with everything on it, when they pay or you tap ${created.delivery ? "Cash at the door" : "Pay later"}`}</span>
            <Button onClick={() => void print("receipt")} size="sm" variant="secondary">Print receipt</Button>
            <Button onClick={() => void print("kitchen")} size="sm" variant="secondary">{created.added && !created.fresh ? "Reprint full ticket" : "Print kitchen now"}</Button>
          </div>
        </div>
        {printNote ? <p aria-live="polite" className="-mt-1 mb-2 text-sm font-bold">{printNote}</p> : null}
        <h1 className="sr-only">How are they paying?</h1>
        <PaymentPrompt key={`${created.order.id}-${created.order.total_cents}`} keyedCardConfig={keyedCardConfig} onAddItems={addMoreItems} onFinished={closePayment} onPayLater={() => closePayment()} order={created.order} />
        {created.fresh ? <p className="mt-2 border-t border-wayne-border pt-1.5 text-sm font-bold text-wayne-muted">Back (‹) changes this same order #{ticketNumber(created.order)}. Leaving this screen keeps it unpaid, like {created.delivery ? "Cash at the door" : "Pay later"}.</p> : null}
      </section>
    </FitToSpace>;
  }

  const summary = addTo
    ? editing
      ? { icon: "✏️", title: `Editing #${addTo.dailyNumber ?? addTo.orderNumber.replace(/^W0*/, "")}${addTo.customerName ? ` · ${addTo.customerName}` : ""}`, detail: `Tap an item to change it, − / + / ✕, or add items · same order; the kitchen gets a slip for the change${addTo.paid ? " · already paid: you take only what's added" : ""}` }
      : { icon: "➕", title: `Adding to #${addTo.dailyNumber ?? addTo.orderNumber.replace(/^W0*/, "")}${addTo.customerName ? ` · ${addTo.customerName}` : ""}`, detail: addTo.paid ? "Already paid — these items go on the same order; you take what's still owed next" : "Not paid yet — these items go on the same order" }
    : ticketSummary(draft, settings);
  if (draft.isTest) summary.title = `🧪 TEST · ${summary.title}`;
  const topBar = <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-wayne-border bg-white px-3 py-1.5">
    {paidFlash ? <button aria-live="polite" className={`basis-full rounded-xl px-3 py-2 text-left font-black ${paidFlash.includes("CHANGE DUE") ? "bg-wayne-ok text-white text-xl" : "bg-wayne-ok-soft text-wayne-ok"}`} onClick={() => setPaidFlash("")} type="button">✓ {paidFlash}</button> : null}
    {addTo ? <div className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl border-2 border-wayne-gold bg-wayne-gold/15 px-2 py-1">
      <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-xl bg-wayne-gold text-xl">{summary.icon}</span>
      <span className="min-w-0">
        <span className="block truncate text-base font-black">{summary.title}</span>
        <span className="block truncate text-sm font-bold text-wayne-muted">{summary.detail}</span>
      </span>
      <FulfillmentEditor orderId={addTo.orderId} onChanged={(changed) => {
        update({ fulfillment: changed.fulfillment_type, addTo: { ...addTo, fulfillment: changed.fulfillment_type, deliveryFeeCents: changed.delivery_fee_cents } });
        setReturnTo(current => current?.order.id === changed.order_id ? { ...current, delivery: changed.fulfillment_type === "delivery", order: { ...current.order, fulfillment_type: changed.fulfillment_type, total_cents: changed.total_cents, payment_status: changed.payment_status } } : current);
      }} />
      <button className="ml-auto min-h-11 shrink-0 rounded-lg border border-wayne-border bg-white px-3 text-sm font-bold" onClick={cancelAddition} type="button">{returnTo && returnTo.order.id === addTo.orderId ? "‹ Back to payment" : "Cancel"}</button>
    </div> : draft.started ? <button aria-label="Edit order details" className="flex min-h-11 min-w-0 max-w-full items-center gap-3 rounded-xl px-2 text-left hover:bg-wayne-cream" onClick={() => update({ started: false })} type="button">
      <span aria-hidden className={`grid size-10 shrink-0 place-items-center rounded-xl text-xl ${draft.source === "phone" ? "bg-wayne-green text-white" : "bg-wayne-cream"}`}>{summary.icon}</span>
      <span className="min-w-0">
        <span className="block truncate text-base font-black">{summary.title}</span>
        <span className="block truncate text-sm text-wayne-muted">{summary.detail}</span>
      </span>
      <span className="ml-2 shrink-0 rounded-lg border border-wayne-border px-3 py-1.5 text-sm font-bold">Edit</span>
    </button> : <p className="flex-1 text-sm font-black uppercase tracking-[0.12em] text-wayne-muted">{draft.cart.length ? "Editing order details" : "Starting a new order"}</p>}
    {remote.length ? <details className="relative"><summary className="flex min-h-11 cursor-pointer items-center rounded-full border border-dashed border-wayne-border-strong px-3 text-sm font-bold">Other registers ({remote.length})</summary><div className="absolute right-0 z-40 mt-1 grid w-80 gap-2 rounded-2xl border border-wayne-border bg-white p-3 shadow-xl">{remote.map((ticket) => <div className="rounded-xl border border-wayne-border p-2" key={ticket.id}><p className="text-sm font-bold">{ticket.label || "Ticket"}{ticket.item_count ? ` · ${ticket.item_count} item${ticket.item_count === 1 ? "" : "s"}` : ""}</p><p className="text-xs text-wayne-muted">{ticket.status === "held" ? "On hold" : "Open"} on {ticket.terminal || "another register"}{ticket.owner_name ? ` · ${ticket.owner_name}` : ""}</p><Button className="mt-2 w-full" onClick={() => void takeOver(ticket.id)} size="sm" variant="secondary">Take over here</Button></div>)}</div></details> : null}
    {held.length ? <div className="flex flex-wrap gap-1.5">{held.map((candidate) => <button className="min-h-11 rounded-full border border-wayne-border bg-wayne-cream px-3 text-sm font-bold" key={candidate.id} onClick={() => { orderActions.resume(candidate.id); setError(""); }} type="button">⟳ {draftLabel(candidate)}{candidate.cart.length ? ` · ${candidate.cart.length}` : ""} · sending</button>)}</div> : null}
    {/* Not held (owner, 2026-10-19): a new order closes this one out and frees its phone line; Bring back undoes a slip. */}
    {!addTo && draftHasWork(draft) ? <Button onClick={() => { closeOutUnsentTickets(); setError(""); setConfirmClear(false); }} size="sm" variant="secondary">＋ New order</Button> : null}
    {!addTo && !draftHasWork(draft) && lastClosed ? <Button onClick={() => { restoreLastClosed(); setError(""); }} size="sm" variant="secondary">↩ Bring back {draftLabel(lastClosed)} · {lastClosed.cart.length} item{lastClosed.cart.length === 1 ? "" : "s"}</Button> : null}
  </div>;

  if (!draft.started) return <div className="flex min-h-0 flex-1 flex-col">
    {topBar}
    <StartOrderCard draft={draft} key={`${draft.id}-${restores}`} onOpenPhone={fromCall ? onOpenPhone : undefined} settings={settings} />
  </div>;

  const itemCount = cart.reduce((sum, line) => sum + line.quantity, 0) + existingLines.filter((line) => !removedIds.has(line.id)).reduce((sum, line) => sum + existingQuantity(line), 0);
  const addToLabel = addTo ? `#${addTo.dailyNumber ?? addTo.orderNumber.replace(/^W0*/, "")}` : "";
  // One button from ticket to payment (owner, 2026-10-16): it sends the order and opens the payment screen.
  const submitLabel = submitting ? (editing ? "Saving…" : addTo ? "Adding…" : "Sending…")
    : editing ? `Save changes to ${addToLabel}`
    : addTo ? `Add to ${addToLabel} · take payment`
    : draft.submitPending ? "Try sending now"
    : `${draft.isTest ? "TEST · " : ""}Take payment · ${formatCents(previewTotal)}`;
  // Specials (owner, 2026-10-19): only under the Specials button — never in their
  // category — and only for walk-ins, pickups and phone pickups (not deliveries).
  const specials = visibleMenu.flatMap((category) => category.items.filter((item) => specialAvailable(item, ticketIsDelivery)));
  const specialsAllowed = menu.some((category) => category.items.some((item) => specialAvailable(item, ticketIsDelivery)));
  const regularMenu = visibleMenu.map((category) => ({ ...category, items: category.items.filter((item) => !isSpecialItem(item)) })).filter((category) => category.items.length);
  const selectedCategory = categoryId === SPECIALS && !specialsAllowed ? null : categoryId;
  const shownItems = itemSearch.trim() ? [...specials, ...regularMenu.flatMap((category) => category.items)]
    : selectedCategory === SPECIALS ? specials
    : regularMenu.filter((category) => category.id === (selectedCategory ?? regularMenu[0]?.id)).flatMap((category) => category.items);
  const discount: AppliedDiscount | null = draft.manualType ? { type: draft.manualType, value: draft.manualValue, reason: draft.manualReason, presetId: draft.presetDiscountId } : null;

  return <div className="flex min-h-0 flex-1 flex-col">
    <main className="grid flex-1 grid-cols-1 md:min-h-0 md:grid-cols-[1fr_20rem] lg:grid-cols-[1fr_22rem] 2xl:grid-cols-[1fr_26rem]">
      {/* Order bar over the menu only, so the ticket gets the whole height on the right (owner, 2026-10-16). */}
      <div className="flex min-w-0 flex-col md:min-h-0">
      {topBar}
      <section aria-label="Menu" className="flex min-w-0 flex-1 flex-col gap-2 p-2 md:min-h-0">
        {/*
          Categories as an even grid across the whole width (search takes the last two cells), so the items below get all the height that's left.
          Compact (owner, 2026-10-20: "the main sections … smaller above so they don't take up so much space"): short buttons, small type, more per row.
        */}
        <div className="grid shrink-0 gap-1" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(5rem, 1fr))" }}>
          {specialsAllowed ? <button aria-pressed={!itemSearch.trim() && selectedCategory === SPECIALS} className={`flex min-h-11 items-center justify-center rounded-lg px-1.5 py-0.5 text-center text-[0.8rem] font-black leading-[1.1] transition active:scale-95 ${!itemSearch.trim() && selectedCategory === SPECIALS ? "bg-wayne-red text-white shadow-md" : "border-2 border-wayne-gold bg-wayne-gold/25 text-wayne-ink shadow-sm"}`} onClick={() => { setCategoryId(SPECIALS); setItemSearch(""); }} type="button">⭐ Specials</button> : null}
          {regularMenu.map((category) => {
            const selected = !itemSearch.trim() && selectedCategory !== SPECIALS && category.id === (selectedCategory ?? regularMenu[0]?.id);
            const color = safeColor(category.pos_color);
            return <button aria-pressed={selected} className={`flex min-h-11 items-center justify-center rounded-lg px-1.5 py-0.5 text-center text-[0.8rem] font-black leading-[1.1] transition active:scale-95 ${selected ? "bg-wayne-green text-white shadow-md" : "border border-wayne-border bg-white text-wayne-ink shadow-sm hover:bg-wayne-cream"}`} key={category.id} onClick={() => { setCategoryId(category.id); setItemSearch(""); }} style={color ? (selected ? { backgroundColor: color, color: readableText(color) } : { borderColor: color, borderLeftWidth: 5, backgroundColor: `${color}1f` }) : undefined} type="button">{category.name}</button>;
          })}
          <button className="flex min-h-11 items-center justify-center rounded-lg border-2 border-dashed border-wayne-green bg-white px-1.5 text-center text-[0.8rem] font-black leading-[1.1] text-wayne-green active:scale-95" onClick={() => setOpenItem("new")} type="button">＋ Open item</button>
          {!addTo ? <button aria-pressed={Boolean(discount)} className={`flex min-h-11 items-center justify-center rounded-lg border-2 border-dashed px-1.5 text-center text-[0.8rem] font-black leading-[1.1] active:scale-95 ${discount ? "border-wayne-red bg-wayne-red text-white" : "border-wayne-red bg-white text-wayne-red"}`} onClick={() => setDiscountOpen(true)} type="button">{discount ? "✓ Discount" : "－ Discount"}</button> : null}
          <input aria-label="Search menu" className="col-span-2 min-h-9 min-w-0 rounded-lg border border-wayne-border bg-white px-3 text-sm" onChange={(event) => setItemSearch(event.target.value)} placeholder="🔍  Search" type="search" value={itemSearch} />
        </div>
        {shownItems.length ? <FitGrid className="flex-1" count={shownItems.length} fallbackClassName="grid grid-cols-3 content-start gap-1.5 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6" gap={6} key={itemSearch.trim() ? "search" : (selectedCategory ?? regularMenu[0]?.id ?? "")} label="Menu items" minHeight={50} minWidth={100} ratio={1.5}>{(cellHeight) => {
          // Smaller tiles allowed (owner, 2026-10-20: Appetizers "hard to select" — they didn't fit, so the
          // screen fell back to a scrolling list of tall tiles showing 4 at a time).  Now a whole category fits
          // on the Elo, and the name's type is sized to the tile so the full name (up to 3 lines) and the price
          // always show.  Only a category too big even for that scrolls, as compact tiles.
          const roomy = cellHeight !== null && cellHeight >= 100;
          const pad = roomy ? 16 : 12;
          const priceHeight = roomy ? 26 : 16;
          const lines: 2 | 3 = cellHeight === null || cellHeight >= 66 ? 3 : 2;
          // Start as big as two lines allow; FitName steps a long name down until it and the price fit.
          const nameSize = cellHeight === null ? 15 : Math.max(12, Math.min(18, Math.floor((cellHeight - pad - priceHeight - 2) / (2 * 1.15))));
          return <ReorderTiles enabled={!itemSearch.trim()} label="items" scope={`items:${selectedCategory ?? regularMenu[0]?.id ?? "all"}`}>{shownItems.map((item) => {
            // The item's colour, else its category's (Admin → Menu → colour), so groups are easy to spot (owner, 2026-10-19).
            const color = safeColor(item.pos_color);
            const comingSoon = isComingSoonItem(item) && menu.some((category) => isLimitedTimeCategory(category) && category.items.some((candidate) => candidate.id === item.id));
            return <button className={`flex min-w-0 flex-col overflow-hidden rounded-xl border border-wayne-border bg-white text-left shadow-sm transition active:scale-95 disabled:opacity-50 ${cellHeight === null ? "min-h-16 px-2 py-1.5" : roomy ? "px-3 py-2" : "px-2 py-1.5"}`} disabled={item.sold_out} key={item.id} onClick={() => tapMenuItem(item)} style={color ? { borderColor: color, borderLeftWidth: 6, backgroundColor: `${color}26` } : undefined} type="button"><FitName lines={lines} size={nameSize} text={`${item.special ? "⭐ " : ""}${item.name}`} />{item.special && item.special_note && roomy ? <span className="line-clamp-1 text-xs font-bold text-wayne-muted">{item.special_note}</span> : null}<span className={`mt-auto font-black text-wayne-red ${roomy ? "pt-1 text-base" : "text-xs"}`}>{comingSoon ? "Coming soon" : item.variants.length > 1 ? `From ${formatCents(Math.min(...item.variants.map((variant) => variant.price_cents)))}` : formatCents(item.variants[0]?.price_cents ?? item.base_price_cents)}{item.sold_out && !comingSoon ? <span className="ml-1 text-wayne-ink">· Sold out</span> : null}</span></button>;
          })}</ReorderTiles>;
        }}</FitGrid> : <p className="rounded-xl bg-white p-6 text-center text-wayne-muted">{itemSearch.trim() ? `Nothing on the menu matches “${itemSearch}”.` : selectedCategory === SPECIALS ? "No active specials. Create specials and set their prices in Admin → Menu → Specials." : "Nothing in this category."}</p>}
      </section>
      </div>
      <aside aria-label="Current ticket" className="flex flex-col border-t border-wayne-border bg-white md:min-h-0 md:border-l md:border-t-0">
        <div className="flex shrink-0 items-center justify-between px-3 pt-1.5"><h2 className="text-lg font-black">Ticket{itemCount ? ` · ${itemCount} item${itemCount === 1 ? "" : "s"}` : ""}</h2><button className="min-h-10 px-2 text-sm font-bold text-wayne-red underline" onBlur={() => setConfirmClear(false)} onClick={clearTicket} type="button">{confirmClear ? "Tap again to clear" : "Clear"}</button></div>
        {/* One compact row per item so a whole order fits without scrolling; tap a row for −/+/Edit/Remove (owner, 2026-10-16). */}
        {/* Keep ticket controls at their full touch size as the order grows; scroll the list instead of shrinking the tap targets. */}
        <FitToSpace className="flex-1 px-1.5" label="Ticket items" min={1} scrollRef={ticketListRef}>{existingLines.length ? <ul aria-label="Items already on the order" className="divide-y divide-wayne-border">{existingLines.map((line) => removedIds.has(line.id)
          ? <li className="flex items-center gap-2 py-1 text-wayne-muted" key={line.id}><span className="min-w-0 flex-1 truncate line-through">{line.quantity}× {line.variant ? `${line.variant} ` : ""}{line.name}</span><button className="min-h-10 rounded-lg border border-wayne-border px-3 text-sm font-bold text-wayne-ink" onClick={() => update((current) => ({ addTo: current.addTo ? { ...current.addTo, removed: current.addTo.removed.filter((id) => id !== line.id) } : null }))} type="button">Put back</button></li>
          : <TicketLine cents={line.unitCents * existingQuantity(line)} detail={line.variant ?? ""} key={line.id} modifiers={line.modifiers.map((label) => ({ kind: /^NO /i.test(label) ? "removed" : "added", label }))} note={line.instructions}
            onEdit={() => { if (!line.line) { setError(`${line.name} is no longer on the menu: use − / + or ✕ on it.`); return; } setReplacing(line.id); const ringUp = { ...line.line, quantity: existingQuantity(line) }; if (line.line.open_item) setOpenItem(ringUp); else { const item = findMenuItem(menu, line.line.menu_item_id); if (item) { setEditingLine(ringUp); setSelectedItem(item); } } }}
            onQuantity={(quantity) => update((current) => current.addTo ? { addTo: quantity < 1 ? { ...current.addTo, removed: [...current.addTo.removed, line.id] } : { ...current.addTo, quantities: { ...current.addTo.quantities, [line.id]: Math.min(20, quantity) } } } : {})}
            onRemove={() => update((current) => ({ addTo: current.addTo ? { ...current.addTo, removed: [...current.addTo.removed, line.id] } : null }))}
            quantity={existingQuantity(line)} title={line.name} />)}</ul> : null}
          {existingLines.length && cart.length ? <p className="px-1.5 pt-1.5 text-xs font-black uppercase tracking-[0.14em] text-wayne-muted">Added now</p> : null}
          {cart.length ? <ul className="divide-y divide-wayne-border">{cart.map((line) => {
          const item = findMenuItem(menu, line.menu_item_id);
          const variant = item?.variants.find((candidate) => candidate.id === line.variant_id);
          return <TicketLine cents={cartLineUnitCents(menu, line) * line.quantity} detail={line.open_item ? "Open item" : variant?.name ?? ""} key={line.line_id} modifiers={describeLineModifiers(item, line)} note={line.special_instructions} onEdit={() => { if (line.open_item) setOpenItem(line); else if (item) { setEditingLine(line); setSelectedItem(item); } }} onQuantity={(quantity) => setCart(updateQuantity(cart, line.line_id, quantity))} onRemove={() => { setCart(cart.filter((candidate) => candidate.line_id !== line.line_id)); }} quantity={line.quantity} title={line.open_item ? line.open_item.name : item ? `${isSpecialItem(item) ? "⭐ " : ""}${item.name}` : "Item no longer on the menu"} />;
        })}</ul> : existingLines.length ? null : <p className="m-1.5 rounded-xl bg-wayne-cream p-5 text-center text-wayne-muted">Tap a menu item to add it.</p>}</FitToSpace>
        <div className="shrink-0 border-t border-wayne-border px-3 pb-3 pt-2">
          {addTo ? <details className="rounded-xl border border-wayne-border px-2 py-1"><summary className="min-h-9 cursor-pointer content-center text-sm font-bold">Note for the kitchen{draft.orderNote ? " •" : ""}</summary><textarea aria-label="Note for the kitchen" className="mb-1 mt-1 w-full rounded-lg border border-wayne-border p-2" maxLength={500} onChange={(e) => update({ orderNote: e.target.value })} rows={2} value={draft.orderNote} /></details> : (
            <>
              <details className="rounded-xl border border-wayne-border px-2 py-1">
                <summary className="min-h-9 cursor-pointer content-center text-sm font-bold">Notes &amp; payment{draft.orderNote ? " •" : ""}</summary>
                <label className="mt-2 grid gap-2 text-sm font-bold">Order notes<textarea className="rounded-lg border border-wayne-border p-2 font-normal" maxLength={1500} onChange={(e) => update({ orderNote: e.target.value })} rows={2} value={draft.orderNote} /></label>
                <label className="mt-2 block text-sm font-bold">Payment<select className="mt-1 min-h-11 w-full rounded-lg border bg-white px-2 font-normal" onChange={(e) => update({ paymentMethod: e.target.value as "test_manual" | "cash" })} value={draft.paymentMethod}><option value="test_manual">Normal (pay in Payments)</option><option value="cash">Cash (unpaid)</option></select></label>
              </details>
              <label className="mt-2 flex items-center gap-2 text-sm font-bold">
                Promotion code
                <input
                  autoCapitalize="characters"
                  autoComplete="off"
                  className="min-h-11 min-w-0 flex-1 rounded-lg border border-wayne-border px-2 font-normal uppercase disabled:bg-wayne-cream"
                  disabled={Boolean(draft.manualType) || submitting}
                  maxLength={40}
                  onChange={(e) => update({ promoCode: e.target.value })}
                  spellCheck={false}
                  value={draft.promoCode}
                />
              </label>
              {draft.manualType ? <p className="mt-1 text-xs font-bold text-wayne-muted">Remove the ticket discount to use a promotion code.</p> : null}
            </>
          )}
          {discount ? <div className="mt-2 flex items-center gap-2 rounded-xl bg-wayne-red-soft px-2 py-1 text-sm font-bold text-wayne-red"><button className="min-h-9 min-w-0 flex-1 truncate text-left" onClick={() => setDiscountOpen(true)} type="button">Discount · {discount.reason || "Discount"} · {discount.type === "percent" ? `${discount.value}% off` : `$${discount.value} off`}</button><button aria-label="Remove the discount" className="grid size-9 place-items-center rounded-lg text-lg font-black hover:bg-white" onClick={() => update({ manualType: "", manualValue: "", manualReason: "", presetDiscountId: "" })} type="button">✕</button></div> : null}
          <div className="mt-2 flex flex-wrap justify-between gap-x-3 text-sm text-wayne-muted"><span>Subtotal {formatCents(ticketSubtotal)}</span>{previewDiscount || editDiscount ? <span>Discount −{formatCents(previewDiscount + editDiscount)}</span> : null}{deliveryFee + editFee ? <span>Delivery {formatCents(deliveryFee + editFee)}</span> : null}{editing && addTo!.tipCents ? <span>Tip {formatCents(addTo!.tipCents)}</span> : null}<span>Tax {formatCents(tax)}</span></div>
          <div className="mt-0.5 flex items-baseline justify-between text-2xl font-black"><span>{editing ? "New total" : addTo ? "Adding" : draft.promoCode.trim() ? "Before promo" : "Total"}</span><span>{formatCents(previewTotal)}</span></div>
          {draft.submitPending ? <p aria-live="polite" className="mt-2 rounded-xl bg-wayne-warn-soft p-2 text-sm font-bold">Not sent yet — waiting for the connection. It sends by itself; pressing the button again is safe.</p> : null}
          {error && !draft.submitPending ? <p aria-live="polite" className="mt-2 rounded-xl bg-wayne-alert-soft p-2 text-sm font-bold text-wayne-alert">{error}</p> : null}
          <Button className="mt-2 min-h-14 w-full text-lg" disabled={submitting || (editing ? !editChanged : !cart.length)} onClick={submitOrder}>{submitLabel}</Button>
        </div>
      </aside>
    </main>
    {discountOpen ? <DiscountDialog canManageDiscount={canManageDiscount} current={discount} onApply={(next) => { update({ manualType: next.type, manualValue: next.value, manualReason: next.reason, presetDiscountId: next.presetId, promoCode: "" }); setDiscountOpen(false); setError(""); }} onClose={() => setDiscountOpen(false)} onRemove={() => { update({ manualType: "", manualValue: "", manualReason: "", presetDiscountId: "" }); setDiscountOpen(false); }} subtotalCents={subtotal} /> : null}
    {openItem ? <OpenItemDialog initialLine={openItem === "new" ? null : openItem} onAdd={(line) => { if (replacing) replaceOriginal(replacing, line); else setCart(openItem === "new" ? [...cart, line] : cart.map((candidate) => candidate.line_id === line.line_id ? line : candidate)); setOpenItem(null); setReplacing(null); }} onClose={() => { setOpenItem(null); setReplacing(null); }} /> : null}
    {selectedItem ? <PosItemDialog initialLine={editingLine} item={selectedItem} onAdd={(line) => { if (replacing) replaceOriginal(replacing, line); else setCart(editingLine ? cart.map((candidate) => candidate.line_id === editingLine.line_id ? line : candidate) : [...cart, line]); setEditingLine(null); setSelectedItem(null); setReplacing(null); }} onClose={() => { setEditingLine(null); setSelectedItem(null); setReplacing(null); }} /> : null}
  </div>;
}

function draftHasWork(draft: PosDraft) {
  return draft.cart.length > 0 || draft.source === "phone" || Boolean(draft.customer || draft.firstName || draft.orderNote || draft.promoCode.trim()) || draftHasTypedAddress(draft);
}


/** One line saying what this ticket is, for the bar above the menu. */
function ticketSummary(draft: PosDraft, settings: StoreSettings) {
  const who = `${draft.firstName} ${draft.lastName}`.trim();
  const how = draft.source === "phone" ? `Phone${draft.phoneLine ? ` · Line ${draft.phoneLine}` : ""}` : "In store";
  if (draft.customerMode === "walk_in") {
    return { icon: "🚶", title: `${draft.source === "phone" ? "Pickup (no profile)" : "Walk-in"}${who ? ` · ${who}` : ""}`, detail: `${how}${draft.phone && draft.source === "phone" ? ` · ${formatPhone(draft.phone)}` : ""} · tap to change` };
  }
  const phone = draft.phone ? formatPhone(draft.phone) : "";
  if (draft.fulfillment === "delivery") {
    const saved = draft.customer?.addresses.find((address) => address.id === draft.addressId);
    const address = saved ? `${saved.address1}${saved.address2 ? `, ${saved.address2}` : ""}, ${saved.city}` : [draft.address.address1, draft.address.address2, draft.address.city].filter(Boolean).join(", ");
    return { icon: "🚗", title: `Delivery · ${who || "Customer"}`, detail: [phone, address, `+${formatCents(settings.delivery_fee_cents)} delivery`].filter(Boolean).join(" · ") };
  }
  return { icon: "🛍️", title: `Pickup · ${who || "Customer"}`, detail: [phone, how].filter(Boolean).join(" · ") };
}

/**
 * An item's name on its menu tile: starts at the size that suits the tile's
 * height and steps down only as far as it must for the whole name (2-3 lines)
 * and the price to show (owner, 2026-10-20 — long names were cut off).
 */
function FitName({ text, size, lines }: { text: string; size: number; lines: 2 | 3 }) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const tile = element.parentElement;
    const overflowing = () => element.scrollHeight > element.clientHeight + 1 || Boolean(tile && tile.scrollHeight > tile.clientHeight + 1);
    const fit = () => {
      let next = size;
      element.style.fontSize = `${next}px`;
      while (next > 11 && overflowing()) {
        next -= 1;
        element.style.fontSize = `${next}px`;
      }
    };
    fit();
    // Tiles change shape when the orders panel folds or the window resizes: fit again.
    if (!tile || typeof ResizeObserver === "undefined") return;
    let last = `${tile.clientWidth}x${tile.clientHeight}`;
    const observer = new ResizeObserver(() => {
      const now = `${tile.clientWidth}x${tile.clientHeight}`;
      if (now !== last) { last = now; fit(); }
    });
    observer.observe(tile);
    return () => observer.disconnect();
  }, [text, size, lines]);
  return <strong className={`shrink-0 ${lines === 3 ? "line-clamp-3" : "line-clamp-2"}`} ref={ref} style={{ fontSize: size, lineHeight: 1.15 }}>{text}</strong>;
}

/** One item = one short row: − qty + · name (tap to edit) · price · ✕, so a whole order fits (owner, 2026-10-16). */
function TicketLine({ title, detail, modifiers, note, cents, quantity, onQuantity, onEdit, onRemove }: { title: string; detail: string; modifiers: { kind: string; label: string }[]; note: string; cents: number; quantity: number; onQuantity: (quantity: number) => void; onEdit: () => void; onRemove: () => void }) {
  return <li className="flex items-center gap-1 py-1">
    <button aria-label="Decrease item" className="grid h-11 w-11 shrink-0 place-items-center rounded-lg border border-wayne-border bg-white text-lg font-black" onClick={() => onQuantity(quantity - 1)} type="button">−</button>
    <span className="w-6 shrink-0 text-center font-black">{quantity}</span>
    <button aria-label="Increase item" className="grid h-11 w-11 shrink-0 place-items-center rounded-lg border border-wayne-border bg-white text-lg font-black" onClick={() => onQuantity(quantity + 1)} type="button">+</button>
    <button aria-label={`Edit ${title}`} className="min-h-11 min-w-0 flex-1 rounded-lg px-1.5 text-left leading-tight hover:bg-wayne-cream" onClick={onEdit} type="button">
      <span className="font-bold">{title}</span>{detail ? <span className="text-sm text-wayne-muted"> · {detail}</span> : null}
      {modifiers.length ? <span className="mt-0.5 flex flex-wrap gap-0.5 text-xs">{modifiers.map((entry) => <span className={`rounded px-1 font-bold ${entry.kind === "removed" ? "bg-wayne-red-soft text-wayne-red" : "bg-wayne-ok-soft text-wayne-ok"}`} key={entry.label}>{entry.label}</span>)}</span> : null}
      {note ? <span className="block text-xs italic">Note: {note}</span> : null}
    </button>
    <span className="shrink-0 text-sm font-black">{formatCents(cents)}</span>
    <button aria-label={`Remove ${title}`} className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-lg font-black text-wayne-red hover:bg-wayne-red-soft" onClick={onRemove} type="button">✕</button>
  </li>;
}
function updateQuantity(cart: CartLine[], lineId: string, quantity: number) { return quantity < 1 ? cart.filter((line) => line.line_id !== lineId) : cart.map((line) => line.line_id === lineId ? { ...line, quantity: Math.min(20, quantity) } : line); }

/** The Specials button's id in the category row. */
const SPECIALS = "__specials__";
const SPECIAL_UNAVAILABLE = "A special on this ticket is unavailable for this order type. Remove it or change the order type.";

function specialAvailable(item: Pick<MenuItem, "special" | "special_pickup" | "special_delivery">, delivery: boolean) {
  return Boolean(item.special && (delivery ? item.special_delivery : item.special_pickup ?? true));
}

/** A special (running or ended) only ever shows under the Specials button. */
function isSpecialItem(item: { special?: boolean; special_item?: boolean }) {
  return Boolean(item.special_item ?? item.special);
}

/** Only a #rrggbb colour from Admin is ever put in a style. */
function safeColor(value: string | null | undefined) {
  return value && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
}

/** White or dark text, whichever reads on that colour. */
function readableText(hex: string) {
  const [r, g, b] = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
  return (0.299 * r! + 0.587 * g! + 0.114 * b!) > 160 ? "#1f1a17" : "#ffffff";
}
