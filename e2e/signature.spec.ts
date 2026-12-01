import type { PhoneCall } from "../src/lib/phone/schemas";
import { defaultSettings } from "../src/lib/content/schemas";
import { defaultHardwareSettings } from "../src/lib/hardware/schemas";
import { expect, test, type Page } from "@playwright/test";

async function sign(page: Page) {
  const box = await page.locator("canvas").boundingBox();
  await page.mouse.move(box!.x + 30, box!.y + 30);
  await page.mouse.down();
  await page.mouse.move(box!.x + 160, box!.y + 70, { steps: 8 });
  await page.mouse.up();
}

test("Done preserves the signature through a failed send and resends the same ink", async ({ page }) => {
  const answers: Array<{ signature_svg: string }> = [];
  await page.route("**/fixture/read", route => route.fulfill({ json: { found: true, register_online: true, state: { phase: "sign", request_id: "sign-1" } } }));
  await page.route("**/fixture/respond", route => {
    answers.push(route.request().postDataJSON());
    return route.fulfill({ status: answers.length === 1 ? 503 : 200, json: {} });
  });
  await page.goto("/");
  await page.mouse.click(10, 10);
  await sign(page);
  await page.getByRole("button", { name: /^Done/ }).click();
  await expect(page.getByText("That didn't go through. Please tap again.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Done/ })).toBeEnabled();
  await page.waitForTimeout(1100); // A successful poll must not erase the send error.
  await expect(page.getByText("That didn't go through. Please tap again.")).toBeVisible();
  await page.getByRole("button", { name: /^Done/ }).click();
  await expect(page.getByText("One moment…", { exact: true })).toBeVisible();
  expect(answers).toHaveLength(2);
  expect(answers[1].signature_svg).toBe(answers[0].signature_svg);
});

test("a new signature request resets ink and Done even without a phase change", async ({ page }) => {
  let request = "sign-1";
  await page.route("**/fixture/read", route => route.fulfill({ json: { found: true, register_online: true, state: { phase: "sign", request_id: request } } }));
  await page.goto("/");
  await page.mouse.click(10, 10);
  await sign(page);
  request = "sign-2";
  await expect(page.getByRole("button", { name: /^Done/ })).toBeDisabled();
});

test("register refresh during signature save keeps the request and finishes once", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { asks: 0, thanks: 0 });
    window.addEventListener("fixture:ask", () => { (window as unknown as { asks: number }).asks++; });
    window.addEventListener("fixture:thanks", () => { (window as unknown as { thanks: number }).thanks++; });
  });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let saves = 0;
  await page.route("**/api/pos/orders/*/signature", async route => { saves++; await held; await route.fulfill({ json: { saved: true } }); });
  await page.goto("/register");
  await expect.poll(() => page.evaluate(() => (window as unknown as { asks: number }).asks)).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("fixture:answer", { detail: { signature_svg: '<svg><path d="M1 1L2 2"/></svg>' } })));
  await expect(page.getByText("Saving the signature…", { exact: true })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("fixture:refresh")));
  release();
  await expect(page.getByText("Revision 1 · Finished 2")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { asks: number }).asks)).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { thanks: number }).thanks)).toBe(1);
  expect(saves).toBe(1);
});

for (const automatic of [false, true]) {
  test(`${automatic ? "automatic signature submission" : "Done"} sends once and waits for register confirmation`, async ({ page }) => {
    let phase = "sign";
    let sends = 0;
    await page.route("**/fixture/read", route => route.fulfill({ json: { found: true, register_online: true, state: { phase, request_id: "sign-1" } } }));
    await page.route("**/fixture/respond", route => { sends++; return route.fulfill({ json: {} }); });
    await page.goto("/");
    await page.mouse.click(10, 10);
    await sign(page);
    if (!automatic) await page.getByRole("button", { name: /^Done/ }).click();
    await expect(page.getByText("One moment…", { exact: true })).toBeVisible();
    await expect(page.getByText("Thank you!", { exact: true })).not.toBeVisible();
    phase = "thanks";
    await expect(page.getByText("Thank you!", { exact: true })).toBeVisible();
    expect(sends).toBe(1);
  });
}


