import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mock, type TestContext, test } from "node:test";
import {
  EventPageSchema,
  MetricSeriesSetSchema,
  MetricTurnPageSchema,
  PersonaSchema,
  ProblemSchema,
  StartedSessionFromIssueSchema,
  TenantMetricCatalogSchema,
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
  options: { number?: number; merged?: boolean; branch: string; headRepository?: string | null; deliveryId?: string },
) => {
  const { number = 7, merged = true, branch, headRepository = REPOSITORY, deliveryId = newId() } = options;
  const body = JSON.stringify({
    action: "closed",
    number,
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "acme/app", html_url: REPOSITORY },
    pull_request: {
      number,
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
  const tail = EventPageSchema.parse(await (await world.fetch(world.owner, "GET", "/v1/events")).json());
  const mergedPoints = () => world.dataPoints.filter(({ blobs }) => blobs?.[0] === "change.merged");
  return { world, persona, tail, mergedPoints };
};

test("a merged pull request from a session's branch lists one ChangeMerged event and records one change.merged point, also when delivered again", async (t) => {
  const { world, persona, tail, mergedPoints } = await opened(t);
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions/from-issue",
    JSON.stringify({ personaId: persona.personaId, owner: "acme", name: "app", issueNumber: 12, model: "opus" }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { session, issue } = StartedSessionFromIssueSchema.parse(await started.json());

  for (const delivery of [
    { merged: false, branch: issue.branch },
    { branch: "ticket/99-someone-else" },
    { branch: issue.branch, headRepository: "https://github.com/someone/app" },
    { branch: issue.branch, headRepository: null },
  ]) {
    assert.equal((await pullRequest(world, delivery)).status, 204);
  }
  assert.equal(mergedPoints().length, 0);

  const deliveryId = newId();
  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 204);
  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 204);
  assert.equal((await pullRequest(world, { branch: issue.branch })).status, 204);

  const listed = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
  );
  assert.equal(listed.status, 200);
  const { events } = EventPageSchema.parse(await listed.json());
  assert.equal(events.length, 1);
  const [event] = events;
  assert.ok(event?.event === "ChangeMerged");
  assert.deepEqual(
    [event.repository, event.commitRange, event.sessionId],
    [REPOSITORY, `${BASE}..${HEAD}`, session.sessionId],
  );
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
  assert.equal(point.blobs[2], "control-plane");

  const original = globalThis.fetch;
  const analytics = mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== "https://api.cloudflare.com") return original(input, init);
    assert.match(String(init?.body), /blob1 = 'change\.merged' AND blob3 = 'control-plane'/);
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

test("two deliveries of one merge that overlap record one event and one point", async (t) => {
  const { world, persona, tail, mergedPoints } = await opened(t);
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions/from-issue",
    JSON.stringify({ personaId: persona.personaId, owner: "acme", name: "app", issueNumber: 12, model: "opus" }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { issue } = StartedSessionFromIssueSchema.parse(await started.json());

  const answers = await Promise.all([
    pullRequest(world, { branch: issue.branch }),
    pullRequest(world, { branch: issue.branch }),
  ]);

  assert.deepEqual(
    answers.map(({ status }) => status),
    [204, 204],
  );
  const listed = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
  );
  assert.equal(EventPageSchema.parse(await listed.json()).events.length, 1);
  assert.equal(mergedPoints().length, 1);
});

test("a second pull request of the same commit range counts as its own merge", async (t) => {
  const { world, persona, tail, mergedPoints } = await opened(t);
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions/from-issue",
    JSON.stringify({ personaId: persona.personaId, owner: "acme", name: "app", issueNumber: 12, model: "opus" }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { issue } = StartedSessionFromIssueSchema.parse(await started.json());

  assert.equal((await pullRequest(world, { number: 7, branch: issue.branch })).status, 204);
  assert.equal((await pullRequest(world, { number: 8, branch: issue.branch })).status, 204);

  const listed = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
  );
  assert.equal(EventPageSchema.parse(await listed.json()).events.length, 2);
  assert.equal(mergedPoints().length, 2);
});

test("a delivery that failed after its sample was written leaves one event, and its replay adds no second sample", async (t) => {
  const { world, persona, tail, mergedPoints } = await opened(t);
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions/from-issue",
    JSON.stringify({ personaId: persona.personaId, owner: "acme", name: "app", issueNumber: 12, model: "opus" }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { issue } = StartedSessionFromIssueSchema.parse(await started.json());
  const deliveryId = newId();
  t.mock.method(
    world.analytics,
    "writeDataPoint",
    (point: World["dataPoints"][number]) => {
      world.dataPoints.push(point);
      throw new Error("the sample write failed after Analytics Engine took the point");
    },
    { times: 1 },
  );

  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 500);
  assert.equal(mergedPoints().length, 1);

  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 204);
  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 204);
  const listed = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
  );
  assert.equal(EventPageSchema.parse(await listed.json()).events.length, 1);
  assert.equal(mergedPoints().length, 1);
});

