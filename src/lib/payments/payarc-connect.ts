import "server-only";

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const serialSchema = z.string().regex(/^\d{10}$/);
const originSchema = z.url({ protocol: /^https$/, hostname: /^(?:[a-z0-9-]+\.)+[a-z]+$/i })
  .refine((value) => new URL(value).origin === value);
const connectOriginSchema = originSchema.refine((value) => /^https:\/\/(?:test)?payarcconnectapi\.(?:payarc\.net|curvpos\.com)$/.test(value));
const configSchema = z.object({
  environment: z.enum(["production", "sandbox"]),
  locationId: z.uuid(),
  serial: serialSchema,
  mid: z.string().regex(/^\d{12}$/),
  loginMid: z.string().regex(/^\d{12,16}$/),
  email: z.email(),
  clientSecret: z.string().min(1),
  apiToken: z.string().min(1),
  connectToken: z.string().min(1).optional(),
  callbackOrigin: originSchema,
  loginOrigin: connectOriginSchema,
  apiOrigin: connectOriginSchema,
}).refine(({ environment, loginOrigin, apiOrigin }) =>
  [loginOrigin, apiOrigin].every((origin) => origin.startsWith("https://test") === (environment === "sandbox")),
);

export type PayarcConnectConfig = z.infer<typeof configSchema>;

export function payarcConnectConfig(env: Record<string, string | undefined> = process.env) {
  const sandbox = env.PAYARC_ENVIRONMENT === "sandbox";
  const parsed = configSchema.safeParse({
    environment: env.PAYARC_ENVIRONMENT,
    locationId: env.PAYARC_CONNECT_LOCATION_ID,
    serial: env.PAYARC_CONNECT_TERMINAL_SERIAL,
    mid: env.PAYARC_CONNECT_MID,
    loginMid: env.PAYARC_CONNECT_LOGIN_MID?.trim() || env.PAYARC_CONNECT_MID,
    email: env.PAYARC_CONNECT_EMAIL,
    clientSecret: env.PAYARC_CONNECT_CLIENT_SECRET,
    apiToken: env.PAYARC_API_TOKEN,
    connectToken: env.PAYARC_CONNECT_API_TOKEN?.trim() || undefined,
    callbackOrigin: env.PAYARC_CONNECT_CALLBACK_ORIGIN,
    loginOrigin: env.PAYARC_CONNECT_LOGIN_ORIGIN || (sandbox ? "https://testpayarcconnectapi.curvpos.com" : undefined),
    apiOrigin: env.PAYARC_CONNECT_API_ORIGIN || (sandbox ? "https://testpayarcconnectapi.payarc.net" : undefined),
  });
  return parsed.success ? parsed.data : null;
}

function callbackKey(config: PayarcConnectConfig, paymentId: string) {
  return createHmac("sha256", config.clientSecret)
    .update(`payarc-connect-callback:v1:${config.environment}:${paymentId}`)
    .digest("hex");
}

export function payarcConnectCallbackAuthorized(config: PayarcConnectConfig, paymentId: string, key: string | null) {
  return Boolean(key && /^[a-f0-9]{64}$/.test(key) &&
    timingSafeEqual(Buffer.from(key, "hex"), Buffer.from(callbackKey(config, paymentId), "hex")));
}

const attemptSchema = z.object({
  id: z.uuid(),
  terminal_checkout_id: z.uuid().nullable(),
  status: z.enum(["pending", "captured", "failed", "voided"]),
  amount_cents: z.number().int().positive(),
  created_at: z.iso.datetime({ offset: true }).optional(),
  provider_status: z.string().nullable().optional(),
  failure_reason: z.string().nullable().optional(),
  metadata: z.object({
    payarc_connect_ref: z.string().regex(/^[a-f0-9]{16}$/),
    payarc_connect_tip_cents: z.number().int().nonnegative(),
    payarc_connect_tax_cents: z.number().int().nonnegative(),
    payarc_connect_serial: serialSchema,
    environment: z.enum(["production", "sandbox"]),
    payarc_connect_dispatched_at: z.iso.datetime({ offset: true }).optional(),
    payarc_connect_timeout_cancel_at: z.iso.datetime({ offset: true }).optional(),
    payarc_connect_manual_cancel_at: z.iso.datetime({ offset: true }).optional(),
  }),
});
export { attemptSchema as payarcConnectAttemptSchema };
export type PayarcConnectAttempt = z.infer<typeof attemptSchema>;

