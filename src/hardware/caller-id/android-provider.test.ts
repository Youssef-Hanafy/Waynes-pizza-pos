import { afterEach, expect, it, vi } from "vitest";
import { AndroidCallerIdProvider } from "./android-provider";

afterEach(() => vi.unstubAllGlobals());

it("keeps one native listener through the Admin and POS handoff", async () => {
  const bridge = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), onCall: vi.fn(() => vi.fn()) };
  vi.stubGlobal("window", { WaynesNativeHardware: { callerId: bridge } });
  const options = { port: 3520, bindAddress: "0.0.0.0" };
  const admin = new AndroidCallerIdProvider(options);
  const pos = new AndroidCallerIdProvider(options);
  await admin.start();
  await Promise.all([admin.stop(), pos.start()]);
  expect(bridge.start).toHaveBeenCalledOnce();
  expect(bridge.stop).not.toHaveBeenCalled();
  await pos.stop();
  expect(bridge.stop).toHaveBeenCalledOnce();
});
