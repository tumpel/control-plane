import assert from "node:assert/strict";
import { test } from "node:test";
import { approves } from "./agent-review.mjs";

test("approves the comment an app posts on its own pull request when its verdict is approve", () => {
  const bot = { type: "Bot" };
  assert.equal(approves({ user: bot, state: "commented", body: "Round 1 verdict: approved. No blockers." }), true);
  assert.equal(approves({ user: bot, state: "commented", body: "**Verdict: APPROVE.** Posted as a comment." }), true);
  assert.equal(approves({ user: bot, state: "approved", body: "" }), true);
});

test("leaves the status alone for changes requested, a plain comment or a human reviewer", () => {
  const bot = { type: "Bot" };
  assert.equal(approves({ user: bot, state: "commented", body: "Verdict: changes requested." }), false);
  assert.equal(approves({ user: bot, state: "commented", body: "I approve of the naming." }), false);
  assert.equal(approves({ user: bot, state: "commented", body: null }), false);
  assert.equal(approves({ user: bot, state: "changes_requested", body: "Verdict: approve" }), false);
  assert.equal(approves({ user: { type: "User" }, state: "commented", body: "Verdict: approve" }), false);
  assert.equal(approves({ user: { type: "User" }, state: "approved", body: "" }), false);
});