test("a waiting signature asks for help instead of leaving the customer on One moment", async ({ page }) => {
  await page.clock.install();
  let phase = "sign";
  await page.route("**/fixture/read", route => route.fulfill({ json: {
    found: true, register_online: true, state: { phase, request_id: "sign-1" },
    response: { kind: "signature", request_id: "sign-1" },
  } }));
  await page.goto("/");
  await page.mouse.click(10, 10);
  await expect(page.getByText("One moment…", { exact: true })).toBeVisible();
  await page.clock.runFor(13_000);
  await expect(page.getByText("Please let the cashier know you signed.", { exact: true })).toBeVisible();
  phase = "thanks";
  await page.clock.runFor(6000);
  await expect(page.getByText("Thank you!", { exact: true })).toBeVisible();
});

test("live display events refresh immediately, avoid idle polling, and recover after disconnect", async ({ page }) => {
  let phase = "idle", reads = 0;
  await page.clock.install();
  await page.route("**/fixture/read", route => { reads++; return route.fulfill({ json: { found: true, register_online: true, state: { phase, request_id: "event-tip" } } }); });
  await page.goto("/");
  await expect(page.getByText("Welcome to", { exact: true })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("fixture:connection", { detail: true })));
  await expect.poll(() => reads).toBeGreaterThan(1);
  const initial = reads;
  await page.clock.runFor(20_000);
  expect(reads).toBe(initial);
  phase = "tip";
  await page.evaluate(() => window.dispatchEvent(new Event("fixture:display")));
  await expect(page.getByText("Add a tip?", { exact: true })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("fixture:connection", { detail: false })));
  const disconnected = reads;
  phase = "thanks";
  await page.clock.runFor(1800);
  await expect(page.getByText("Thank you!", { exact: true })).toBeVisible();
  expect(reads).toBeGreaterThan(disconnected);
});

const runtime = {
  menu: [], settings: defaultSettings, hardware: defaultHardwareSettings, keyedCardConfig: null,
  callerIdEnabled: true, deliveryEnabled: true, canManageDiscount: true, canManageHardware: true,
  canCloseOut: true, canManageOrders: true, canOpenAdmin: true, profileId: "test-cashier", staffName: "Cashier",
};

test("menu notifications wait through checkout and do not overwrite activity started during a fetch", async ({ page }) => {
  await page.clock.install();
  let reads = 0, hold = false, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/pos/runtime", async route => {
    reads++;
    if (hold) await held;
    await route.fulfill({ json: { build: "fixture-build", data: { ...runtime, workspaceName: `Menu revision ${reads}` } } });
  });
  await page.goto("/runtime");
  await expect(page.getByText("Original menu")).toBeVisible();
  await page.evaluate(() => {
    window.dispatchEvent(new Event("fixture:busy"));
    window.dispatchEvent(new CustomEvent("fixture:connection", { detail: true }));
    window.dispatchEvent(new Event("fixture:runtime"));
  });
  await page.clock.runFor(5000);
  expect(reads).toBe(0);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture:idle")));
  await page.clock.runFor(1000);
  await expect(page.getByText("Menu revision 1")).toBeVisible();
  await page.clock.runFor(300_000);
  expect(reads).toBe(1); // normal fallback is fifteen minutes
  hold = true;
  await page.evaluate(() => window.dispatchEvent(new Event("fixture:runtime")));
  await page.clock.runFor(1000);
  await expect.poll(() => reads).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture:busy")));
  release();
  await page.waitForTimeout(50);
  await expect(page.getByText("Menu revision 1")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("fixture:idle")));
  await page.clock.runFor(15_000);
  await expect(page.getByText("Menu revision 3")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("fixture:connection", { detail: false })));
  await page.clock.runFor(15_000);
  await expect(page.getByText("Menu revision 4")).toBeVisible();
  await page.clock.runFor(61_000);
  await expect(page.getByText("Menu revision 5")).toBeVisible();
});


test("both registers refresh after a menu save while the busy register finishes its ticket", async ({ page, browser, baseURL }) => {
  const second = await browser.newContext();
  try {
    const other = await second.newPage();
    for (const register of [page, other]) {
      await register.clock.install();
      await register.route("**/api/pos/runtime", (route) => route.fulfill({
        json: { build: "fixture-build", data: { ...runtime, workspaceName: "Calzone menu saved" } },
      }));
      await register.goto(`${baseURL}/runtime`);
      await expect(register.getByText("Original menu")).toBeVisible();
    }
    await other.evaluate(() => window.dispatchEvent(new Event("fixture:busy")));
    for (const register of [page, other]) {
      await register.evaluate(() => window.dispatchEvent(new Event("fixture:runtime")));
      await register.clock.runFor(1_000);
    }
    await expect(page.getByText("Calzone menu saved")).toBeVisible();
    await expect(other.getByText("Original menu")).toBeVisible();
    await other.evaluate(() => window.dispatchEvent(new Event("fixture:idle")));
    await other.clock.runFor(1_000);
    await expect(other.getByText("Calzone menu saved")).toBeVisible();
  } finally {
    await second.close();
  }
});


