import assert from "node:assert/strict";
import { test } from "node:test";
import { WriteCount } from "./soft-limit.ts";

const START = 1_800_000_000_000;

test("a signal that was not stored comes with the next write, and lists the ten largest calls", () => {
  const count = new WriteCount();
  const write = (writes: number, call: string): void =>
    count.add(writes, { client: { kind: "Session", sessionId: "a" }, call }, START);
  for (let call = 1; call <= 12; call += 1) write(call, `call ${call}`);

  assert.equal(count.passed(78), null);
  write(1, "call 12");
  assert.equal(count.passed(78)?.used, 79);
  write(1, "call 12");
  const pass = count.passed(78);
  assert.equal(pass?.used, 80);
  assert.deepEqual(
    pass?.most?.calls.map(({ used }) => used),
    [14, 11, 10, 9, 8, 7, 6, 5, 4, 3],
  );
  count.signalled();
  write(1, "call 12");
  assert.equal(count.passed(78), null);
});