const uuidText = z.uuid().transform((value) => value.toLowerCase());
const noticeSchema = z.object({
  traceId: uuidText,
  transactionId: z.string().trim(),
  transType: z.string().trim().toUpperCase().pipe(z.literal("SALE")).optional(),
});

/**
 * Payarc sometimes nests the sale under `response`, `transaction`, `data` or
 * `result`. Lift the nested fields next to the ids so every shape reads the same.
 */
function flattenReply(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const top = input as Record<string, unknown>;
  if (typeof top.status === "string") return top;
  for (const key of ["response", "transaction", "data", "result"]) {
    const inner = top[key];
    if (inner && typeof inner === "object" && !Array.isArray(inner) && typeof (inner as Record<string, unknown>).status === "string") {
      return { ...top, ...(inner as Record<string, unknown>), traceId: top.traceId ?? (inner as Record<string, unknown>).traceId,
        transactionId: top.transactionId ?? (inner as Record<string, unknown>).transactionId };
    }
  }
  return top;
}

const sameRef = (reply: string, ref: string) => reply.toLowerCase() === ref.toLowerCase();

export function payarcConnectNoticeTrace(input: unknown, attempt: PayarcConnectAttempt) {
  const notice = noticeSchema.safeParse(flattenReply(input));
  if (!notice.success || !sameRef(notice.data.transactionId, attempt.metadata.payarc_connect_ref) ||
      (attempt.terminal_checkout_id && notice.data.traceId !== attempt.terminal_checkout_id.toLowerCase())) return null;
  return notice.data.traceId;
}

const outcomeSchema = noticeSchema.extend({
  status: z.string(),
  error: z.object({ code: z.string() }).nullish().catch(undefined),
  chargeId: z.string().trim().min(1).max(200).nullish().catch(undefined),
  amount: z.object({
    total: z.number().int(),
    approved: z.number().int(),
    currency: z.string().trim().toUpperCase().optional(),
    tip: z.number().int().nullish(),
    tax: z.number().int().nullish(),
  }).optional().catch(undefined),
  card: z.object({
    last4: z.string().regex(/^\d{4}$/).optional(),
    brand: z.string().regex(/^[a-z0-9 _-]{1,30}$/i).optional(),
  }).optional().catch(undefined),
});

type FinalReply = {
  status: "captured" | "failed" | "voided"; traceId: string; providerStatus: string;
  chargeId?: string; card?: { last4?: string; brand?: string }; failureReason?: string; flag?: string;
};
/**
 * What a Payarc reply means for one reader attempt:
 * - final: approved / declined / cancelled. Record it.
 * - working: the PAX is still waiting for the card. Keep the sale open.
 * - unclear: Payarc answered but it isn't a final answer. Free the reader when
 *   the POS stops waiting, keep checking, and flag `check` replies for a person.
 * null means the reply is not about this sale (or not readable at all).
 */
export type PayarcConnectReply =
  | ({ kind: "final" } & FinalReply)
  | { kind: "working"; traceId: string; providerStatus: string }
  | { kind: "unclear"; traceId: string; providerStatus: string; check?: string };

const WORKING = /^(PROCESSING|PENDING|IN[ _]PROGRESS|AWAITING([ _]CUSTOMER|[ _]CARD)?|WAITING([ _]FOR[ _](CARD|CUSTOMER))?|PIN[ _]ENTRY|SENT([ _]TO[ _]TERMINAL)?|INITIATED|STARTED|CARD[ _]READ|READING[ _]CARD|AUTHORIZING|SUBMITTED)$/;
const APPROVED = /^(?:\d+\s+)?(APPROVED|APPROVAL|SUCCESS|SUCCEEDED|CAPTURED|COMPLETED?|PARTIAL(LY)?[ _]APPROVED)\b/;
const DECLINED = /^(?:\d+\s+)?(DECLINED?|DENIED|REJECTED|CARD[ _]DECLINED|INSUFFICIENT)/;
const CANCELLED = /^(?:\d+\s+)?(CANCELL?ED|ABORTED|USER[ _]CANCELL?ED|VOIDED|REVERSED)\b/;
const TIMED_OUT = /^(?:\d+\s+)?(TIME[ _-]?OUT|TIMED[ _]OUT|EXPIRED)\b/;
const FAILED = /^(?:\d+\s+)?(FAIL(ED|URE)?|ERROR|TRANSACTION[ _]FAILED)\b/;

