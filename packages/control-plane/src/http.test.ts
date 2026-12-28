import assert from "node:assert/strict";
import { test } from "node:test";
import { withTimeout } from "./http.ts";

const timers = (): number => process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;

test("a call's timer ends with its answer or its error, and aborts a call that got neither in time", async () => {
  const before = timers();
  const answer = await withTimeout(60_000, async () => {
    assert.equal(timers(), before + 1);
    return "answer";
  });
  assert.equal(answer, "answer");
  await assert.rejects(
    withTimeout(60_000, () => Promise.reject(new Error("refused"))),
    /refused/,
  );
  assert.equal(timers(), before);

  const unanswered = (signal: AbortSignal): Promise<never> =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  await assert.rejects(withTimeout(1, unanswered), { name: "TimeoutError" });
});
