"use client";

import { useEffect, useState } from "react";
import { hardwareEventBus } from "@/hardware/event-bus";
import { printerConfigFrom } from "@/hardware/printers/provider";
import { createHardwareRuntime } from "@/hardware/runtime";
import { createPhoneBoardRefresh, readPhoneBoardRevision } from "@/lib/phone/board-refresh";
import { getClientWorkspaceScope } from "@/lib/tenancy/client-scope";
import type { HardwareSettings } from "@/lib/hardware/schemas";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { connectHardwareStore, setHardwareRuntime } from "./hardware-store";
import { loadSavedDrafts } from "./order-store";
import { connectPhoneStore, phoneActions } from "./phone-store";

/**
 * Brings the hardware layer up for a screen (the POS, Admin → Hardware):
 * providers → event bus → stores, plus reconnect handling.  Depends on the
 * configuration values rather than the settings object, so a background
 * refresh of the page never restarts the caller ID connection.
 */
export function useHardware(hardware: HardwareSettings, options: { drafts?: boolean; callerId?: boolean } = {}) {
  const [ready, setReady] = useState(false);
  const withDrafts = options.drafts ?? true;
  const callerId = options.callerId ?? true;
  const {
    caller_id_provider: providerKind, simulator_enabled: simulatorEnabled, caller_line_count: lineCount,
    caller_udp_port: udpPort, caller_bind_address: bindAddress, caller_device_ip: deviceIp, call_expire_minutes: expireMinutes,
  } = hardware;
  // Printer and drawer settings are compared as text so a background refresh
  // that returns the same settings does not restart anything.
  const printerKey = JSON.stringify([hardware.receipt_printer, hardware.kitchen_printers[0] ?? {}, hardware.cash_drawer]);

  useEffect(() => {
    if (withDrafts) loadSavedDrafts();
    phoneActions.configure(lineCount, expireMinutes);
    const [receipt, kitchen, drawer] = JSON.parse(printerKey) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
    const client = createBrowserSupabaseClient();
    const workspaceId = getClientWorkspaceScope().workspaceId;
    const runtime = createHardwareRuntime({
      callerIdProvider: providerKind, simulatorEnabled, lineCount, udpPort, bindAddress, deviceIp,
      receiptPrinter: printerConfigFrom(receipt), kitchenPrinter: printerConfigFrom(kitchen, "kitchen"),
      drawerConnection: typeof drawer.connection === "string" ? drawer.connection : "none",
    }, hardwareEventBus, client);
    setHardwareRuntime(runtime);
    const offPhone = connectPhoneStore(hardwareEventBus);
    const offHardware = connectHardwareStore(hardwareEventBus);
    let alive = true;
    void runtime.start().then(() => { if (alive) setReady(true); });
    const board = callerId ? createPhoneBoardRefresh({
      readRevision: () => readPhoneBoardRevision(client, workspaceId),
      refresh: phoneActions.refresh,
    }) : null;
    if (board) void board.check();

    const back = () => {
      if (callerId) {
        phoneActions.retryUnsynced();
        void phoneActions.refresh();
      }
      void runtime.refreshStatus();
    };
    const visible = () => { if (document.visibilityState === "visible") back(); };
    window.addEventListener("online", back);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    const expiry = window.setInterval(() => phoneActions.expireStale(), 15_000);
    const status = window.setInterval(() => void runtime.refreshStatus(), 30_000);
    const backstop = board ? window.setInterval(() => {
      if (document.visibilityState === "visible" && navigator.onLine) void board.check();
    }, runtime.primary.kind === "android_native" ? 5_000 : 3_000) : null;
    return () => {
      board?.stop();
      if (backstop !== null) window.clearInterval(backstop);
      alive = false;
      window.removeEventListener("online", back);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
      window.clearInterval(expiry);
      window.clearInterval(status);
      offPhone();
      offHardware();
      void runtime.stop();
      setHardwareRuntime(null);
    };
  }, [providerKind, simulatorEnabled, lineCount, udpPort, bindAddress, deviceIp, expireMinutes, withDrafts, callerId, printerKey]);

  return ready;
}
