import assert from "node:assert/strict";
import { test } from "node:test";
import { type FoldCandidate, foldPrompts, type PromptFragment } from "../src/fold-prompt.ts";

const asIs = (prompt: string): string => prompt;

const queue = (fragments: PromptFragment[], accepted: string[]): (() => FoldCandidate | null) => {
  let at = 0;
  return () => {
    const fragment = fragments[at];
    at += 1;
    return fragment === undefined ? null : { fragment, accept: () => accepted.push(fragment.turnId) };
  };
};

test("a head with nothing queued passes through unchanged, with its finish applied", () => {
  const head = { turnId: "t1", source: "a send", prompt: "fix the build", goal: null };
  assert.equal(foldPrompts(head, queue([], []), asIs, 100), "fix the build");
  assert.equal(
    foldPrompts(head, queue([], []), (prompt) => `/goal ${prompt}`, 100),
    "/goal fix the build",
  );
});

test("queued prompts follow the head in order, each under a header naming its source and turn", () => {
  const head = { turnId: "t1", source: "a send", prompt: "one", goal: null };
  const crew = { turnId: "t2", source: "the events of subscription s1", prompt: "two", goal: null };
  const person = { turnId: "t3", source: "a send", prompt: "three", goal: null };
  const accepted: string[] = [];
  assert.equal(
    foldPrompts(head, queue([crew, person], accepted), asIs, 1_000),
    [
      "Prompt from a send, turn t1:\none",
      "Prompt from the events of subscription s1, turn t2:\ntwo",
      "Prompt from a send, turn t3:\nthree",
    ].join("\n\n---\n\n"),
  );
  assert.deepEqual(accepted, ["t2", "t3"]);
});

test("the head's goal wraps the whole prompt and a queued prompt's goal is listed as text", () => {
  const head = { turnId: "t1", source: "a send", prompt: "one", goal: null };
  const queued = { turnId: "t2", source: "a send", prompt: "two", goal: "tests pass" };
  assert.equal(
    foldPrompts(head, queue([queued], []), (merged) => `/goal ${merged}\n\nDone when: ci is green.`, 1_000),
    "/goal Prompt from a send, turn t1:\none\n\n---\n\nPrompt from a send, turn t2:\ntwo\nGoal of this prompt: tests pass\n\nDone when: ci is green.",
  );
});

test("a goal prompt folds a queued prompt that brings it to exactly the limit, and refuses one a character longer", () => {
  const goal = (merged: string): string => `/goal ${merged}\n\nDone when: ci is green.`;
  const head = { turnId: "t1", source: "a send", prompt: "one", goal: null };
  const exact = goal("Prompt from a send, turn t1:\none\n\n---\n\nPrompt from a send, turn t2:\ntwo").length;
  const fits = { turnId: "t2", source: "a send", prompt: "two", goal: null };
  const accepted: string[] = [];
  assert.equal(foldPrompts(head, queue([fits], accepted), goal, exact).length, exact);
  assert.deepEqual(accepted, ["t2"]);

  const over = { turnId: "t2", source: "a send", prompt: "twoo", goal: null };
  const refused: string[] = [];
  assert.equal(foldPrompts(head, queue([over], refused), goal, exact), goal("one"));
  assert.deepEqual(refused, []);
});

test("folding stops at the first queued prompt that does not fit or is held, and asks for no candidate after it", () => {
  const head = { turnId: "t1", source: "a send", prompt: "one", goal: null };
  const fits = { turnId: "t2", source: "a send", prompt: "two", goal: null };
  const large = { turnId: "t3", source: "a send", prompt: "x".repeat(200), goal: null };
  const small = { turnId: "t4", source: "a send", prompt: "four", goal: null };
  const accepted: string[] = [];
  let asked = 0;
  const next = queue([fits, large, small], accepted);
  const counted = (): FoldCandidate | null => {
    asked += 1;
    return next();
  };
  assert.equal(
    foldPrompts(head, counted, asIs, 120),
    "Prompt from a send, turn t1:\none\n\n---\n\nPrompt from a send, turn t2:\ntwo",
  );
  assert.deepEqual([accepted, asked], [["t2"], 2]);
});
