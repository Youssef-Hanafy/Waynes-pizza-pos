"use client";

import { useEffect, useRef, useState } from "react";
import type { CheckoutPaymentConfig } from "@/lib/payments/schemas";
import type { Tokenizer } from "./square-card-field";
import { payarcFieldsDocument } from "@/lib/payments/payarc-fields";
import { uuid } from "@/lib/uuid";

export function PayarcCardField({ config, onReady, onStatus, compact = false }: {
  compact?: boolean;
  config: Extract<CheckoutPaymentConfig, { provider: "payarc" }>;
  onReady: (tokenizer: Tokenizer | null) => void; onStatus?: (message: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [document, setDocument] = useState("");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [reloadRequired, setReloadRequired] = useState(false);
  const [height, setHeight] = useState(compact ? 178 : 274);
  useEffect(() => {
    const channel = uuid();
    const recover = () => {
      // Each iframe owns a Payarc session. Retire it so a late callback cannot
      // be mistaken for the answer to the customer's next submission.
      onReady(null);
      setReloadRequired(false);
      setRevision((current) => current + 1);
    };
    let pending: { resolve: (value: { token: string; verificationToken: null }) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
    function message(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow || event.origin !== window.location.origin || event.data?.channel !== channel) return;
      if (event.data.type === "resize" && typeof event.data.height === "number" && Number.isFinite(event.data.height)) {
        setHeight(Math.max(compact ? 178 : 200, Math.min(1200, Math.ceil(event.data.height) + 2)));
      } else if (event.data.type === "ready") {
        onReady(() => new Promise((resolve, reject) => {
          if (pending) { reject(new Error("Card entry is already processing.")); return; }
          const timer = setTimeout(() => {
            pending = null;
            const message = "Card entry timed out. Re-enter your card details to try again.";
            setError(message);
            recover();
            reject(new Error(message));
          }, 30_000);
          pending = { resolve, reject, timer };
          frame.current?.contentWindow?.postMessage({ channel, type: "tokenize" }, window.location.origin);
        }));
      } else if (event.data.type === "token" && typeof event.data.token === "string" && pending) {
        clearTimeout(pending.timer); pending.resolve({ token: event.data.token, verificationToken: null }); pending = null; setError("");
      } else if (event.data.type === "error") {
        const text = typeof event.data.message === "string" ? event.data.message : "Check the card details.";
        if (pending) { clearTimeout(pending.timer); pending.reject(new Error(text)); pending = null; }
        if (event.data.restart === true) {
          onReady(null);
          setReloadRequired(true);
        }
        setError(text); onStatus?.(text);
      }
    }
    window.addEventListener("message", message);
    queueMicrotask(() => setDocument(payarcFieldsDocument(config.client_id, config.environment, channel, window.location.origin, compact)));
    return () => { window.removeEventListener("message", message); onReady(null); if (pending) { clearTimeout(pending.timer); pending.reject(new Error("Card entry closed.")); } };
  }, [compact, config.client_id, config.environment, onReady, onStatus, revision]);
  return <div>
    <iframe className="block w-full rounded-xl border border-wayne-border bg-white" style={{ height }} ref={frame} srcDoc={document || undefined} title="Secure Payarc card details" />
    {error ? <p role="alert" className="text-sm font-bold text-wayne-alert">{error}</p> : null}
    {reloadRequired ? <button className="mt-2 min-h-11 font-bold underline" type="button" onClick={() => {
      setReloadRequired(false);
      setError("");
      setRevision((current) => current + 1);
    }}>Reload secure card entry</button> : null}
    <p className="mt-2 text-xs text-wayne-muted">Card details go directly to Payarc. Wayne&apos;s receives a payment token.</p>
  </div>;
}
