"use client";

import type { SupabaseClient } from "@supabase/supabase-js";
import { PrinterDrawerProvider } from "@/hardware/drawer/provider";
import { fetchPrintDocument, type PrinterConfig, type PrinterProvider } from "@/hardware/printers/provider";
import type { PrinterAdapter } from "@/lib/printing/adapter";
import { createKitchenStationAdapter, createOnlineOrderStationAdapter, createStationRepository } from "@/lib/printing/station";
import { createSupabasePrintQueueRepository } from "@/lib/printing/supabase-repository";
import { PRINT_STATION_WAKE_EVENT } from "@/lib/printing/release-print";
import { processNextPrintJob } from "@/lib/printing/worker";
import { createStore, useStore } from "./create-store";
import { getDeviceId } from "./draft-sync";
import { workspaceRealtimeFilter } from "@/lib/tenancy/client-scope";

/**
 * PRINT STATION (Phase 7).  Exactly one register — the Android app at the
 * counter, next to both printers' network — is switched to "Print station".
 * It prints, as they arrive:
 *   • a kitchen ticket for every order, on the kitchen printer (TM-U220B)
 *   • an order slip + tip & signature slip for every online order, the
 *     receipt for every register/phone delivery order, and any receipt a
 *     register asks for, on the receipt printer (TM-T20III)
 *   • opens the cash drawer (on the TM-T20III's DK port) for every payment
 *     taken at the store, whichever register or phone took it
 *
 * Local payment and release actions wake it immediately. Realtime covers
 * other devices, with a faster fallback while Realtime is disconnected.  Several registers switched on by mistake can't double
 * print: the database hands each job to one of them only (row lock + lease).
 */

const STATION_KEY = "wayne.pos.printStation";
const POLL_MS = 60_000;
const DISCONNECTED_POLL_MS = 10_000;
const FIRST_OFFLINE_RETRY_MS = 5_000;
const MAX_OFFLINE_RETRY_MS = 30_000;
const JOB_TIMEOUT_MS = 45_000; // below the database's 2-minute lease

export type StationLane = "kitchen" | "receipt";
type LaneState = { state: "off" | "ready" | "printing" | "waiting_printer" | "error"; detail: string; printed: number; lastAt: string | null };
export type PrintStationState = { enabled: boolean; running: boolean; lanes: Record<StationLane, LaneState> };

const lane = (): LaneState => ({ state: "off", detail: "", printed: 0, lastAt: null });
const serverSnapshot: PrintStationState = { enabled: false, running: false, lanes: { kitchen: lane(), receipt: lane() } };
export const printStationStore = createStore<PrintStationState>(serverSnapshot);

export function isPrintStationDevice(): boolean {
  try {
    return window.localStorage.getItem(STATION_KEY) === "on";
  } catch {
    return false;
  }
}

export function setPrintStationDevice(on: boolean) {
  try {
    if (on) window.localStorage.setItem(STATION_KEY, "on");
    else window.localStorage.removeItem(STATION_KEY);
  } catch {
    // Without storage the switch lasts until the page reloads.
  }
  printStationStore.set((state) => ({ ...state, enabled: on }));
}

function setLane(name: StationLane, patch: Partial<LaneState>) {
  printStationStore.set((state) => ({ ...state, lanes: { ...state.lanes, [name]: { ...state.lanes[name], ...patch } } }));
}

/** The drawer on the receipt printer's DK port, pulsed for every payment taken at the store. */
function openDrawerThrough(config: PrinterConfig) {
  const drawer = new PrinterDrawerProvider(config);
  return async () => {
    try {
      await drawer.open();
      return { ok: true as const, jobId: "drawer-opened" };
    } catch (error) {
      // Nothing reached the printer: wait for it (briefly — stale kicks are dropped).
      return { ok: false as const, reason: error instanceof Error ? error.message : "The cash drawer could not be opened.", notSent: true };
    }
  };
}

type LaneSetup = { name: StationLane; destination: string; printer: PrinterConfig; provider: PrinterProvider };

function ready(config: PrinterConfig) {
  return config.enabled && config.protocol === "escpos" && Boolean(config.ip && config.port);
}

/**
 * Starts the station on this register.  Returns a stop function.  Does
 * nothing (and says why) outside the Android app or with a printer off.
 */
