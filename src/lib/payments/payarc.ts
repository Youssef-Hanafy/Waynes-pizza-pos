import { PaymentProviderError, type PaymentProvider, type ProviderPayment, type ProviderRefund } from "./provider";

export const payarcApiBase = (environment: string) => environment === "production" ? "https://api.payarc.net/v1" : "https://testapi.payarc.net/v1";
export type PayarcCharge = {
  id?: string; status?: string; amount?: number | string; amount_captured?: number | string;
  captured?: number | boolean; failure_code?: string | null; failure_message?: string | null;
  statement_description?: string;
  currency?: string;
  tip_amount?: number | string;
  card?: { data?: { id?: string; customer_id?: string | null; brand?: string; last4digit?: string } };
  refund?: { data?: PayarcRefund[] };
};
type PayarcRefund = { id?: string; charge_id?: string; status?: string; refund_amount?: number | string; description?: string };
const cents = (value: unknown) => (typeof value === "number" || typeof value === "string") && /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;

/** Unknown processor states never become paid. Amounts come from the charge, never the browser. */
export function mapPayarcCharge(charge: PayarcCharge): ProviderPayment {
  const state = charge.status?.toLowerCase() ?? "unknown";
  const captured = charge.captured === 1 || charge.captured === true;
  const status = charge.currency && charge.currency.toLowerCase() !== "usd" ? "pending"
    : ["voided", "void"].includes(state) ? "voided"
    : ["declined", "failed", "failure"].includes(state) ? "failed"
    : ["submitted_for_settlement", "settled", "captured", "refunded", "partially_refunded"].includes(state) && captured ? "captured"
    : ["authorized", "authorised"].includes(state) && !captured ? "authorized" : "pending";
  return {
    providerPaymentId: charge.id ?? null, status, providerStatus: state,
    tipAmountCents: cents(charge.tip_amount),
    amountCents: status === "captured" ? cents(charge.amount_captured) ?? cents(charge.amount) : cents(charge.amount),
    cardBrand: charge.card?.data?.brand ?? null, cardLast4: charge.card?.data?.last4digit ?? null,
    metadata: { wayne_payarc_reference: charge.statement_description ?? "" },
    receiptUrl: null, failureReason: status === "failed" ? "The card was declined. Try another card." : null,
  };
}

/** A short, safe reason from a Payarc refusal. Never echoes the processor payload itself. */
export function payarcDeclineReason(body: unknown) {
  const text = (() => { try { return JSON.stringify(body ?? "").toLowerCase(); } catch { return ""; } })();
  if (text.includes("insufficient")) return "Insufficient funds";
  if (text.includes("expired")) return "The card is expired";
  if (/\b(cvv|cvc|cvv2|security code)\b/.test(text)) return "The security code did not match";
  if (/\b(avs|zip|postal)\b/.test(text)) return "The ZIP code did not match";
  if (text.includes("do not honor") || text.includes("do_not_honor")) return "The bank declined it (do not honor)";
  if (text.includes("lost") || text.includes("stolen") || text.includes("pick up")) return "The bank declined it";
  if (text.includes("limit")) return "The card is over its limit";
  if (text.includes("declin")) return "The card was declined";
  return null;
}

/** Diagnostic fields from the tip-only response; omit payment/card/customer objects. */
function tipResponseDetails(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") return {};
  const body = value as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of ["code", "error_code", "failure_code", "status", "success", "message", "failure_message", "error_description", "amount", "amount_captured", "tip_amount", "captured"]) {
    const field = body[key];
    if (typeof field === "boolean" || typeof field === "number") fields[key] = field;
    if (typeof field === "string") fields[key] = field.slice(0, 500)
      .replace(/(?:\d[ -]?){7,}/g, "[redacted]")
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted]")
      .replace(/\b(?:bearer|token|cvv|cvc|password|secret|authorization)\s*[:=]?\s*[^\s,;.]+/gi, "[redacted]");
  }
  if (body.error && typeof body.error === "object") fields.error = tipResponseDetails(body.error);
  if (typeof body.error === "string") fields.error = tipResponseDetails({ message: body.error }).message;
  if (body.data && typeof body.data === "object") fields.data = tipResponseDetails(body.data);
  return fields;
}

/**
 * Payarc answers a refused card with a 4xx error and creates no charge. Those
 * answers are final: the attempt is failed so the order is never left frozen.
 * Timeouts, rate limits, idempotency conflicts and 5xx stay uncertain.
 */
