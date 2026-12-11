"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useVisiblePolling } from "@/components/ops/use-visible-polling";
import { cashoutSummary, maxTipCents, paidByLabel, posCashoutResultSchema, posDeliveryBoardSchema, tipAllowed, type PosDeliveryBoard, type PosDeliveryOrder } from "@/lib/delivery/pos-board";
import { printDriverTipsSlip } from "@/lib/delivery/print-driver-tips";
import { formatCents } from "@/lib/menu/schemas";
import { ticketNumber } from "@/lib/orders/ticket-number";
import { logDevice } from "@/lib/pos/device-log";
import { clearTipDrafts, loadTipDrafts, refreshTipDrafts, setTipDraft, syncTipDrafts, useTipDrafts } from "@/stores/tip-drafts";

/**
 * One close out does it all (owner, 2026-12-11).
 *
 * At night Ehab used to go to Deliveries, send every delivery out with the
 * driver, type each slip's tip and cash the driver out — and only then close
 * out the store. Close out now lists every delivery still open with its tip
 * box (the same saved boxes as Deliveries, so a tip typed there shows here and
 * the other way round). "Close out the day" then, in order:
 *
 *   1. sends any delivery not on a driver's list out with the chosen driver
 *   2. cashes each driver out through the same cash-out as Deliveries
 *      (tips go on the Payarc cards, the driver is paid, his tips slip prints)
 *   3. closes out the store
 *
 * so every delivery tip is on its card before Payarc's cut-off and the whole
 * day settles together. Nothing new touches money: steps 1 and 2 are the
 * existing Deliveries requests, unchanged.
 */

type Row = { order: PosDeliveryOrder; driverId: string | null };

/** "3.50" → 350; blank → 0; anything else → null (same as Deliveries). */
function dollarsToCents(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, "");
  if (!cleaned) return 0;
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return null;
  return Math.round(Number(cleaned) * 100);
}

async function readError(response: Response, fallback: string) {
  const body: unknown = await response.json().catch(() => null);
  return body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : fallback;
}