export function startPrintStation(options: {
  client: SupabaseClient;
  receipt: { config: PrinterConfig; provider: PrinterProvider };
  kitchen: { config: PrinterConfig; provider: PrinterProvider };
}): () => void {
  const workerId = `station-${getDeviceId()}`.slice(0, 100);
  const base = createSupabasePrintQueueRepository(options.client);
  const release = async (job: { id: string; lease_token: string }, reason: string) => {
    const { error } = await options.client.rpc("wayne_release_print_job", { target_job_id: job.id, target_lease_token: job.lease_token, release_reason: reason.slice(0, 500) });
    if (error) throw new Error("The print job could not be handed back. It will show in Admin → Printing.");
  };
  const native = typeof window !== "undefined" && Boolean(window.WaynesNativeHardware?.printer);

  const lanes: (LaneSetup & {
    adapter: PrinterAdapter;
    station: ReturnType<typeof createStationRepository>;
    retryTimer?: number;
    retryDelay: number;
    busy: boolean;
    pendingWake: boolean;
  })[] = [];
  const setups: LaneSetup[] = [
    { name: "kitchen", destination: "kitchen", printer: options.kitchen.config, provider: options.kitchen.provider },
    { name: "receipt", destination: "receipt", printer: options.receipt.config, provider: options.receipt.provider },
  ];
  for (const setup of setups) {
    if (!native) { setLane(setup.name, { state: "off", detail: "Printing runs in the POS Android app." }); continue; }
    if (!ready(setup.printer)) { setLane(setup.name, { state: "off", detail: "Printer is off or has no IP address (Admin → Hardware)." }); continue; }
    const station = createStationRepository(base, release);
    const adapter = setup.name === "kitchen"
      ? createKitchenStationAdapter({ printer: setup.provider, routingCategories: setup.printer.routingCategories, loadDocument: fetchPrintDocument })
      : createOnlineOrderStationAdapter({ printer: setup.provider, tipSlip: setup.printer.tipSlip, openDrawer: openDrawerThrough(setup.printer), loadDocument: fetchPrintDocument });
    lanes.push({ ...setup, adapter: station.watch(adapter), station, retryDelay: FIRST_OFFLINE_RETRY_MS, busy: false, pendingWake: false });
    setLane(setup.name, { state: "ready", detail: `${setup.printer.name || setup.name} at ${setup.printer.ip}` });
  }
  printStationStore.set((state) => ({ ...state, enabled: true, running: lanes.length > 0 }));
  if (!lanes.length) return () => printStationStore.set((state) => ({ ...state, running: false }));

  const controller = new AbortController();

  async function drain(entry: (typeof lanes)[number]) {
    if (controller.signal.aborted || entry.retryTimer !== undefined) return;
    if (entry.busy) { entry.pendingWake = true; return; }
    entry.busy = true;
    entry.pendingWake = false;
    try {
      // A burst (Friday night) drains in one go; the cap stops a runaway loop.
      for (let count = 0; count < 25 && !controller.signal.aborted; count += 1) {
        const result = await processNextPrintJob({
          repository: entry.station.repository, adapter: entry.adapter, destination: entry.destination,
          workerId, timeoutMs: JOB_TIMEOUT_MS, signal: controller.signal,
        });
        if (result.status === "idle") { entry.retryDelay = FIRST_OFFLINE_RETRY_MS; setLane(entry.name, { state: "ready", detail: `${entry.printer.name || entry.name} at ${entry.printer.ip}` }); break; }
        const offline = entry.station.takeOffline();
        if (offline) {
          if (controller.signal.aborted) break;
          entry.retryTimer = window.setTimeout(() => {
            entry.retryTimer = undefined;
            void drain(entry);
          }, entry.retryDelay);
          entry.retryDelay = Math.min(entry.retryDelay * 2, MAX_OFFLINE_RETRY_MS);
          setLane(entry.name, { state: "waiting_printer", detail: `${offline} Tickets are waiting and will print when it answers.` });
          break;
        }
        entry.retryDelay = FIRST_OFFLINE_RETRY_MS;
        if (result.status === "printed") {
          setLane(entry.name, { state: "printing", detail: "Printing…", printed: printStationStore.get().lanes[entry.name].printed + 1, lastAt: new Date().toISOString() });
        } else {
          setLane(entry.name, { state: "error", detail: `${result.error} See Admin → Printing.` });
        }
      }
    } catch (error) {
      setLane(entry.name, { state: "error", detail: error instanceof Error ? error.message : "The print queue could not be reached." });
    } finally {
      entry.busy = false;
      if (entry.pendingWake) queueMicrotask(() => { void drain(entry); });
    }
  }

  const kick = () => { for (const entry of lanes) void drain(entry); };
  let connected = false;
  let lastPoll = Date.now();
  const channel = options.client
    .channel(`hanafy-print-station-${Math.random().toString(36).slice(2)}`)
    // A queued, released or retried job needs attention. Claims and print
    // confirmations from our own worker should not start extra queue reads.
    .on("postgres_changes", { event: "*", schema: "public", table: "print_jobs", ...workspaceRealtimeFilter() }, ({ new: job }) => {
      if (!("status" in job) || job.status !== "pending") return;
      for (const entry of lanes) if (entry.destination === job.destination) void drain(entry);
    })
    .subscribe((state) => {
      connected = state === "SUBSCRIBED";
      if (connected) kick();
    });
  const poll = window.setInterval(() => {
    if (Date.now() - lastPoll < (connected ? POLL_MS : DISCONNECTED_POLL_MS)) return;
    lastPoll = Date.now();
    kick();
  }, DISCONNECTED_POLL_MS);
  const clearRetries = () => {
    for (const entry of lanes) {
      if (entry.retryTimer !== undefined) window.clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
      entry.retryDelay = FIRST_OFFLINE_RETRY_MS;
    }
  };
  const online = () => { clearRetries(); kick(); };
  window.addEventListener("online", online);
  window.addEventListener(PRINT_STATION_WAKE_EVENT, kick);
  kick();

  return () => {
    controller.abort();
    clearRetries();
    window.clearInterval(poll);
    window.removeEventListener("online", online);
    window.removeEventListener(PRINT_STATION_WAKE_EVENT, kick);
    void options.client.removeChannel(channel);
    printStationStore.set((state) => ({ ...state, running: false }));
  };
}

export function usePrintStation() {
  return useStore(printStationStore, (state) => state, serverSnapshot);
}
