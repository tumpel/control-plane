import assert from "node:assert/strict";
import { test } from "node:test";
import { advance } from "./claude-setup.ts";

const budgets = {
  claudeSetupUrlBudgetSeconds: 300,
  claudeSetupCodeBudgetSeconds: 600,
  claudeSetupMintBudgetSeconds: 120,
  claudeSetupMintGraceSeconds: 10,
};

test("each phase advances on its own event, fails on its budget with its named reason, and refuses a code out of turn", () => {
  const cases = [
    {
      state: "Starting",
      event: { kind: "Url", signInUrl: "https://claude.ai/oauth/authorize?x=1", userCode: null },
      kind: "Advance",
      next: "AwaitingCode",
      due: 600,
    },
    { state: "AwaitingCode", event: { kind: "Code" }, kind: "Advance", next: "Minting", due: 130 },
    { state: "Minting", event: { kind: "Stored" }, kind: "Complete" },
    { state: "Starting", event: { kind: "Deadline" }, kind: "Fail", reason: "SetupUrlMissing" },
    { state: "AwaitingCode", event: { kind: "Deadline" }, kind: "Fail", reason: "SetupTimedOut" },
    { state: "Minting", event: { kind: "Deadline" }, kind: "Fail", reason: "SetupTimedOut" },
    {
      state: "Minting",
      event: { kind: "BoxFailed", reason: "CodeRejected", detail: "refused" },
      kind: "Fail",
      reason: "CodeRejected",
    },
    { state: "Starting", event: { kind: "Code" }, kind: "Refuse" },
    { state: "Minting", event: { kind: "Code" }, kind: "Refuse" },
    { state: "AwaitingCode", event: { kind: "Stored" }, kind: "Refuse" },
    { state: "Completed", event: { kind: "Code" }, kind: "Refuse" },
    { state: "Failed", event: { kind: "Deadline" }, kind: "Ignore" },
    {
      state: "AwaitingCode",
      event: { kind: "Url", signInUrl: "https://claude.ai/again", userCode: null },
      kind: "Ignore",
    },
  ] as const;
  for (const each of cases) {
    const step = advance("setup-1", "ClaudeCode", each.state, each.event, budgets);
    assert.equal(step.kind, each.kind, `${each.state} on ${each.event.kind}`);
    if (step.kind === "Advance" && "next" in each) {
      assert.equal(step.state, each.next);
      assert.equal(step.dueInSeconds, each.due);
    }
    if (step.kind === "Fail" && "reason" in each) assert.equal(step.reason, each.reason);
  }
});

test("a Codex setup takes no code and completes from AwaitingCode once its box stores the token", () => {
  const cases = [
    {
      state: "Starting",
      event: { kind: "Url", signInUrl: "https://auth.openai.com/codex/device", userCode: "K7QD-3MZP9" },
      kind: "Advance",
    },
    { state: "AwaitingCode", event: { kind: "Code" }, kind: "Refuse" },
    { state: "AwaitingCode", event: { kind: "Stored" }, kind: "Complete" },
    { state: "AwaitingCode", event: { kind: "Deadline" }, kind: "Fail" },
    { state: "Starting", event: { kind: "Stored" }, kind: "Refuse" },
  ] as const;
  for (const each of cases) {
    const step = advance("setup-1", "Codex", each.state, each.event, budgets);
    assert.equal(step.kind, each.kind, `${each.state} on ${each.event.kind}`);
  }
});

test("a Gemini setup takes a code as Claude Code does and waits at most 300 seconds for it", () => {
  const url = { kind: "Url", signInUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1", userCode: null } as const;
  const waiting = advance("setup-1", "Gemini", "Starting", url, budgets);
  assert.deepEqual(waiting, { kind: "Advance", state: "AwaitingCode", dueInSeconds: 300 });
  const short = advance("setup-1", "Gemini", "Starting", url, { ...budgets, claudeSetupCodeBudgetSeconds: 120 });
  assert.deepEqual(short, { kind: "Advance", state: "AwaitingCode", dueInSeconds: 120 });
  const coded = advance("setup-1", "Gemini", "AwaitingCode", { kind: "Code" }, budgets);
  assert.deepEqual(coded, { kind: "Advance", state: "Minting", dueInSeconds: 130 });
  assert.equal(advance("setup-1", "Gemini", "AwaitingCode", { kind: "Stored" }, budgets).kind, "Refuse");
  assert.equal(advance("setup-1", "Gemini", "Minting", { kind: "Stored" }, budgets).kind, "Complete");
  const late = advance("setup-1", "Gemini", "AwaitingCode", { kind: "Deadline" }, budgets);
  assert.ok(late.kind === "Fail" && late.reason === "SetupTimedOut");
});
