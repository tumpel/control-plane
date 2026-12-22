import assert from "node:assert/strict";
import { test } from "node:test";
import { stampTurnPoints } from "./turn-metrics.ts";

test("a cost point carries the basis of the credential its turn was handed, else its own, and is dropped when that is not reported", () => {
  const at = "2026-12-22T12:00:00+01:00";
  const sessionId = "session";
  const harness = "ClaudeCode";
  const cost = { metric: "turn.cost", at, value: 61937, sessionId };
  const tokens = { metric: "turn.tokens", at, value: 8, sessionId };
  assert.deepEqual(
    stampTurnPoints(
      [
        { ...cost, turnId: "subscription", dimensions: { harness, hostId: "forged" } },
        { ...cost, turnId: "apiKey", dimensions: { harness } },
        { ...cost, turnId: "gateway", dimensions: { harness } },
        { ...cost, turnId: "noHandover", dimensions: { harness } },
        { ...cost, turnId: "noHandover", dimensions: { harness, costBasis: "NotReported" } },
        { ...tokens, turnId: "gateway", dimensions: { harness, tokenKind: "Input" } },
      ],
      "host",
      new Map([
        ["subscription", ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]],
        ["apiKey", ["ANTHROPIC_API_KEY"]],
        ["gateway", ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]],
      ]),
    ),
    [
      { ...cost, turnId: "subscription", dimensions: { harness, hostId: "host", costBasis: "NotBilled" } },
      { ...cost, turnId: "apiKey", dimensions: { harness, hostId: "host", costBasis: "Billed" } },
      { ...cost, turnId: "noHandover", dimensions: { harness, hostId: "host" } },
      { ...tokens, turnId: "gateway", dimensions: { harness, hostId: "host", tokenKind: "Input" } },
    ],
  );
});
