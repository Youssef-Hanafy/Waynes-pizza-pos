import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/pos/closeout/route";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/access", () => ({ getCurrentAccess: async () => ({ workspace_id: "workspace", location_id: "location" }) }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: () => true }));
vi.mock("@/lib/payments/config", () => ({ readPaymentConnection: async () => ({ provider: "payarc" }) }));
vi.mock("@/lib/supabase/server", () => ({ createServiceSupabaseClient: () => db, createServerSupabaseClient: () => db }));

/** One close out does it all (owner, 2026-12-11): the server side of Close out the day. */
const day = "2026-12-11";
const card = { order_id: "8ca49992-0c86-4b8f-9251-89c67e7041c0", order_number: "W001880", daily_number: 4, customer_name: "Pat", total_cents: 3030, reason: "not_cashed_out", driver_id: null, driver_name: null };
const settlement = (unfinished: unknown[]) => ({ day, provider: "payarc", cutoff_local: "23:00", past_cutoff: false,
  groups: [{ kind: "reader", count: 6, cents: 21000, tip_cents: 354 }, { kind: "delivery_keyed", count: 7, cents: 23800, tip_cents: 0 }], total_count: 13, total_cents: 44800, unfinished });
let answer: { data: unknown; error: { code: string; message: string } | null } = { data: settlement([]), error: null };
const report = { day, timezone: "America/New_York", sales: {}, tenders: {}, online: {}, in_store: {}, refunds: {}, voids: {}, unpaid: {}, drawer: {}, saved: null };
const rpc = vi.fn(async (name: string, ...rest: unknown[]) => {
  void rest;
  if (name === "wayne_day_card_settlement") return answer;
  if (name === "wayne_day_closeout") return { data: report, error: null };
  if (name === "wayne_owner_tips_paid_out") return { data: 0, error: null };
  return { data: { saved: true }, error: null };
});
const db = { rpc, from: () => { throw new Error("no table reads expected"); } };
const post = (body: Record<string, unknown>) => POST(new Request("https://example.com/api/pos/closeout", {
  method: "POST", headers: { Origin: "https://example.com", "Content-Type": "application/json" },
  body: JSON.stringify({ business_date: day, counted_cash_cents: 10000, note: "", close_drawer: true, ...body }),
}));
const saved = () => rpc.mock.calls.find(([name]) => name === "wayne_save_day_closeout")?.[1] as { payload: Record<string, unknown> } | undefined;

beforeEach(() => { answer = { data: settlement([]), error: null }; rpc.mockClear(); });

describe("Close out the day with delivery tips", () => {
  it("shows the day's cards as one Payarc settlement", async () => {
    const body = await (await GET(new Request(`https://example.com/api/pos/closeout?day=${day}`))).json();
    expect(body.card_settlement).toMatchObject({ provider: "payarc", total_count: 13, total_cents: 44800, cutoff_local: "23:00" });
  });
  it("closes out normally when every delivery tip is on its card", async () => {
    const response = await post({});
    expect(response.status).toBe(200);
    expect(saved()?.payload).toMatchObject({ business_date: day, counted_cash_cents: 10000, note: "" });
    expect(saved()?.payload).not.toHaveProperty("finish_anyway");
  });
  it("refuses to close out while a delivery card still needs its tip, and saves nothing", async () => {
    answer = { data: settlement([card]), error: null };
    const response = await post({});
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.code).toBe("delivery_tips_unfinished");
    expect(body.error).toContain("#4");
    expect(body.unfinished).toHaveLength(1);
    expect(saved()).toBeUndefined();
  });
  it("a manager can close out anyway; the note keeps which tips were not on their cards", async () => {
    answer = { data: settlement([card]), error: null };
    const response = await post({ finish_anyway: true, note: "Driver left early" });
    expect(response.status).toBe(200);
    expect(saved()?.payload.note).toBe("Driver left early Closed out with 1 delivery tip not on the card: #4.");
    expect(saved()?.payload).not.toHaveProperty("finish_anyway");
  });
  it("never blocks the night when the check itself is unavailable", async () => {
    answer = { data: null, error: { code: "PGRST202", message: "missing" } };
    expect((await post({})).status).toBe(200);
    answer = { data: null, error: { code: "57014", message: "timeout" } };
    expect((await post({})).status).toBe(200);
    const body = await (await GET(new Request(`https://example.com/api/pos/closeout?day=${day}`))).json();
    expect(body.card_settlement).toBeUndefined();
  });
});
