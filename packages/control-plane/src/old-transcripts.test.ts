import assert from "node:assert/strict";
import { test } from "node:test";
import { inLanes, type OldTurn } from "./old-transcripts.ts";

const turnOf = (lines: number, at: number): OldTurn => ({
  tenantId: "tenant",
  sessionId: "session",
  turnId: `turn-${at}`,
  hostId: "host",
  harness: "ClaudeCode",
  firstLineSeq: 1,
  lastLineSeq: lines,
  endedAt: 0,
});

test("every turn is in one of at most twelve lanes, and the longest turn has a lane of its own", () => {
  const turns = [600, ...Array.from({ length: 149 }, (_, at) => 10 + (at % 40))].map(turnOf);
  const lanes = inLanes(turns);
  assert.equal(lanes.length, 12);
  assert.deepEqual(
    lanes.flat().toSorted((one, other) => turns.indexOf(one) - turns.indexOf(other)),
    turns,
  );
  assert.deepEqual(lanes[0], [turns[0]]);
});

test("fewer turns than lanes make a lane each, and no turn makes none", () => {
  assert.equal(inLanes([3, 5].map(turnOf)).length, 2);
  assert.deepEqual(inLanes([]), []);
});
