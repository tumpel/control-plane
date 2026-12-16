import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { type TestContext, test } from "node:test";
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
const REPOSITORY = "https://github.com/acme/app";

const pullRequest = (
  world: World,
  options: {
    number?: number;
    merged?: boolean;
    branch: string;
    headRepository?: string | null;
    deliveryId?: string;
    mergedAt?: string;
  },
) => {
  const {
    number = 7,
    merged = true,
    branch,
    headRepository = REPOSITORY,
    deliveryId = newId(),
    mergedAt = new Date().toISOString(),
  } = options;
  const body = JSON.stringify({
    action: "closed",
    number,
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "acme/app", html_url: REPOSITORY },
    pull_request: {
      number,
      state: "closed",
      merged,
      merged_at: mergedAt,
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
  const mergedAt = new Date().toISOString();
  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId, mergedAt })).status, 204);
  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId, mergedAt })).status, 204);
  assert.equal((await pullRequest(world, { branch: issue.branch, mergedAt })).status, 204);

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
    "model=opus",
    `personaId=${persona.personaId}`,
    `personaName=${persona.name}`,
    `pull=7`,
    `repository=${REPOSITORY}`,
    `sessionId=${session.sessionId}`,
  ]);
  assert.equal(point.doubles[0], 1);
  assert.equal(point.blobs[2], "control-plane");

  const { blobs, doubles } = point;
  assert.ok(blobs !== undefined && doubles !== undefined);
  const outbound = globalThis.fetch.bind(globalThis);
  const day = 86_400_000;
  const from = new Date(Date.now() - 7 * day).toISOString().replace("Z", "+00:00");
  const to = new Date(Date.now() + day).toISOString().replace("Z", "+00:00");
  const firstBucket = Math.floor(Date.parse(from) / day) * day;
  const at = doubles[1];
  assert.ok(at !== undefined);
  const bucket = Math.floor((at - firstBucket) / day);
  const personaSlot = blobs.slice(4).find((slot) => slot.startsWith("personaId="));
  assert.ok(personaSlot);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("api.cloudflare.com/client/v4/accounts/") || !url.includes("analytics_engine/sql")) {
      return outbound(input, init);
    }
    const row = {
      bucket,
      g0: personaSlot,
      side: doubles[2],
      bin: doubles[3],
      weight: 1,
      total: doubles[0],
      low: doubles[0],
      high: doubles[0],
    };
    return Promise.resolve(
      new Response(JSON.stringify({ data: [row] }), { status: 200, headers: { "content-type": "application/json" } }),
    );
  });
  const queried = await world.fetch(
    world.owner,
    "GET",
    `/v1/metrics/change.merged/series?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&bucket=Day&groupBy=personaId`,
  );
  assert.equal(queried.status, 200, await queried.clone().text());
  const set = MetricSeriesSetSchema.parse(await queried.json());
  assert.equal(set.metric, "change.merged");
  assert.equal(set.series.length, 1);
  assert.deepEqual(set.series[0]?.group, { personaId: persona.personaId });
  assert.equal(set.series[0]?.points.length, 1);
  const [seriesPoint] = set.series[0]?.points ?? [];
  assert.ok(seriesPoint);
  assert.equal(seriesPoint.count, 1);
  assert.equal(seriesPoint.sum, 1);
  const mergedBucketStart = Math.floor(Date.parse(mergedAt) / day) * day;
  assert.equal(
    Date.parse(seriesPoint.bucketStart),
    mergedBucketStart,
    "the series point sits in the fixed UTC day the merge fixture's merged_at implies",
  );
  assert.equal(Date.parse(seriesPoint.bucketStart), firstBucket + bucket * day);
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

test("a delivery whose sample write fails before Analytics Engine accepts it is recovered by its replay", async (t) => {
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
    () => {
      throw new Error("the sample write failed before Analytics Engine accepted the point");
    },
    { times: 1 },
  );

  assert.equal((await pullRequest(world, { branch: issue.branch, deliveryId })).status, 500);
  assert.equal(mergedPoints().length, 0);
  const failed = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=${tail.lastEventId}&event=ChangeMerged`,
  );
  assert.equal(EventPageSchema.parse(await failed.json()).events.length, 0);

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