async function readBoard(): Promise<PosDeliveryBoard> {
  const response = await fetch("/api/pos/delivery", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(await readError(response, "Deliveries could not be loaded."));
  const parsed = posDeliveryBoardSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error("Deliveries could not be read.");
  return parsed.data;
}

export type CloseoutDeliveries = ReturnType<typeof useCloseoutDeliveries>;

export function useCloseoutDeliveries({ storeName, timeZone, enabled }: { storeName: string; timeZone: string; enabled: boolean }) {
  const [board, setBoard] = useState<PosDeliveryBoard | null>(null);
  const [error, setError] = useState("");
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const { drafts } = useTipDrafts();

  const load = useCallback(async () => {
    if (!enabled) return null;
    void refreshTipDrafts();
    try {
      const fresh = await readBoard();
      setBoard(fresh); setError("");
      return fresh;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Deliveries could not be loaded.");
      return null;
    }
  }, [enabled]);

  useEffect(() => { loadTipDrafts(); }, []);
  // Same refresh as Deliveries: while Close out is on screen, and again on reconnect.
  const poll = useCallback(async () => { await load(); }, [load]);
  useVisiblePolling(poll, 60_000);

  const drivers = useMemo(() => [...(board?.drivers ?? [])].sort((a, b) => Number(b.clocked_in) - Number(a.clocked_in) || a.name.localeCompare(b.name)), [board]);
  // One driver on shift (or only one driver at all): every waiting delivery goes with him unless changed.
  const defaultDriver = useMemo(() => {
    const onShift = drivers.filter((driver) => driver.clocked_in);
    if (onShift.length === 1) return onShift[0]!.driver_id;
    if (!onShift.length && drivers.length === 1) return drivers[0]!.driver_id;
    return null;
  }, [drivers]);

  const rows: Row[] = useMemo(() => !enabled ? [] : [
    ...(board?.waiting ?? []).map((order) => ({ order, driverId: chosen[order.order_id] ?? defaultDriver })),
    ...drivers.flatMap((driver) => driver.orders.map((order) => ({ order, driverId: driver.driver_id }))),
  ], [enabled, board, chosen, defaultDriver, drivers]);

  const raw = (orderId: string) => drafts[orderId]?.raw ?? "";
  /** Cash the drivers will hand in at these cash-outs (cash orders − card tips paid from the drawer). */
  const pendingHandIn = useMemo(() => {
    const typed: Record<string, number> = {};
    for (const row of rows) typed[row.order.order_id] = dollarsToCents((drafts[row.order.order_id]?.raw ?? "").trim()) ?? 0;
    return cashoutSummary(rows.map((row) => row.order), typed).handIn;
  }, [rows, drafts]);
  const needsTip = (order: PosDeliveryOrder) => tipAllowed(order) && maxTipCents(order) > 0;

  /** What is still missing before Close out can cash the drivers out, in plain words. */
  function missing(): string {
    for (const row of rows) {
      if (!row.driverId) return `Pick the driver for delivery #${ticketNumber(row.order)}.`;
      if (!needsTip(row.order)) continue;
      const typed = raw(row.order.order_id).trim();
      const cents = typed ? dollarsToCents(typed) : null;
      if (cents === null) return `Enter the tip or tap No tip for delivery #${ticketNumber(row.order)}.`;
      if (cents > maxTipCents(row.order)) return `The tip for delivery #${ticketNumber(row.order)} is too big.`;
    }
    return "";
  }

  /**
   * Steps 1 and 2 above. Resolves ok only when every open delivery was cashed
   * out; stops at the first refusal so nothing is closed out half done.
   */
  async function finish(onProgress: (text: string) => void): Promise<{ ok: boolean; message: string }> {
    if (!rows.length) return { ok: true, message: "" };
    const problem = missing();
    if (problem) return { ok: false, message: problem };
    // Whatever was typed is saved first, so nothing is lost if this is interrupted.
    await syncTipDrafts();
    const tipCents = (order: PosDeliveryOrder) => Math.min(dollarsToCents(raw(order.order_id).trim()) ?? 0, maxTipCents(order));
    const notes: string[] = [];
    try {
      for (const row of rows.filter((candidate) => (board?.waiting ?? []).some((order) => order.order_id === candidate.order.order_id))) {
        onProgress(`Sending delivery #${ticketNumber(row.order)} out with the driver…`);
        const response = await fetch("/api/pos/delivery", {
          method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal: AbortSignal.timeout(12_000),
          body: JSON.stringify({ action: "send_out", order_id: row.order.order_id, driver_id: row.driverId }),
        });
        if (!response.ok) throw new Error(`Delivery #${ticketNumber(row.order)}: ${await readError(response, "it could not be sent out with the driver.")}`);
      }
      const fresh = await readBoard();
      setBoard(fresh);
      for (const driver of fresh.drivers.filter((candidate) => candidate.orders.length)) {
        onProgress(`Cashing out ${driver.name}…`);
        const response = await fetch("/api/pos/delivery/cashout", {
          method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal: AbortSignal.timeout(60_000),
          body: JSON.stringify({ driver_id: driver.driver_id, tips: driver.orders.filter(tipAllowed).map((order) => ({ order_id: order.order_id, tip_cents: tipCents(order) })), note: "Cashed out at store close out" }),
        });
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok) throw new Error(`${driver.name}: ${body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : "the cash-out could not be saved."}`);
        const done = body && typeof body === "object" && "cashed_out_order_ids" in body && Array.isArray((body as { cashed_out_order_ids: unknown }).cashed_out_order_ids)
          ? (body as { cashed_out_order_ids: string[] }).cashed_out_order_ids : [];
        clearTipDrafts(done);
        const parsed = posCashoutResultSchema.safeParse(body);
        if (parsed.success) notes.push(await printDriverTipsSlip({ storeName, timeZone, driverId: driver.driver_id, driverName: parsed.data.driver_name, cashout: parsed.data }));
        const problems = body && typeof body === "object" && "problems" in body && Array.isArray((body as { problems: unknown }).problems) ? (body as { problems: string[] }).problems : [];
        // A card the cash-out had to leave on the run (Payarc did not confirm its tip): stop before closing out.
        if (problems.length) throw new Error(`${driver.name} was cashed out, but: ${problems.join(" ")}`);
      }
      await load();
      return { ok: true, message: notes.filter(Boolean).join(" ") };
    } catch (cause) {
      await load();
      const message = cause instanceof Error ? cause.message : "The deliveries could not be finished.";
      logDevice("pos.closeout_deliveries_failed", message, { screen: "closeout" });
      return { ok: false, message };
    }
  }

  return { board, error, rows, drivers, raw, needsTip, missing, finish, reload: load, pendingHandIn,
    chooseDriver: (orderId: string, driverId: string) => setChosen((current) => ({ ...current, [orderId]: driverId })) };
}

