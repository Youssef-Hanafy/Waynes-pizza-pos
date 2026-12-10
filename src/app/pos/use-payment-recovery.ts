"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

const attemptsSchema = z.object({ attempts: z.array(z.object({
  id: z.uuid(), channel: z.enum(["reader", "keyed", "other"]), amount_cents: z.number().int(),
})) });
type Attempt = z.infer<typeof attemptsSchema>["attempts"][number];

export function usePaymentRecovery(orderId: string, testOrder: boolean) {
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const resolvedIds = useRef(new Set<string>());
  const [accepted, setAccepted] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const attemptIds = attempts.map(({ id }) => id).sort().join(",");
  const acknowledged = accepted === attemptIds;
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (testOrder) return;
    try {
      const res = await fetch(`/api/pos/payment-recovery?order=${encodeURIComponent(orderId)}`, {
        cache: "no-store", signal: signal ?? AbortSignal.timeout(5_000),
      });
      if (!res.ok) return;
      const data = attemptsSchema.safeParse(await res.json());
      if (data.success && !signal?.aborted) setAttempts(data.data.attempts.filter(({ id }) => !resolvedIds.current.has(id)));
    } catch { /* the ledger still audits overlapping tenders */ }
  }, [orderId, testOrder]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => { void refresh(controller.signal); }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [refresh]);

  async function post(action: string, paymentId?: string) {
    return fetch("/api/pos/payment-recovery", {
      method: "POST", headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(action === "acknowledge" ? 5_000 : 12_000),
      body: JSON.stringify({ action, order_id: orderId, payment_id: paymentId }),
    });
  }

  async function acknowledge() {
    try {
      if (!(await post("acknowledge")).ok) throw new Error();
      setAccepted(attemptIds);
      setMessage("You can use another payment method. The earlier attempt will still be checked.");
    } catch { setMessage("The register could not save your acknowledgement. Try again."); }
  }

  async function act(request: "check" | "cancel", id: string) {
    try {
      const response = await post(request, id);
      if (!response.ok) throw new Error();
      const result = await response.json();
      setMessage(result.message ?? (result.state === "captured" ? "The earlier payment was approved. Reopen this order to see its current balance."
        : ["voided", "failed", "resolved"].includes(result.state) ? "The earlier attempt is no longer pending." : "The payment outcome is still unknown. You can leave this screen."));
    } catch { setMessage("The outcome could not be verified yet. You can leave this screen."); }
    finally { void refresh(); }
  }

  function resolved(ids: string[]) {
    for (const id of ids) resolvedIds.current.add(id);
    if (ids.length) setAttempts((current) => current.filter(({ id }) => !resolvedIds.current.has(id)));
  }
  return { attempts, acknowledged, needsAcknowledgement: attempts.length > 0 && !acknowledged, message, refresh, acknowledge, act, resolved };
}
