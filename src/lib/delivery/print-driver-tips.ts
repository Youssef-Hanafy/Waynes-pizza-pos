"use client";

import { deliveryDayReportSchema, driverTipsLayout, type DeliveryDayDriver } from "@/lib/delivery/day-report";
import type { PosCashoutResult } from "@/lib/delivery/pos-board";
import { getHardwareRuntime } from "@/stores/hardware-store";

/**
 * The driver's tips receipt (owner, 2026-10-19): this cash-out and the
 * driver's total tips for the whole day. Printed after each cash-out — from
 * Deliveries, or from Close out when it cashes the drivers out itself
 * (owner, 2026-12-11). Resolves to the line to show on the screen.
 */
export async function printDriverTipsSlip(options: {
  storeName: string; timeZone: string; driverId: string; driverName: string; cashout: PosCashoutResult | null;
}): Promise<string> {
  const { storeName, timeZone, driverId, driverName, cashout } = options;
  const runtime = getHardwareRuntime();
  if (!runtime) return "Printing is still starting up — tap Print tips slip in a moment.";
  let day = new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());
  let today: DeliveryDayDriver | null = null;
  try {
    const response = await fetch("/api/pos/delivery/day-report", { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    const parsed = deliveryDayReportSchema.safeParse(response.ok ? await response.json() : null);
    if (parsed.success) { day = parsed.data.day; today = parsed.data.drivers.find((driver) => driver.driver_id === driverId) ?? null; }
  } catch { /* the slip still prints this cash-out without the day's total */ }
  try {
    const result = await runtime.receiptPrinter.printLayout(driverTipsLayout({ storeName, day, driverName, cashout, today, timeZone }));
    return result.ok ? `Tips slip for ${driverName} sent to the receipt printer.${today ? "" : " (Today's total couldn't be loaded — reprint in a moment.)"}` : result.reason;
  } catch (cause) {
    return cause instanceof Error ? cause.message : "The tips slip could not be printed.";
  }
}