/** The open deliveries with their tip boxes, at the top of Close out. */
export function CloseoutDeliveriesPanel({ deliveries, busy }: { deliveries: CloseoutDeliveries; busy: boolean }) {
  const { rows, drivers, error, raw, needsTip } = deliveries;
  if (error) return <p className="rounded-xl bg-wayne-warn-soft p-3 text-sm font-bold">{error} <button className="underline" onClick={() => void deliveries.reload()} type="button">Try again</button></p>;
  if (!rows.length) return null;
  return <section className="rounded-3xl border-2 border-wayne-gold bg-white p-4 shadow-sm">
    <h2 className="text-lg font-black">🚗 Delivery tips — finished by Close out</h2>
    <p className="text-sm font-bold text-wayne-muted">Type each slip’s tip. Close out the day sends these out with the driver, puts the tips on the cards, cashes the driver out (tips slip prints) and closes out the store — all in one press.</p>
    <ul className="mt-3 grid gap-2">
      {rows.map(({ order, driverId }) => {
        const typed = raw(order.order_id);
        const cents = typed.trim() ? dollarsToCents(typed) : null;
        const waiting = !drivers.some((driver) => driver.orders.some((candidate) => candidate.order_id === order.order_id));
        return <li className="grid gap-2 rounded-2xl bg-wayne-cream p-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center" key={order.order_id}>
          <div className="min-w-0">
            <p className="font-black">#{ticketNumber(order)} {order.customer_name} · {formatCents(order.total_cents)}</p>
            <p className="truncate text-sm text-wayne-muted">{paidByLabel(order)}{order.address ? ` · ${order.address}` : ""}</p>
          </div>
          {waiting ? <label className="grid gap-1 text-xs font-bold">Driver
            <select aria-label={`Driver for delivery #${ticketNumber(order)}`} className="min-h-11 rounded-lg border border-wayne-border bg-white px-2 text-base font-bold" disabled={busy || !drivers.length}
              onChange={(event) => deliveries.chooseDriver(order.order_id, event.target.value)} value={driverId ?? ""}>
              <option disabled value="">{drivers.length ? "Pick driver" : "No drivers set up"}</option>
              {drivers.map((driver) => <option key={driver.driver_id} value={driver.driver_id}>{driver.name}{driver.clocked_in ? " (on shift)" : ""}</option>)}
            </select>
          </label> : <p className="text-sm font-bold">{drivers.find((driver) => driver.driver_id === driverId)?.name ?? ""}</p>}
          {needsTip(order) ? <div className="text-right">
            <input aria-label={`Tip for delivery #${ticketNumber(order)}`} className={`min-h-11 w-28 rounded-lg border px-2 text-right text-lg font-bold ${cents === null && typed.trim() ? "border-wayne-alert" : "border-wayne-border"}`}
              disabled={busy} inputMode="decimal" onChange={(event) => setTipDraft(order.order_id, event.target.value, dollarsToCents(event.target.value) ?? 0, "delivery")} placeholder="Tip 0.00" value={typed} />
            {!typed.trim() ? <button className="mt-1 block min-h-9 w-full text-right text-xs font-bold underline" disabled={busy} onClick={() => setTipDraft(order.order_id, "0.00", 0, "delivery")} type="button">No tip</button> : null}
          </div> : <p className="text-sm text-wayne-muted">No tip box</p>}
        </li>;
      })}
    </ul>
  </section>;
}
