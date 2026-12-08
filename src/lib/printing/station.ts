import { buildKitchenTicket, buildReceipt, buildTipSignatureSlip, type PrintDocument, type PrintLayout } from "./document";
import { PrinterUnavailableError, type PrinterAdapter, type PrinterJob, type PrinterReceipt } from "./adapter";
import type { PrintQueueRepository } from "./worker";

/**
 * The print station's side of the durable print queue (Phase 7).  One
 * register — the one switched to "Print station" — claims jobs and prints
 * them on the store's printers:
 *
 *   destination "kitchen", job kitchen_ticket  → TM-U220B, kitchen ticket
 *   destination "kitchen", job kitchen_addition → TM-U220B, only the items added to an order after its ticket printed
 *   destination "receipt", job online_order    → TM-T20III, online delivery slip (+ tip & signature slip)
 *   destination "receipt", job delivery_receipt → TM-T20III, customer receipt (phone delivery)
 *   destination "receipt", job delivery_receipt_update → TM-T20III, added items and the revised delivery total
 *   destination "receipt", job receipt_request  → TM-T20III, customer receipt someone asked for
 *   destination "receipt", job drawer_kick      → cash drawer on the TM-T20III's DK port (every payment taken at the store)
 *   destination "receipt", job tip_slip         → TM-T20III, tip & signature slip for a phone delivery card authorization
 *
 * Three outcomes, never blurred together:
 *   printed           → job marked printed
 *   printer offline   → nothing was sent; job handed back to wait (release)
 *   anything unknown  → left for a person to inspect (no automatic reprint)
 */

/** Jobs older than this are not printed automatically: a ticket for an order from hours ago would only confuse the kitchen. */
export const STALE_AFTER_MS = 60 * 60 * 1000;

/**
 * A drawer kick that couldn't be sent within this long is dropped: a drawer
 * popping open minutes after the sale, with nobody at the till, is worse than
 * the cashier using the key.
 */
export const DRAWER_KICK_STALE_AFTER_MS = 2 * 60 * 1000;

export type StationResult = { ok: true; jobId?: string } | { ok: false; reason: string; notSent?: boolean };

export type StationPrinter = {
  printLayout(layout: PrintLayout): Promise<StationResult>;
  printOnlineOrder(orderId: string, options: { tipSlip: boolean }): Promise<StationResult>;
  printReceipt(orderId: string): Promise<StationResult>;
};

/** A definite "not sent" that should wait for the printer rather than fail the job. */
export class PrinterOfflineError extends PrinterUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "PrinterOfflineError";
  }
}

export function isStale(job: Pick<PrinterJob, "created_at">, now = Date.now()) {
  if (!job.created_at) return false;
  const created = Date.parse(job.created_at);
  return Number.isFinite(created) && now - created > STALE_AFTER_MS;
}

function settle(result: StationResult): PrinterReceipt {
  if (result.ok) return { receiptId: result.jobId };
  // Certain nothing reached the printer: wait for it.  Otherwise the outcome is unknown.
  if (result.notSent) throw new PrinterOfflineError(result.reason);
  throw new Error(result.reason);
}

function guard(job: PrinterJob, now: () => number) {
  if (isStale(job, now())) {
    throw new PrinterUnavailableError("Not printed automatically: it was more than an hour old when the print station picked it up. Reprint it from the order if it's still needed.");
  }
}

export function tipSlipWanted(setting: "always" | "card" | "never", paymentMethod: unknown) {
  return setting === "always" || (setting === "card" && paymentMethod === "card");
}

export function createKitchenStationAdapter(options: {
  printer: StationPrinter;
  routingCategories: readonly string[];
  loadDocument: (orderId: string) => Promise<PrintDocument>;
  now?: () => number;
}): PrinterAdapter {
  const now = options.now ?? Date.now;
  return {
    async print(job) {
      guard(job, now);
      if (!job.order_id) throw new PrinterUnavailableError("This print job has no order to print.");
      let doc: PrintDocument;
      try {
        doc = await options.loadDocument(job.order_id);
      } catch (error) {
        throw new PrinterOfflineError(error instanceof Error ? error.message : "The order could not be loaded for printing.");
      }
      // Items added after the first ticket (owner, 2026-10-13): print only those, marked ADDED.
      const added = job.job_type === "kitchen_addition" && Array.isArray(job.payload.item_ids)
        ? job.payload.item_ids.filter((id): id is string => typeof id === "string")
        : undefined;
      // An order changed after its ticket printed (owner, 2026-10-26): the whole order again, marked UPDATED.
      const updated = job.job_type === "kitchen_addition" && job.payload.mode === "updated";
      const ticket = buildKitchenTicket(doc, options.routingCategories, updated ? { updated: true } : added ? { onlyItemIds: added } : {});
      // Nothing on this order goes to the kitchen printer (e.g. drinks only): done.
      if (!ticket) return { receiptId: "nothing-for-this-printer" };
      return settle(await options.printer.printLayout(ticket));
    },
  };
}

