import { expect, test } from "bun:test";
import { mayStartTick } from "../src/heartbeat.ts";

test("both browser heartbeats must be under two seconds old", () => {
  expect(mayStartTick(5_000, 4_000, 3_001, true)).toBe(true);
  expect(mayStartTick(5_000, 4_000, 3_000, true)).toBe(false);
  expect(mayStartTick(5_000, 3_000, 4_000, true)).toBe(false);
});

test("a closed transport blocks a tick even with recent heartbeats", () => {
  expect(mayStartTick(5_000, 4_999, 4_999, false)).toBe(false);
});
