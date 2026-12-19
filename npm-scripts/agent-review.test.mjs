import assert from "node:assert/strict";
import { test } from "node:test";
import { approvesOwnPull } from "./agent-review.mjs";

const event = (review, pull = {}) => ({
  review: { state: "commented", user: { login: "tumpel-dev[bot]" }, commit_id: "abc", ...review },
  pull_request: {
    user: { login: "tumpel-dev[bot]" },
    head: { sha: "abc", repo: { full_name: "tumpel/control-plane" } },
    ...pull,
  },
  repository: { full_name: "tumpel/control-plane" },
});

test("approves on the verdict lines reviewers post as a comment on their own pull request", () => {
  for (const body of [
    "Round 1 verdict: approved. No blockers.",
    "**Verdict: APPROVE.** Posted as a comment because GitHub does not let this account approve its own pull request.",
    "## Opus review, round 2, head dea41a8: approved",
    "\n**Opus review, round 2, at `8fe1ff53`: approved.** I am posting this as a comment.\n\nNo blockers.",
    "Approved with follow-up.",
    "**Opus review, round 4, at e35a693a: APPROVED** (posted as a COMMENT because this bot also authored the PR, so GitHub refuses a self-approval)",
  ])
    assert.equal(approvesOwnPull(event({ body })), true, body);
});

test("does not approve on a verdict that asks for changes or has no approval", () => {
  for (const body of [
    "**Opus review, round 1, head 5aaf3822. Verdict: changes requested.**",
    "Changes requested. Round 3 of 3, Opus review of 4b1e556d.",
    "Changes needed before this ships.",
    "Not approved: one blocker.",
    "Nice work.\n\nApproved once the test lands.",
    "",
  ])
    assert.equal(approvesOwnPull(event({ body })), false, body);
});

test("does not approve a review by another account, on an older head, or on a fork", () => {
  const body = "Verdict: approved.";
  assert.equal(approvesOwnPull(event({ body, user: { login: "someone" } })), false);
  assert.equal(approvesOwnPull(event({ body, commit_id: "old" })), false);
  assert.equal(
    approvesOwnPull(event({ body }, { head: { sha: "abc", repo: { full_name: "fork/control-plane" } } })),
    false,
  );
});
