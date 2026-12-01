import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ownerId, startTipPostgres } from "./helpers/tip-postgres";
import { callActionResultSchema, phoneBoardSchema, posCallRecordedSchema } from "@/lib/phone/schemas";

let db: Awaited<ReturnType<typeof startTipPostgres>>;
beforeAll(async () => { db = await startTipPostgres(); }, 60_000);
afterAll(async () => { await db?.stop(); });

async function asRegister(sql: string, args: unknown[] = []) {
  const client = await db.connect();
  try {
    await client.query("begin; set local role authenticated");
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [ownerId]);
    const result = await client.query(sql, args);
    await client.query("commit");
    return result.rows[0].value;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    await db.disconnect(client);
  }
}

it("shares one ring between two registers that use the same login and lets either register handle it", async () => {
  const keyOne = randomUUID();
  const keyTwo = randomUUID();
  const registerOne = randomUUID();
  const registerTwo = randomUUID();
  const payload = {
    line_number: 1, caller_number: "5085550181", caller_name: "Test Caller",
    device_id: "caller-box", source: "android_native", occurred_at: new Date().toISOString(),
  };
  const revision = async () => Number(await asRegister(
    "select coalesce((select revision from public.pos_refresh_signals where topic = 'phone' and signal_key = ''), 0) as value",
  ));
  const beforeRing = await revision();
  const recorded = (await Promise.all([
    asRegister("select public.wayne_pos_record_call($1) as value", [{ ...payload, event_key: keyOne }]),
    asRegister("select public.wayne_pos_record_call($1) as value", [{ ...payload, event_key: keyTwo }]),
  ])).map((result) => posCallRecordedSchema.parse(result));
  expect(recorded.map((result) => result.duplicate).sort()).toEqual([false, true]);
  expect(recorded[0].call_id).toBe(recorded[1].call_id);
  expect(await revision()).toBe(beforeRing + 1);
  const callId = recorded[0].call_id;
  const board = async () => phoneBoardSchema.parse(await asRegister("select public.wayne_phone_board() as value"));
  for (const result of await Promise.all([board(), board()])) {
    expect(result.lines[0].call).toMatchObject({ id: callId, caller_name: "Test Caller", status: "incoming" });
  }

  const action = async (name: string, device: string, force = false) => callActionResultSchema.parse(await asRegister(
    "select public.wayne_phone_call_action($1, $2, $3, $4, $5) as value", [callId, name, "Counter", force, device],
  ));
  expect(await action("claim", registerTwo)).toMatchObject({ ok: true, call: { claimed_device_id: registerTwo, status: "selected" } });
  expect(await action("start_order", registerOne)).toMatchObject({ ok: false, reason: "claimed" });
  expect(await action("dismiss", registerOne)).toMatchObject({ ok: false, reason: "claimed" });
  expect(await action("start_order", registerTwo)).toMatchObject({ ok: true, call: { status: "order_started" } });
  expect((await board()).lines[0].call).toMatchObject({ claimed_device_id: registerTwo, status: "order_started" });
  expect(await action("start_order", registerOne, true)).toMatchObject({ ok: true, call: { claimed_device_id: registerOne } });
  expect(await action("release", registerOne)).toMatchObject({ ok: true, call: { status: "incoming", claimed_device_id: null } });
  expect(await action("dismiss", registerTwo)).toMatchObject({ ok: true, call: { status: "dismissed" } });
  expect((await board()).lines[0].call).toBeNull();
  expect(await revision()).toBeGreaterThan(beforeRing + 1);
});
