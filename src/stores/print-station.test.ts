import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, expect, it, vi } from "vitest";
import { createPrinterProvider, printerConfigFrom } from "@/hardware/printers/provider";
import { wakePrintStation } from "@/lib/printing/release-print";
import { startPrintStation } from "./print-station";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("retries a slip known to be unsent after five seconds even while Realtime is connected", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    WaynesNativeHardware: { printer: {} },
    setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
  }));
  const now = new Date().toISOString();
  const data = {
    id: randomUUID(), order_id: randomUUID(), destination: "receipt", job_type: "delivery_receipt",
    payload: {}, status: "processing", attempts: 1, last_error: null, lease_token: randomUUID(),
    lease_expires_at: now, created_at: now, updated_at: now, printed_at: null,
  };
  const rpc = vi.fn().mockResolvedValueOnce({ data, error: null }).mockResolvedValue({ data: null, error: null });
  const channel = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn((receive) => { receive("SUBSCRIBED"); return channel; }),
  };
  const client = { rpc, channel: () => channel, removeChannel: vi.fn() } as unknown as SupabaseClient;
  const receipt = printerConfigFrom({ enabled: true, ip: "192.0.2.10", port: 9100, protocol: "escpos" });
  const provider = createPrinterProvider("receipt", receipt);
  vi.spyOn(provider, "printReceipt").mockResolvedValue({ ok: false, reason: "Connection refused", notSent: true });
  const kitchen = printerConfigFrom(undefined, "kitchen");
  const stop = startPrintStation({ client, receipt: { config: receipt, provider }, kitchen: { config: kitchen, provider: createPrinterProvider("kitchen", kitchen) } });
  try {
    await vi.advanceTimersByTimeAsync(4_999);
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(["wayne_claim_print_job", "wayne_release_print_job"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(rpc.mock.calls.at(-1)?.[0]).toBe("wayne_claim_print_job");
  } finally {
    stop();
  }
});

it("rechecks after a local wake during a claim and polls sooner if Realtime drops", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    WaynesNativeHardware: { printer: {} },
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }));
  let finishClaim!: (value: { data: null; error: null }) => void;
  const empty = { data: null, error: null };
  const rpc = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finishClaim = resolve; }))
    .mockResolvedValue(empty);
  let connection!: (state: string) => void;
  const channel = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn((receive) => { connection = receive; return channel; }),
  };
  const client = { rpc, channel: () => channel, removeChannel: vi.fn() } as unknown as SupabaseClient;
  const receipt = printerConfigFrom({ enabled: true, ip: "192.0.2.10", port: 9100, protocol: "escpos" });
  const kitchen = printerConfigFrom(undefined, "kitchen");
  const stop = startPrintStation({
    client,
    receipt: { config: receipt, provider: createPrinterProvider("receipt", receipt) },
    kitchen: { config: kitchen, provider: createPrinterProvider("kitchen", kitchen) },
  });
  try {
    expect(rpc).toHaveBeenCalledTimes(1);
    wakePrintStation();
    expect(rpc).toHaveBeenCalledTimes(1);
    finishClaim(empty);
    await vi.advanceTimersByTimeAsync(0);
    expect(rpc).toHaveBeenCalledTimes(2);

    connection("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rpc).toHaveBeenCalledTimes(3);
    connection("CHANNEL_ERROR");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rpc).toHaveBeenCalledTimes(4);
  } finally {
    stop();
  }
});