export function readPayarcConnectReply(input: unknown, attempt: PayarcConnectAttempt): PayarcConnectReply | null {
  const result = outcomeSchema.safeParse(flattenReply(input));
  if (!result.success) return null;
  const { traceId: replyTrace, transactionId, status, chargeId, amount, card, error } = result.data;
  if (!sameRef(transactionId, attempt.metadata.payarc_connect_ref) ||
      (attempt.terminal_checkout_id && replyTrace !== attempt.terminal_checkout_id.toLowerCase())) return null;
  // Keep the trace exactly as it was first saved, whatever letter case Payarc uses now.
  const traceId = attempt.terminal_checkout_id ?? replyTrace;

  const outcome = status.trim().toUpperCase().replace(/\s+/g, " ");
  const approvedCents = amount?.approved ?? 0;
  const wrongCurrency = Boolean(amount?.currency && amount.currency !== "USD");
  if (APPROVED.test(outcome) && !/PARTIAL/.test(outcome)) {
    if (!amount || wrongCurrency) return { kind: "unclear", traceId, providerStatus: outcome, check: "CHECK_APPROVED_NO_AMOUNT" };
    if (amount.approved !== attempt.amount_cents) return { kind: "unclear", traceId, providerStatus: outcome, check: "CHECK_APPROVED_AMOUNT_DIFFERS" };
    // The amount charged is what was asked for. A different tip/tax split or a
    // missing charge id is noted, never a reason to leave the order unpaid.
    const split = (amount.tip ?? 0) !== attempt.metadata.payarc_connect_tip_cents || (amount.tax ?? 0) !== attempt.metadata.payarc_connect_tax_cents;
    return { kind: "final", status: "captured", traceId, providerStatus: outcome, chargeId: chargeId ?? `trace:${traceId}`, card,
      ...(chargeId ? split ? { flag: "SPLIT_DIFFERS" } : {} : { flag: "NO_CHARGE_ID" }) };
  }
  // Anything with money approved that isn't a clean approval needs a person.
  if (approvedCents > 0) return { kind: "unclear", traceId, providerStatus: outcome, check: "CHECK_PARTIAL_APPROVAL" };
  if (WORKING.test(outcome)) return { kind: "working", traceId, providerStatus: outcome };
  const confirmedZero = Boolean(amount && amount.approved === 0 && !wrongCurrency);
  if (DECLINED.test(outcome) || /^\d+ DECLINE/.test(outcome)) {
    return confirmedZero || !amount
      ? { kind: "final", status: "failed", traceId, providerStatus: outcome, failureReason: "Payarc declined the reader payment. No amount was approved." }
      : { kind: "unclear", traceId, providerStatus: outcome };
  }
  if (CANCELLED.test(outcome) && (confirmedZero || (!amount && !chargeId))) {
    return { kind: "final", status: "voided", traceId, providerStatus: outcome };
  }
  if (TIMED_OUT.test(outcome) && confirmedZero && error?.code === "TRANSACTION_FAILED") {
    return { kind: "final", status: "failed", traceId, providerStatus: outcome, failureReason: "The reader timed out before a card was used." };
  }
  if (FAILED.test(outcome) && confirmedZero) {
    return { kind: "final", status: "failed", traceId, providerStatus: outcome, failureReason: "Payarc reported the reader payment failed. No amount was approved." };
  }
  // A timeout without a confirmed zero, a duplicate, or a status Payarc never
  // used before: the reader is freed later, the attempt stays under watch.
  return { kind: "unclear", traceId, providerStatus: outcome, ...(/DUP/.test(outcome) ? { check: "CHECK_DUPLICATE" } : {}) };
}

/** Final answers only (approved / declined / cancelled), for callers that record outcomes. */
export function payarcConnectOutcome(input: unknown, attempt: PayarcConnectAttempt) {
  const reply = readPayarcConnectReply(input, attempt);
  if (reply?.kind !== "final") return null;
  const { kind: _kind, ...final } = reply;
  void _kind;
  return final;
}

