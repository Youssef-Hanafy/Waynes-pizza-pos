"use client";

import { useEffect } from "react";
import { AndroidCallerIdProvider } from "@/hardware/caller-id";
import { installNativeBridge } from "@/hardware/native/bridge";
import { phoneActions } from "@/stores/phone-store";

export function AdminCallerId({ port, bindAddress, deviceIp }: { port: number; bindAddress: string; deviceIp: string }) {
  useEffect(() => {
    if (!installNativeBridge()) return;
    const provider = new AndroidCallerIdProvider({ port, bindAddress, deviceIp: deviceIp || undefined });
    const off = provider.onIncomingCall(phoneActions.receiveIncomingCall);
    void provider.start().catch((error: unknown) => console.error("[hardware] Admin caller ID failed", error));
    return () => {
      off();
      void provider.stop().catch(() => undefined);
    };
  }, [port, bindAddress, deviceIp]);
  return null;
}
