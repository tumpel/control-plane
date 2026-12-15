import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mock, type TestContext, test } from "node:test";
import {
  EventPageSchema,
  MetricSeriesSetSchema,
  PersonaSchema,
  ProblemSchema,
  StartedSessionFromIssueSchema,
} from "@tumpel/schemas";
import { newId } from "../../src/id.ts";
import { INSTALLATION_ID, installApp } from "./harness/github.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const WEBHOOK_SECRET = "sessions-webhook-secret";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const LANDED = "c".repeat(40);
const HOUR_MS = 3_600_000;
const REPOSITORY = "https://github.com/acme/app";

const pullRequest = (
  world: World,
  options: { merged?: boolean; branch: string; headRepository?: string | null; deliveryId?: string },
) => {
  const { merged = true, branch, headRepository = REPOSITORY, deliveryId = newId() } = options;
  const body = JSON.stringify({
    action: "closed",
    number: 7,
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "acme/app", html_url: REPOSITORY },
    pull_request: {
      number: 7,
      state: "closed",
      merged,
      merge_commit_sha: LANDED,
      head: {
        ref: branch,
        sha: HEAD,
        repo: headRepository === null ? null : { html_url: headRepository },
      },
      base: { ref: "main", sha: BASE },
    },
  });
  return world.request("/github/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`,
    },
    body,
  });
};

const opened = async (t: TestContext) => {
  const world = await World.open({ vars: { METRICS_ACCOUNT_ID: "scenario", METRICS_READ_TOKEN: "scenario" } });
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  await world.hostOnline("host-1");
  const [persona] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.ok(persona);
  const startFromIssue = async () => {
    const started = await world.fetch(
      world.owner,
      "POST",
      "/v1/sessions/from-issue",
      JSON.stringify({ personaId: persona.personaId, owner: "acme", name: "app", issueNumber: 12, model: "opus" }),
    );
    assert.equal(started.status, 200, await started.clone().text());
    return StartedSessionFromIssueSchema.parse(await started.json());
  };
  const tail = EventPageSchema.parse(await (await world.fetch(world.owner, "GET", "/v1/events")).json());
  const mergedEvents = async () => {
    const listed = await world.fetch(
      world.owner,
      "GET",
      `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
    );
    assert.equal(listed.status, 200);
    const { events } = EventPageSchema.parse(await listed.json());
    const found: unknown[][] = [];
    for (const event of events) {
      if ("commitRange" in event) found.push([event.event, event.repository, event.commitRange, event.sessionId]);
    }
    return found;
  };
  const mergedPoints = () => world.dataPoints.filter(({ blobs }) => blobs?.[0] === "change.merged");
  return { world, persona, startFromIssue, mergedEvents, mergedPoints };
};

test("a merged pull request from a session's branch lists one ChangeMerged event and records one change.merged point, also when delivered again", async (t) => {
  const { world, persona, startFromIssue, mergedEvents, mergedPoints } = await opened(t);
  const { session, issue } = await startFromIssue();

  for (const delivery of [
    { merged: false, branch: issue.branch },
    { branch: "ticket/99-someone-else" },
    { branch: issue.branch, headRepository: "https://github.com/someone/app" },
    { branch: issue.branch, headRepository: null },
  ]) {
    assert.equal((await pullRequest(world, delivery)).status, 204);
  }
  assert.deepEqual(await mergedEvents(), []);
  assert.equal(mergedPoints().length, 0);

  const deliveryId = newId();
  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 204);
  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 204);

  assert.deepEqual(await mergedEvents(), [["ChangeMerged", REPOSITORY, `${BASE}..${HEAD}`, session.sessionId]]);
  const points = mergedPoints();
  assert.equal(points.length, 1);
  const [point] = points;
  assert.ok(point?.blobs && point.doubles);
  const slots = point.blobs.slice(4).filter((slot) => slot !== "");
  assert.deepEqual(slots, [
    `personaId=${persona.personaId}`,
    `personaName=${persona.name}`,
    `repository=${REPOSITORY}`,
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

test("a delivery whose metric write failed leaves no event, and its replay records one event and one point", async (t) => {
  const { world, startFromIssue, mergedEvents, mergedPoints } = await opened(t);
  const { session, issue } = await startFromIssue();
  const deliveryId = newId();
  t.mock.method(
    world.tenantMetrics(),
    "recordBuiltIn",
    () => {
      throw new Error("the metrics store is unavailable");
    },
    { times: 1 },
  );

  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 500);
  assert.deepEqual(await mergedEvents(), []);
  assert.equal(mergedPoints().length, 0);

  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 204);
  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 204);
  assert.deepEqual(await mergedEvents(), [["ChangeMerged", REPOSITORY, `${BASE}..${HEAD}`, session.sessionId]]);
  assert.equal(mergedPoints().length, 1);
});

test("a merged branch that two sessions started from one issue share is refused and records nothing", async (t) => {
  const { world, startFromIssue, mergedEvents, mergedPoints } = await opened(t);
  const first = await startFromIssue();
  const second = await startFromIssue();
  assert.equal(first.issue.branch, second.issue.branch);

  const refused = await pullRequest(world, { branch: first.issue.branch });
  assert.equal(refused.status, 409, await refused.clone().text());
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(problem.code, "Conflict");
  assert.ok(problem.detail.includes(first.session.sessionId));
  assert.ok(problem.detail.includes(second.session.sessionId));
  assert.deepEqual(await mergedEvents(), []);
  assert.equal(mergedPoints().length, 0);
});