/** A copy of Payarc's reply that is safe and small enough to keep in the order history. */
export function payarcReplyForRecord(input: unknown, depth = 0): unknown {
  if (input === null || typeof input === "boolean" || typeof input === "number") return input;
  if (typeof input === "string") return input.slice(0, 200);
  if (depth > 4 || typeof input !== "object") return undefined;
  if (Array.isArray(input)) return input.slice(0, 10).map((item) => payarcReplyForRecord(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input).slice(0, 40)) {
    if (/pan|card.?number|track|cvv|cvc|emv|token|secret|password|signature/i.test(key)) continue;
    out[key] = payarcReplyForRecord(value, depth + 1);
  }
  return out;
}

let loginCache: { config: PayarcConnectConfig; token: string; expiresAt: number } | undefined;

export async function payarcConnectAccessToken(config: PayarcConnectConfig, signal = AbortSignal.timeout(8_000)) {
  if (config.connectToken) return config.connectToken;
  if (loginCache && loginCache.expiresAt > Date.now() &&
      loginCache.config.loginMid === config.loginMid && loginCache.config.email === config.email &&
      loginCache.config.loginOrigin === config.loginOrigin && loginCache.config.apiOrigin === config.apiOrigin &&
      loginCache.config.apiToken === config.apiToken && loginCache.config.clientSecret === config.clientSecret) return loginCache.token;
  const response = await fetch(`${config.loginOrigin}/Login`, {
    method: "POST", redirect: "error", cache: "no-store", signal,
    headers: { Authorization: `Bearer ${config.apiToken}`, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ Email: config.email, MID: config.loginMid, ClientSecret: config.clientSecret, SecretKey: config.apiToken }),
  });
  const body = await response.json().catch(() => null);
  const result = z.object({
    ErrorCode: z.literal(0),
    BearerTokenInfo: z.object({ AccessToken: z.string().min(1), ExpiresIn: z.number().nonnegative().optional() }),
  }).safeParse(body);
  if (!response.ok || !result.success) throw new Error("Payarc Connect authentication failed.");
  const { AccessToken: token, ExpiresIn: expiresIn = 0 } = result.data.BearerTokenInfo;
  loginCache = { config, token, expiresAt: Date.now() + Math.max(0, Math.min(45, expiresIn - 10)) * 1000 };
  return token;
}