export function createOnlineOrderStationAdapter(options: {
  printer: StationPrinter;
  tipSlip: "always" | "card" | "never";
  loadDocument: (orderId: string) => Promise<PrintDocument>;
  /** Pulse the cash drawer wired to this printer. */
  openDrawer?: () => Promise<StationResult>;
  now?: () => number;
}): PrinterAdapter {
  const now = options.now ?? Date.now;
  return {
    async print(job) {
      if (job.job_type === "drawer_kick") {
        const created = job.created_at ? Date.parse(job.created_at) : Number.NaN;
        if (Number.isFinite(created) && now() - created > DRAWER_KICK_STALE_AFTER_MS) return { receiptId: "drawer-kick-skipped-too-late" };
        if (!options.openDrawer) throw new PrinterUnavailableError("No cash drawer is connected to the receipt printer.");
        return settle(await options.openDrawer());
      }
      guard(job, now);
      if (!job.order_id) throw new PrinterUnavailableError("This print job has no order to print.");
      if (job.job_type === "online_order") {
        return settle(await options.printer.printOnlineOrder(job.order_id, { tipSlip: tipSlipWanted(options.tipSlip, job.payload.payment_method) }));
      }
      const updatedDelivery = job.job_type === "delivery_receipt_update" ||
        (job.job_type === "receipt_request" && job.payload.delivery_receipt_update === true);
      if (job.job_type === "receipt_request" && !updatedDelivery) {
        return settle(await options.printer.printReceipt(job.order_id));
      }
      if (job.job_type === "delivery_receipt" || job.job_type === "tip_slip" || updatedDelivery) {
        let doc: PrintDocument;
        try {
          doc = await options.loadDocument(job.order_id);
        } catch (error) {
          throw new PrinterOfflineError(error instanceof Error ? error.message : "The order could not be loaded for printing.");
        }
        // Recheck the current order because fulfillment can change after the job was queued.
        if (doc.order.fulfillment_type !== "delivery" || doc.order.status === "cancelled") return {};
        if (!updatedDelivery && doc.order.source !== "phone") return {};
        const quantities = job.payload.item_quantities;
        if (updatedDelivery && quantities && typeof quantities === "object" && !Array.isArray(quantities)) {
          const added = quantities as Record<string, unknown>;
          if (!doc.items.some((item) => Number(added[item.id]) > 0)) return {};
          return settle(await options.printer.printLayout(buildReceipt(doc, added)));
        }
        const layout = job.job_type === "tip_slip" ? buildTipSignatureSlip(doc) : buildReceipt(doc);
        return settle(await options.printer.printLayout(layout));
      }
      throw new PrinterUnavailableError(`The receipt printer does not print "${job.job_type}" jobs.`);
    },
  };
}

/**
 * Wraps the queue so a printer that isn't answering hands the job back
 * (it prints when the printer returns) instead of failing it.
 */
export function createStationRepository(base: PrintQueueRepository, release: (job: PrinterJob, reason: string) => Promise<void>) {
  let offline: string | null = null;
  const lastOffline = new Set<string>();
  const repository: PrintQueueRepository = {
    claim: (destination, workerId) => base.claim(destination, workerId),
    complete: (job) => base.complete(job),
    async fail(job, error) {
      if (lastOffline.has(job.id)) {
        lastOffline.delete(job.id);
        offline = error.message;
        await release(job, error.message);
        return;
      }
      await base.fail(job, error);
    },
  };
  return {
    repository,
    /** Wrap an adapter so offline errors are recognised by job id. */
    watch(adapter: PrinterAdapter): PrinterAdapter {
      return {
        async print(job, options) {
          try {
            return await adapter.print(job, options);
          } catch (error) {
            if (error instanceof PrinterOfflineError) lastOffline.add(job.id);
            throw error;
          }
        },
      };
    },
    /** The last "printer not answering" message since the previous call, if any. */
    takeOffline() {
      const value = offline;
      offline = null;
      return value;
    },
  };
}