const finalRefusals = new Set([400, 401, 402, 403, 404, 422]);
function finalChargeRefusal(error: unknown): never {
  if (error instanceof PaymentProviderError && error.retryable) {
    const { httpStatus, declineReason } = error as PaymentProviderError & { httpStatus?: number; declineReason?: string | null };
    if (httpStatus && finalRefusals.has(httpStatus)) {
      const message = httpStatus === 401 || httpStatus === 403
        ? "Payarc refused the request (account access). Nothing was charged."
        : `${declineReason ?? "Payarc declined the card"}. Nothing was charged — try another card or payment.`;
      throw new PaymentProviderError(message, `PAYARC_DECLINED_${httpStatus}`, false);
    }
  }
  throw error;
}

function mapRefund(refund: PayarcRefund): ProviderRefund {
  return { providerRefundId: refund.id ?? null, providerStatus: refund.status ?? "unknown",
    status: refund.status === "refunded" ? "completed" : refund.status === "failed" ? "failed" : "pending", failureReason: null };
}

export function createPayarcProvider(config: { apiToken: string; environment: "sandbox" | "production" }): PaymentProvider {
  async function call<T>(path: string, method: "GET" | "POST" = "GET", body?: Record<string, unknown>, key?: string, responseOptional = false, timeout = 20_000, onResponse?: (details: Record<string, unknown>) => Promise<void>): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${payarcApiBase(config.environment)}${path}`, {
        method, headers: { Authorization: `Bearer ${config.apiToken}`, Accept: "application/json", "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), cache: "no-store", signal: AbortSignal.timeout(timeout),
      });
    } catch { throw new PaymentProviderError("Payarc did not answer. Check this payment before charging again.", "NETWORK", true); }
    const data: unknown = await response.json().catch(() => null);
    if (onResponse) {
      // Persist processor status and only structured, non-sensitive diagnostics.
      await onResponse({ http_status: response.status, request_id: response.headers.get("x-request-id"), response: tipResponseDetails(data), reason: payarcDeclineReason(data) });
    }
    if (!response.ok) {
      // Do not expose processor payloads: they may echo sensitive payment input.
      throw Object.assign(new PaymentProviderError(response.status === 422 ? "Payarc rejected the request. Review the transaction in Payarc before trying another payment." : "Payarc could not complete the request. Check the payment before trying again.", `PAYARC_HTTP_${response.status}`, true),
        { httpStatus: response.status, declineReason: payarcDeclineReason(data) });
    }
    if (responseOptional) return data as T;
    if (!data || typeof data !== "object" || !("data" in data)) throw new PaymentProviderError("Payarc returned an incomplete response. Check the transaction before retrying.", "INVALID_RESPONSE", true);
    return (data as { data: T }).data;
  }
  const readCharge = (id: string, timeout?: number) => call<PayarcCharge>(`/charges/${encodeURIComponent(id)}`, "GET", undefined, undefined, false, timeout);
  const unsupported = async (): Promise<never> => { throw new PaymentProviderError("This operation is not enabled for Payarc. Collect the tip before charging; card readers will be configured separately.", "UNSUPPORTED_OPERATION"); };
  return {
    code: "payarc",
    async createOnlinePayment({ amountCents, idempotencyKey, sourceId, referenceId }) {
      const charge = await call<PayarcCharge>("/charges", "POST", { amount: amountCents, currency: "usd", token_id: sourceId, capture: 1, statement_description: referenceId }, idempotencyKey)
        .catch(finalChargeRefusal);
      if (!charge.id) throw new PaymentProviderError("Payarc returned no charge ID. Check Payarc before paying again.", "INVALID_RESPONSE", true);
      return mapPayarcCharge(charge);
    },
    async findPaymentByReference(reference) {
      if (!/^WAYNES [a-f0-9]{18}$/.test(reference)) return null;
      // Payarc documents pagination, but no server-side statement descriptor filter.
      // A miss in this bounded scan is inconclusive. Webhooks can still bind the charge.
      for (let page = 1; page <= 3; page++) {
        const charges = await call<PayarcCharge[]>(`/charges?limit=25&page=${page}`, "GET", undefined, undefined, false, 6_000);
        if (!Array.isArray(charges)) throw new PaymentProviderError("Payarc payment history could not be read.", "INVALID_RESPONSE", true);
        const matches = charges.filter((charge) => charge.statement_description === reference && charge.id);
        if (matches.length > 1) throw new PaymentProviderError("Payarc returned conflicting payments.", "PAYMENT_IDENTITY", true);
        if (matches[0]?.id) {
          const charge = await readCharge(matches[0].id);
          if (charge.id !== matches[0].id || charge.statement_description !== reference) throw new PaymentProviderError("The recovered charge did not match.", "PAYMENT_IDENTITY", true);
          return mapPayarcCharge(charge);
        }
        if (charges.length < 25) break;
      }
      return null;
    },
    async createAdditionalPayment({ originalProviderPaymentId, amountCents, idempotencyKey, referenceId }) {
      const original = await readCharge(originalProviderPaymentId);
      const card = original.card?.data;
      if (original.id !== originalProviderPaymentId || mapPayarcCharge(original).status !== "captured" || !["submitted_for_settlement", "settled", "captured"].includes(original.status ?? "") || !card?.id) {
        throw new PaymentProviderError("The original card cannot be used for this extra charge. Collect the balance with another payment method.", "ORIGINAL_CARD_UNAVAILABLE");
      }
      const charge = await call<PayarcCharge>("/charges", "POST", {
        amount: amountCents, currency: "usd", card_id: card.id,
        ...(card.customer_id ? { customer_id: card.customer_id } : {}),
        capture: 1, statement_description: referenceId,
      }, idempotencyKey).catch(finalChargeRefusal);
      if (!charge.id) throw new PaymentProviderError("Payarc returned no charge ID. Check this extra charge before paying again.", "INVALID_RESPONSE", true);
      return mapPayarcCharge(charge);
    },
    createOnlinePaymentIntent: unsupported, getOnlinePaymentIntent: unsupported,
    createCardPresentPayment: unsupported, getCardPresentPayment: unsupported, cancelCardPresentPayment: unsupported,
    // Delayed capture and post-payment tips stay disabled until merchant eligibility is confirmed.
    capturePayment: unsupported,
    async adjustTip(id, { tipCents, idempotencyKey, onResponse }) {
      if (!Number.isSafeInteger(tipCents) || tipCents <= 0) throw new PaymentProviderError("The Payarc tip must be a positive amount in cents.", "INVALID_TIP");
      await call<unknown>(`/charges/${encodeURIComponent(id)}/tip_adjustment`, "POST", { tip: tipCents }, idempotencyKey, true, 8_000, onResponse);
      const charge = await readCharge(id, 7_000);
      if (charge.id !== id) throw new PaymentProviderError("Payarc returned a different charge identity.", "PAYMENT_IDENTITY", true);
      return mapPayarcCharge(charge);
    },
    async voidPayment(id) {
      await call<PayarcCharge>(`/charges/${encodeURIComponent(id)}/void`, "POST", { reason: "requested_by_customer" });
      return mapPayarcCharge(await readCharge(id));
    },
    async refundPayment({ providerPaymentId, amountCents, idempotencyKey }) {
      const refund = await call<PayarcRefund>(`/charges/${encodeURIComponent(providerPaymentId)}/refunds`, "POST", {
        amount: amountCents, reason: "requested_by_customer", description: `wayne-refund:${idempotencyKey}`,
      }, idempotencyKey);
      if (!refund.id || refund.charge_id !== providerPaymentId || cents(refund.refund_amount) !== amountCents) throw new PaymentProviderError("The refund response needs review in Payarc. Do not submit another refund.", "REFUND_IDENTITY", true);
      return mapRefund(refund);
    },
    async findRefund({ providerPaymentId, amountCents, idempotencyKey }) {
      const charge = await readCharge(providerPaymentId);
      if (charge.id !== providerPaymentId || !Array.isArray(charge.refund?.data)) throw new PaymentProviderError("The refund history could not be verified.", "REFUND_HISTORY", true);
      const found = charge.refund.data.find((r) => r.description === `wayne-refund:${idempotencyKey}`);
      if (!found) return null;
      if (found.charge_id !== providerPaymentId || cents(found.refund_amount) !== amountCents) throw new PaymentProviderError("The refund identity needs review.", "REFUND_IDENTITY", true);
      return mapRefund(found);
    },
    async getPaymentStatus(id, options) {
      const charge = await readCharge(id, options?.timeoutMs);
      if (charge.id !== id) throw new PaymentProviderError("Payarc returned a different charge identity.", "PAYMENT_IDENTITY", true);
      return mapPayarcCharge(charge);
    },
    // Payarc's public docs do not specify a signing scheme. Its dedicated receiver
    // uses a secret URL and an authoritative API read, never fabricated verification.
    handleWebhook() { return { eventId: "", eventType: "", signatureVerified: false, payload: {} }; },
  };
}