test("a host that already declared change.merged differently does not stop a merge or share its points", async (t) => {
  const { world, persona, tail, mergedPoints } = await opened(t);
  const metrics = world.tenantMetrics();
  await (metrics as unknown as { ctx: { unblocked(): Promise<void> } }).ctx.unblocked();
  metrics.record({
    instruments: [{ metric: "change.merged", unit: "1", kind: "Turn", description: "A host's own" }],
    samples: [],
    turns: [
      {
        metric: "change.merged",
        at: new Date().toISOString(),
        value: 3,
        dimensions: { team: "core" },
        turnId: "host-turn-1",
        sessionId: "session-1",
      },
    ],
  });
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions/from-issue",
    JSON.stringify({ personaId: persona.personaId, owner: "acme", name: "app", issueNumber: 12, model: "opus" }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { issue } = StartedSessionFromIssueSchema.parse(await started.json());

  assert.equal((await pullRequest(world, { branch: issue.branch })).status, 204);

  const listed = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
  );
  assert.equal(EventPageSchema.parse(await listed.json()).events.length, 1);
  const points = mergedPoints();
  assert.equal(points.length, 2);
  const builtIn = points.filter(({ blobs }) => blobs?.[2] === "control-plane");
  assert.equal(builtIn.length, 1);
  const hostPoints = points.filter(({ blobs }) => blobs?.[2] === "host-turn-1");
  assert.equal(hostPoints.length, 1);

  const original = globalThis.fetch;
  const analytics = mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== "https://api.cloudflare.com") return original(input, init);
    const body = String(init?.body);
    if (body.includes("ORDER BY at, turnId")) {
      assert.match(body, /blob1 = 'change\.merged'/);
      assert.match(body, /blob3 <> 'control-plane'/);
      assert.match(body, /blob3 != ''/);
      return Response.json({
        data: [
          { at: Date.now(), turnId: "host-turn-1", sessionId: "session-1", value: 3, dimensions: '{"team":"core"}' },
        ],
      });
    }
    assert.match(body, /blob1 = 'change\.merged' AND blob3 = 'control-plane'/);
    return Response.json({ data: [{ bucket: 0, side: 0, bin: 0, weight: 1, total: 1, low: 1, high: 1 }] });
  });
  t.after(() => analytics.mock.restore());
  const from = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const window = new URLSearchParams({
    from: new Date(from).toISOString(),
    to: new Date(from + HOUR_MS).toISOString(),
  });

  const series = await world.fetch(world.owner, "GET", `/v1/metrics/change.merged/series?${window}&bucket=Hour`);
  assert.equal(series.status, 200, await series.clone().text());
  const { series: groups, unit } = MetricSeriesSetSchema.parse(await series.json());
  assert.equal(unit, "{change}");
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.points[0]?.count, 1);

  const turns = await world.fetch(world.owner, "GET", `/v1/metrics/change.merged/turns?${window}`);
  assert.equal(turns.status, 200, await turns.clone().text());
  const page = MetricTurnPageSchema.parse(await turns.json());
  assert.deepEqual(
    page.points.map(({ turnId, sessionId, value, dimensions }) => [turnId, sessionId, value, dimensions]),
    [["host-turn-1", "session-1", 3, { team: "core" }]],
  );
});

