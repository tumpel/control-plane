import assert from "node:assert/strict";
import { test } from "node:test";
import { costBasisOf, stampTurnPoints } from "./turn-metrics.ts";

const point = (metric: string, turnId: string, dimensions: Record<string, string>) => ({
  metric,
  at: "2026-12-22T12:00:00+01:00",
  value: 1,
  dimensions,
  turnId,
  sessionId: "session-1",
});

test("the credential a turn was handed decides whether its cost is billed", () => {
  assert.equal(costBasisOf("ClaudeCode", ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]), "NotBilled");
  assert.equal(costBasisOf("ClaudeCode", ["ANTHROPIC_API_KEY"]), "Billed");
  assert.equal(costBasisOf("ClaudeCode", ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]), "NotReported");
  assert.equal(costBasisOf("ClaudeCode", ["GITHUB_TOKEN"]), undefined);
});

test("a cost point carries its turn's basis, a not reported cost is dropped, and every point gets the signed host", () => {
  const stamped = stampTurnPoints(
    [
      point("turn.cost", "subscription", { hostId: "forged" }),
      point("turn.cost", "listPrice", {}),
      point("turn.cost", "unknown", {}),
      point("turn.tokens", "listPrice", { tokenKind: "Input" }),
    ],
    "host-1",
    new Map([
      ["subscription", "NotBilled"],
      ["listPrice", "NotReported"],
    ]),
  );
  assert.deepEqual(
    stamped.map(({ metric, turnId, dimensions }) => [metric, turnId, dimensions]),
    [
      ["turn.cost", "subscription", { hostId: "host-1", costBasis: "NotBilled" }],
      ["turn.cost", "unknown", { hostId: "host-1" }],
      ["turn.tokens", "listPrice", { hostId: "host-1", tokenKind: "Input" }],
    ],
  );
});