async function connectRequest(config: PayarcConnectConfig, token: string, path: string, key: string, payload?: object, signal = AbortSignal.timeout(8_000)) {
  const response = await fetch(`${config.apiOrigin}/v3${path}`, {
    method: payload ? "POST" : "GET", redirect: "error", cache: "no-store", signal,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json", "X-Idempotency-Key": key },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  return { ok: response.ok, httpStatus: response.status, body: await response.json().catch(() => null) as unknown };
}

type ConnectResponse = Awaited<ReturnType<typeof connectRequest>>;

function connectSaleOutcome(reply: ConnectResponse | null): { traceId?: string; rejected?: string } {
  if (!reply) return {};
  const result = z.object({
    traceId: z.uuid().optional(),
    response: z.object({ status: z.string().optional(), error: z.object({ code: z.string() }).nullish() }),
  }).safeParse(reply.body);
  const traceId = result.success ? result.data.traceId : undefined;
  if (reply.ok && result.success && result.data.response.status === "SUCCESS" && traceId) return { traceId };
  const code = result.success ? result.data.response.error?.code : undefined;
  if (!reply.ok && code && ["TERMINAL_OFFLINE", "TERMINAL_NOT_ON_V3", "TERMINAL_STATUS_UNAVAILABLE"].includes(code)) return { rejected: code };
  return {};
}

function salePayload(config: PayarcConnectConfig, attempt: PayarcConnectAttempt) {
  const { payarc_connect_ref, payarc_connect_tip_cents: tip, payarc_connect_tax_cents: tax, payarc_connect_serial: terminalId } = attempt.metadata;
  const total = attempt.amount_cents;
  return {
    tenantId: config.mid, terminalId, transactionId: payarc_connect_ref, tenderType: "CREDIT",
    amount: { total, subtotal: total - tip - tax, currency: "USD", tip, tax },
    tipRequestFlag: false, printReceipt: 0,
    callbackURL: `${config.callbackOrigin}/api/payments/payarc-connect/${attempt.id}?key=${callbackKey(config, attempt.id)}`,
  };
}

export function payarcSaleFingerprint(config: PayarcConnectConfig, attempt: PayarcConnectAttempt) {
  return createHash("sha256").update(config.apiOrigin).update(JSON.stringify(salePayload(config, attempt))).digest("hex");
}

export async function sendPayarcConnectSale(config: PayarcConnectConfig, token: string, attempt: PayarcConnectAttempt, signal?: AbortSignal) {
  const payload = salePayload(config, attempt);
  const send = () => connectRequest(config, token, "/transactions/sale", attempt.id, payload, signal).catch(() => null);
  const reply = await send();
  const outcome = connectSaleOutcome(reply);
  if (outcome.traceId || signal) return outcome;
  // Payarc did not dispatch this command or consume its key. Retry it once.
  if (outcome.rejected === "TERMINAL_STATUS_UNAVAILABLE") return connectSaleOutcome(await send());
  if (outcome.rejected) return outcome;
  const proxyRejected = reply?.httpStatus === 403 && reply.body && typeof reply.body === "object" && "cloudflare_error" in reply.body;
  if (!reply || reply.ok || reply.httpStatus >= 500 || [408, 429].includes(reply.httpStatus) || proxyRejected) {
    // The terminal transaction ID, exact payload and idempotency key must stay identical.
    const retry = connectSaleOutcome(await send());
    // A rejection now does not prove the first request was never dispatched.
    return retry.traceId ? retry : {};
  }
  return outcome;
}

export async function readPayarcConnectSale(config: PayarcConnectConfig, token: string, traceId: string, signal?: AbortSignal) {
  const result = await connectRequest(config, token, `/transactions/${traceId}`, randomUUID(), undefined, signal);
  return result.ok ? result.body : null;
}

export async function cancelPayarcConnectSale(config: PayarcConnectConfig, token: string, traceId: string, terminalId: string, key: string = traceId, signal?: AbortSignal) {
  const response = await connectRequest(config, token, `/transactions/${traceId}/cancel`, key, { tenantId: config.mid, terminalId }, signal);
  const confirmed = z.object({ traceId: z.uuid(), response: z.object({ status: z.literal("SUCCESS") }) }).safeParse(response.body);
  return response.ok && confirmed.success && confirmed.data.traceId.toLowerCase() === traceId.toLowerCase();
}

export async function checkPayarcConnectReader(config: PayarcConnectConfig) {
  const token = await payarcConnectAccessToken(config);
  const result = await connectRequest(config, token, `/terminals/${config.serial}/connectivity`, randomUUID());
  const parsed = z.object({ serialNumber: serialSchema.optional(), online: z.boolean().nullable() }).safeParse(result.body);
  if (!result.ok || !parsed.success || (parsed.data.serialNumber && parsed.data.serialNumber !== config.serial)) {
    throw new Error("Payarc Connect could not verify this reader.");
  }
  return parsed.data.online;
}

/** PAXSTORE presence and Payarc Connect presence answer different questions. */
export async function readPayarcReaderStatus(config: PayarcConnectConfig) {
  const token = await payarcConnectAccessToken(config);
  const terminal = `/terminals/${config.serial}`;
  const [presence, hardware] = await Promise.all([
    connectRequest(config, token, `${terminal}/connectivity`, randomUUID()).catch(() => null),
    connectRequest(config, token, `${terminal}/status`, randomUUID()).catch(() => null),
  ]);
  const base = z.object({ serialNumber: serialSchema.optional(), online: z.boolean().nullable() });
  const connected = base.safeParse(presence?.ok ? presence.body : null);
  const device = base.extend({ payarcConnectOnline: z.boolean().nullable().optional() }).safeParse(hardware?.ok ? hardware.body : null);
  const match = (reported: string | undefined) => !reported || reported === config.serial;
  return {
    readerSuffix: config.serial.slice(-4),
    environment: config.environment,
    paxstoreOnline: device.success && match(device.data.serialNumber) ? device.data.online : null,
    connectOnline: connected.success && match(connected.data.serialNumber) ? connected.data.online : null,
    reportedConnectOnline: device.success && match(device.data.serialNumber) ? device.data.payarcConnectOnline ?? null : null,
    connectivityHttp: presence?.httpStatus ?? null,
    statusHttp: hardware?.httpStatus ?? null,
    serialMismatch: (connected.success && !match(connected.data.serialNumber)) || (device.success && !match(device.data.serialNumber)),
  };
}
