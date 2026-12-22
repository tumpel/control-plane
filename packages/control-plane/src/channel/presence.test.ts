import assert from "node:assert/strict";
import { test } from "node:test";
import { nextAlarm } from "./presence.ts";

test("ten minutes of heartbeats move the alarm six times, and it always leaves the last heartbeat a full grace", () => {
  const moves: number[] = [];
  let alarm: number | null = null;
  for (let second = 0; second < 600; second += 10) {
    const next = nextAlarm(second * 1000, 90_000, alarm);
    if (next !== null) moves.push(second);
    alarm = next ?? alarm;
    assert.ok(alarm !== null && alarm >= second * 1000 + 90_000);
  }
  assert.deepEqual(moves, [0, 100, 200, 300, 400, 500]);
});
