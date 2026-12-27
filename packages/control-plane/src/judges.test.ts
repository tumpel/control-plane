import assert from "node:assert/strict";
import { test } from "node:test";
import { stateOf } from "./judges.ts";

test("a long prompt and a long transcript leave the arbiter the goal, both prompts and the end of the work", () => {
  const long = "x".repeat(200_000);
  const state = stateOf({
    asked: [[{ prompt: `first ${long}`, goal: "all tests pass" }], [{ prompt: `later ${long}` }]],
    transcript: `${long} the last words`,
  });
  assert.equal(state.length, 100_000);
  assert.match(state, /^What the session was asked to do first:\nGoal: all tests pass\nfirst x+\n\n/);
  assert.match(
    state,
    /What its last turn was asked to do:\nlater x+\n\nThe end of its transcript:\nx+ the last words$/,
  );
  assert.equal(stateOf({ asked: [[{ prompt: "p" }]], transcript: "" }).at(-1), "\n");
});
