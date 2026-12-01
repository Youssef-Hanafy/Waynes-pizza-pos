import { expect, it, vi } from "vitest";
import { createPhoneBoardRefresh } from "./board-refresh";

it("finds a missed ring and later claim with revision checks alone", async () => {
  const readRevision = vi.fn<() => Promise<string | null>>().mockResolvedValue("7");
  const refresh = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const board = createPhoneBoardRefresh({ readRevision, refresh });
  await board.check();
  await board.check();
  expect(refresh).toHaveBeenCalledTimes(1);

  readRevision.mockResolvedValue("8");
  await board.check();
  expect(refresh).toHaveBeenCalledTimes(2);
  readRevision.mockResolvedValue("9");
  refresh.mockResolvedValueOnce(false);
  await board.check();
  await board.check();
  expect(refresh).toHaveBeenCalledTimes(4);

  board.stop();
  readRevision.mockResolvedValue("10");
  await board.check();
  expect(refresh).toHaveBeenCalledTimes(4);
});

it("uses the board endpoint at a bounded rate when Supabase cannot be reached directly", async () => {
  let now = 0;
  const readRevision = vi.fn<() => Promise<string | null>>().mockRejectedValue(new Error("Network blocked"));
  const refresh = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const board = createPhoneBoardRefresh({ readRevision, refresh, now: () => now });
  await board.check();
  now = 3_000;
  await board.check();
  expect(refresh).toHaveBeenCalledTimes(1);
  now = 9_000;
  await board.check();
  expect(refresh).toHaveBeenCalledTimes(2);
});