test("a host that declared change.merged as a Sample in {change} keeps its catalog facets when a merge adds the marked point", async (t) => {
  const { world, persona, tail, mergedPoints } = await opened(t);
  const metrics = world.tenantMetrics();
  await (metrics as unknown as { ctx: { unblocked(): Promise<void> } }).ctx.unblocked();
  metrics.record({
    instruments: [{ metric: "change.merged", unit: "{change}", kind: "Sample", description: "The host's own merges" }],
    samples: [{ metric: "change.merged", at: new Date().toISOString(), value: 4, dimensions: { team: "core" } }],
    turns: [],
  });
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions/from-issue",
    JSON.stringify({ personaId: persona.personaId, owner: "acme", name: "app", issueNumber: 12, model: "opus" }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { issue } = StartedSessionFromIssueSchema.parse(await started.json());

  assert.equal((await pullRequest(world, { branch: issue.branch })).status, 204);

  const listed = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
  );
  assert.equal(EventPageSchema.parse(await listed.json()).events.length, 1);
  const points = mergedPoints();
  assert.equal(points.length, 2);
  assert.equal(points.filter(({ blobs }) => blobs?.[2] === "control-plane").length, 1);
  assert.equal(points.filter(({ blobs }) => blobs?.[2] === "").length, 1);

  const original = globalThis.fetch;
  const analytics = mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== "https://api.cloudflare.com") return original(input, init);
    assert.match(String(init?.body), /blob1 <> 'change\.merged' OR blob3 <> 'control-plane'/);
    return Response.json({ data: [{ metric: "change.merged", dimensions: '{"team":"core"}' }] });
  });
  t.after(() => analytics.mock.restore());
  const from = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const window = new URLSearchParams({
    from: new Date(from).toISOString(),
    to: new Date(from + HOUR_MS).toISOString(),
  });
  const catalog = await world.fetch(world.owner, "GET", `/v1/metrics?${window}`);
  assert.equal(catalog.status, 200, await catalog.clone().text());
  const { metrics: entries } = TenantMetricCatalogSchema.parse(await catalog.json());
  const [entry] = entries;
  assert.ok(entry?.metric === "change.merged");
  assert.deepEqual(
    [entry.unit, entry.kind, entry.description, entry.facets],
    [
      "{change}",
      "Sample",
      "The host's own merges",
      [{ dimension: "team", values: [{ value: "core", seriesCount: 1 }] }],
    ],
  );
});

test("a merged branch that two sessions started from one issue share is refused and records nothing", async (t) => {
  const { world, persona, tail, mergedPoints } = await opened(t);
  const start = JSON.stringify({
    personaId: persona.personaId,
    owner: "acme",
    name: "app",
    issueNumber: 12,
    model: "opus",
  });
  const first = StartedSessionFromIssueSchema.parse(
    await (await world.fetch(world.owner, "POST", "/v1/sessions/from-issue", start)).json(),
  );
  const second = StartedSessionFromIssueSchema.parse(
    await (await world.fetch(world.owner, "POST", "/v1/sessions/from-issue", start)).json(),
  );
  assert.equal(first.issue.branch, second.issue.branch);

  const refused = await pullRequest(world, { branch: first.issue.branch });
  assert.equal(refused.status, 409, await refused.clone().text());
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(problem.code, "Conflict");
  assert.ok(problem.detail.includes(first.session.sessionId));
  assert.ok(problem.detail.includes(second.session.sessionId));
  assert.ok(problem.fix.includes("one session per issue branch"));
  assert.ok(!problem.fix.toLowerCase().includes("archive"));
  const listed = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
  );
  assert.equal(EventPageSchema.parse(await listed.json()).events.length, 0);
  assert.equal(mergedPoints().length, 0);
});
