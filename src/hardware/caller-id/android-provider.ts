import { isPhoneLineNumber, status, type HardwareStatus, type IncomingCallEvent } from "../types";
import type { NativeCallerIdBridge } from "../native/bridge";
import { CallListeners, type CallerIdProvider } from "./provider";

type ListenerOptions = Parameters<NativeCallerIdBridge["start"]>[0];
type ListenerSession = { users: number; configuration: string | null; ready: Promise<void> };

const sessions = new WeakMap<NativeCallerIdBridge, ListenerSession>();

function retainListener(bridge: NativeCallerIdBridge, options: ListenerOptions) {
  const session = sessions.get(bridge) ?? { users: 0, configuration: null, ready: Promise.resolve() };
  sessions.set(bridge, session);
  session.users++;
  const configuration = JSON.stringify(options);
  if (session.configuration !== configuration) {
    session.configuration = configuration;
    const opening = session.ready.catch(() => undefined).then(() => bridge.start(options));
    session.ready = opening;
    void opening.catch(() => {
      if (session.ready === opening) session.configuration = null;
    });
  }
  return {
    ready: session.ready,
    async release() {
      session.users--;
      if (session.users > 0) return;
      // Admin and POS can hand off in the same navigation commit.
      await Promise.resolve();
      if (session.users > 0) return;
      session.configuration = null;
      session.ready = session.ready.catch(() => undefined).then(() => bridge.stop());
      await session.ready;
    },
  };
}

/**
 * Caller ID from the POS Android app (§19, §52).  The app's native
 * plugin listens on the configured UDP port and src/hardware/native/bridge.ts
 * turns each CallerID.com record into the call shape below; this provider
 * only adapts it to the same IncomingCallEvent the simulator produces.
 */

export class AndroidCallerIdProvider implements CallerIdProvider {
  readonly kind = "android_native" as const;
  private listeners = new CallListeners();
  private detach: (() => Promise<void>) | null = null;

  constructor(private readonly options: ListenerOptions) {}

  private bridge(): NativeCallerIdBridge | undefined {
    return typeof window === "undefined" ? undefined : window.WaynesNativeHardware?.callerId;
  }

  async start() {
    const bridge = this.bridge();
    if (!bridge || this.detach) return;
    const lease = retainListener(bridge, this.options);
    const unsubscribe = bridge.onCall((call) => {
      if (!isPhoneLineNumber(call.line)) return;
      this.listeners.emit({
        id: call.id, line: call.line, phoneNumber: call.phoneNumber, callerName: call.callerName ?? null,
        occurredAt: call.occurredAt, deviceId: call.deviceId, rawPayload: call.raw, source: "android_native",
      });
    });
    this.detach = () => {
      unsubscribe();
      return lease.release();
    };
    await lease.ready;
  }

  async stop() {
    const detach = this.detach;
    this.detach = null;
    await detach?.();
  }

  async getStatus(): Promise<HardwareStatus> {
    const bridge = this.bridge();
    if (!bridge) return status("unavailable", "Not installed", "Android caller ID needs the POS app. This browser cannot listen for the caller ID box.");
    const native = await bridge.status();
    if (native.state === "listening") return status("listening", "Listening", `UDP port ${this.options.port}`);
    if (native.state === "permission_denied") return status("error", "Offline", "Local network permission unavailable");
    return status(native.state === "error" ? "error" : "disconnected", native.state === "error" ? "Error" : "Stopped", native.detail);
  }

  onIncomingCall(callback: (event: IncomingCallEvent) => void) {
    return this.listeners.add(callback);
  }
}