test("a native call received in Admin is available when the POS opens", async ({ page }) => {
  let saved: PhoneCall | undefined;
  await page.addInitScript(() => {
    window.WaynesAndroid = {
      info: () => "{}",
      printerSend: () => {},
      callerIdStart: (id) => {
        window.__waynesNativeResult?.(id, true, "", "");
        document.documentElement.dataset.callerListening = "true";
      },
      callerIdStop: (id) => window.__waynesNativeResult?.(id, true, "", ""),
      callerIdStatus: () => '{"state":"listening"}',
    };
  });
  await page.route("**/api/phone/events", async (route) => {
    const incoming = route.request().postDataJSON();
    saved = {
      id: "00000000-0000-4000-8000-000000000031",
      event_key: incoming.event_key, line_number: incoming.line_number, device_id: incoming.device_id,
      caller_number: incoming.caller_number, caller_number_raw: incoming.caller_number, caller_name: incoming.caller_name,
      started_at: incoming.occurred_at, ended_at: null, status: "incoming", simulated: false, customer_id: null,
      claimed_by_id: null, claimed_by_name: null, claimed_terminal: "", claimed_at: null, order_id: null,
      order_number: null, daily_number: null, matches: [],
    };
    await route.fulfill({ status: 201, json: { ok: true, call: saved } });
  });
  await page.route("**/api/phone/board", (route) => route.fulfill({
    json: {
      expire_minutes: 10, server_time: new Date().toISOString(), recent: [],
      lines: [{ line_number: 1, label: "Line 1", phone_number: "", call: saved ?? null }],
    },
  }));
  await page.goto("/phone-admin");
  await expect(page.locator("html")).toHaveAttribute("data-caller-listening", "true");
  await page.evaluate(() => {
    window.__waynesNativePacket?.("^^<U>000001<S>000002$01 I S 0000 G A0 12/01 12:00 PM 5085550111 TEST CUSTOMER", "127.0.0.1", Date.now());
  });
  await expect.poll(() => saved?.caller_number).toBe("5085550111");
  await page.getByRole("link", { name: "Back to POS" }).click();
  await expect(page.getByText("Phone (1)", { exact: true })).toBeVisible();
});


test("the browser register finds a new call without a Realtime notification", async ({ page }) => {
  let revision = "1";
  let reads = 0;
  const call: PhoneCall = {
    id: "00000000-0000-4000-8000-000000000032", event_key: "fixture-phone-revision-2",
    line_number: 1, device_id: "fixture", caller_number: "5085550111", caller_number_raw: "5085550111",
    caller_name: "Test Caller", started_at: new Date().toISOString(), ended_at: null, status: "incoming",
    simulated: false, customer_id: null, claimed_by_id: null, claimed_by_name: null, claimed_terminal: "",
    claimed_at: null, order_id: null, order_number: null, daily_number: null, matches: [],
  };
  await page.clock.install();
  await page.route("**/fixture-phone-revision", (route) => route.fulfill({ body: revision }));
  await page.route("**/api/phone/board", (route) => {
    reads++;
    return route.fulfill({ json: {
      expire_minutes: 10, server_time: call.started_at, recent: [],
      lines: [{ line_number: 1, label: "Line 1", phone_number: "", call: revision === "2" ? call : null }],
    } });
  });
  await page.goto("/phone-browser");
  await expect.poll(() => reads).toBe(1);
  await expect(page.getByText("No waiting calls")).toBeVisible();
  await page.clock.runFor(4_000);
  expect(reads).toBe(1);

  revision = "2";
  await page.clock.runFor(3_000);
  await expect(page.getByText("Phone (1)", { exact: true })).toBeVisible();

  revision = "3";
  await page.clock.runFor(3_000);
  await expect(page.getByText("No waiting calls")).toBeVisible();
});
