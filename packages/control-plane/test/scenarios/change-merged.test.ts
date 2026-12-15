import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mock, test } from "node:test";
import { EventPageSchema, MetricSeriesSetSchema, PersonaSchema, StartedSessionFromIssueSchema } from "@tumpel/schemas";
import { newId } from "../../src/id.ts";
import { INSTALLATION_ID, installApp } from "./harness/github.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const WEBHOOK_SECRET = "sessions-webhook-secret";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const HOUR_MS = 3_600_000;

const pullRequest = (world: World, action: string, merged: boolean, branch: string) => {
  const body = JSON.stringify({
    action,
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "acme/app", html_url: "https://github.com/acme/app" },
    pull_request: { merged, head: { ref: branch, sha: HEAD }, base: { sha: BASE } },
  });
  return world.request("/github/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": newId(),
      "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`,
    },
    body,
  });
};

test("a merged pull request from a session's branch lists one ChangeMerged event and records one change.merged point", async (t) => {
  const world = await World.open({
    vars: { METRICS_ACCOUNT_ID: "scenario", METRICS_READ_TOKEN: "scenario" },
  });
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  await world.hostOnline("host-1");
  const [persona] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.ok(persona);
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions/from-issue",
    JSON.stringify({ personaId: persona.personaId, owner: "acme", name: "app", issueNumber: 12, model: "opus" }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { session, issue } = StartedSessionFromIssueSchema.parse(await started.json());

  const tail = EventPageSchema.parse(await (await world.fetch(world.owner, "GET", "/v1/events")).json());

  for (const [action, merged, branch] of [
    ["closed", false, issue.branch],
    ["closed", true, "ticket/99-someone-else"],
    ["opened", false, issue.branch],
  ] as const) {
    assert.equal((await pullRequest(world, action, merged, branch)).status, 204);
  }
  assert.equal(world.dataPoints.filter(({ blobs }) => blobs?.[0] === "change.merged").length, 0);

  assert.equal((await pullRequest(world, "closed", true, issue.branch)).status, 204);

  const listed = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
  );
  assert.equal(listed.status, 200);
  const { events } = EventPageSchema.parse(await listed.json());
  assert.deepEqual(
    events.map((event) =>
      "commitRange" in event ? [event.event, event.repository, event.commitRange, event.sessionId] : null,
    ),
    [["ChangeMerged", "https://github.com/acme/app", `${BASE}..${HEAD}`, session.sessionId]],
  );

  const points = world.dataPoints.filter(({ blobs }) => blobs?.[0] === "change.merged");
  assert.equal(points.length, 1);
  const [point] = points;
  assert.ok(point?.blobs && point.doubles);
  const slots = point.blobs.slice(4).filter((slot) => slot !== "");
  assert.deepEqual(slots, [
    `personaId=${persona.personaId}`,
    `personaName=${persona.name}`,
    "repository=https://github.com/acme/app",
    `sessionId=${session.sessionId}`,
  ]);
  assert.equal(point.doubles[0], 1);

  const original = globalThis.fetch;
  const analytics = mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== "https://api.cloudflare.com") return original(input, init);
    assert.match(String(init?.body), /blob1 = 'change\.merged'/);
    return Response.json({
      data: [
        {
          bucket: 0,
          g0: slots[0],
          side: point.doubles?.[2],
          bin: point.doubles?.[3],
          weight: 1,
          total: 1,
          low: 1,
          high: 1,
        },
      ],
    });
  });
  t.after(() => analytics.mock.restore());
  const from = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const query = new URLSearchParams({
    from: new Date(from).toISOString(),
    to: new Date(from + HOUR_MS).toISOString(),
    bucket: "Hour",
    groupBy: "personaId",
  });
  const series = await world.fetch(world.owner, "GET", `/v1/metrics/change.merged/series?${query}`);
  assert.equal(series.status, 200, await series.clone().text());
  const { series: groups } = MetricSeriesSetSchema.parse(await series.json());
  assert.deepEqual(
    groups.map(({ group, points: counted }) => [group, counted.map(({ count }) => count)]),
    [[{ personaId: persona.personaId }, [1]]],
  );
});
