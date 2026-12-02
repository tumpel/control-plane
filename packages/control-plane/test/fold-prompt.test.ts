import assert from "node:assert/strict";
import { test } from "node:test";
import { foldPrompts } from "../src/fold-prompt.ts";

const asIs = (prompt: string): string => prompt;

test("a head with nothing queued passes through unchanged, with its finish applied", () => {
  const head = { turnId: "t1", source: "a send", prompt: "fix the build", goal: null };
  assert.deepEqual(foldPrompts(head, [], asIs, 100), { prompt: "fix the build", folded: [] });
  assert.deepEqual(
    foldPrompts(head, [], (prompt) => `/goal ${prompt}`, 100),
    {
      prompt: "/goal fix the build",
      folded: [],
    },
  );
});

test("queued prompts follow the head in order, each under a header naming its source and turn", () => {
  const head = { turnId: "t1", source: "a send", prompt: "one", goal: null };
  const crew = { turnId: "t2", source: "the events of subscription s1", prompt: "two", goal: null };
  const person = { turnId: "t3", source: "a send", prompt: "three", goal: null };
  const { prompt, folded } = foldPrompts(head, [crew, person], asIs, 1_000);
  assert.equal(
    prompt,
    [
      "Prompt from a send, turn t1:\none",
      "Prompt from the events of subscription s1, turn t2:\ntwo",
      "Prompt from a send, turn t3:\nthree",
    ].join("\n\n---\n\n"),
  );
  assert.deepEqual(
    folded.map((fragment) => fragment.turnId),
    ["t2", "t3"],
  );
});

test("the head's goal wraps the whole prompt and a queued prompt's goal is listed as text", () => {
  const head = { turnId: "t1", source: "a send", prompt: "one", goal: null };
  const queued = { turnId: "t2", source: "a send", prompt: "two", goal: "tests pass" };
  const { prompt } = foldPrompts(head, [queued], (merged) => `/goal ${merged}\n\nDone when: ci is green.`, 1_000);
  assert.equal(
    prompt,
    "/goal Prompt from a send, turn t1:\none\n\n---\n\nPrompt from a send, turn t2:\ntwo\nGoal of this prompt: tests pass\n\nDone when: ci is green.",
  );
});

test("folding stops at the first queued prompt that would push the prompt past the limit, keeping order", () => {
  const head = { turnId: "t1", source: "a send", prompt: "one", goal: null };
  const fits = { turnId: "t2", source: "a send", prompt: "two", goal: null };
  const large = { turnId: "t3", source: "a send", prompt: "x".repeat(200), goal: null };
  const small = { turnId: "t4", source: "a send", prompt: "four", goal: null };
  const { prompt, folded } = foldPrompts(head, [fits, large, small], asIs, 120);
  assert.deepEqual(
    folded.map((fragment) => fragment.turnId),
    ["t2"],
  );
  assert.equal(prompt, "Prompt from a send, turn t1:\none\n\n---\n\nPrompt from a send, turn t2:\ntwo");
});
