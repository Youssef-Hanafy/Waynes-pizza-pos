export const PRINT_STATION_WAKE_EVENT = "wayne:print-ready";

export function wakePrintStation() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PRINT_STATION_WAKE_EVENT));
}

/** Let a held kitchen ticket print now (Pay later, or the payment screen was closed). Best effort. */
export function releaseOrderPrint(orderId: string) {
  void releaseOrderPrintNow(orderId);
}

/** True when a held ticket was waiting and now prints; false when nothing was held (already printed). */
export async function releaseOrderPrintNow(orderId: string): Promise<boolean> {
  try {
    const response = await fetch(`/api/pos/orders/${orderId}/release-print`, { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: "{}" });
    const body = await response.json().catch(() => null) as { released?: boolean } | null;
    if (response.ok && body?.released === true) {
      wakePrintStation();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
