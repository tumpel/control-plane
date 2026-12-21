import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubIssuePageSchema } from "@tumpel/schemas";
import { installApp } from "./harness/github.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const openIssue = (number: number) => ({
  number,
  title: number === 140 ? "Find the needle" : `issue ${number}`,
  state: "open",
  body: "",
  html_url: `https://github.com/acme/app/${number % 10 === 0 && number !== 140 ? "pull" : "issues"}/${number}`,
  labels: [],
  updated_at: "2026-11-15T09:00:00Z",
  ...(number % 10 === 0 && number !== 140 ? { pull_request: {} } : {}),
});

test("open issues page over GitHub's pages: search finds a later match, a changed limit skips nothing, and the last page ends", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  world.github.openIssues = Array.from({ length: 200 }, (_, index) => openIssue(index + 1));
  const list = async (query: Record<string, string>) => {
    const response = await world.fetch(
      world.owner,
      "GET",
      `/v1/github-connection/repositories/acme/app/issues?${new URLSearchParams(query)}`,
    );
    assert.equal(response.status, 200, await response.clone().text());
    return GitHubIssuePageSchema.parse(await response.json());
  };

  const found = await list({ search: "needle", limit: "5" });
  assert.deepEqual(
    found.items.map(({ issueNumber }) => issueNumber),
    [140],
  );
  assert.equal(found.nextCursor, null);

  const first = await list({ limit: "10" });
  assert.ok(first.nextCursor);
  const second = await list({ limit: "20", after: first.nextCursor });
  const numbers = [...first.items, ...second.items].map(({ issueNumber }) => issueNumber);
  const expected = Array.from({ length: 34 }, (_, index) => index + 1)
    .filter((number) => number % 10 !== 0)
    .slice(0, 30);
  assert.deepEqual(numbers, expected);

  world.github.openIssues = Array.from({ length: 100 }, (_, index) => openIssue(index * 10 + 1));
  const whole = await list({});
  assert.equal(whole.items.length, 100);
  assert.equal(whole.nextCursor, null);

  const minted = world.github.tokenRequests.length;
  const refused = await world.fetch(
    world.owner,
    "GET",
    "/v1/github-connection/repositories/acme/app/issues?after=not-a-cursor",
  );
  assert.equal(refused.status, 400);
  assert.equal(world.github.tokenRequests.length, minted);
});
