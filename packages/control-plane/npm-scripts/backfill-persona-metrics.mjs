import { TenantApiProtocol } from "@tumpel/schemas";
import { Miniflare } from "miniflare";
import { fileURLToPath } from "node:url";
import { startRemoteProxySession, unstable_readConfig } from "wrangler";
import { z } from "zod";
import { appKey, installationOn } from "../src/github-store.ts";
import { API_MEDIA_TYPE, callGitHub, CONTENTS_READ, githubRepository, mintInstallationToken } from "../src/github.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { METRICS_LIMITS, metricBatches } from "../src/metrics-store.ts";

const STAGES = { dev: "dev", production: undefined };
const SESSION_PAGE = 50;
const EVENT_PAGE = 100;
const GITHUB_PAGE = 100;
const SHA = z.string().regex(/^[0-9a-f]{40}$/);
const PullSchema = z.object({
  number: z.number().int().min(1),
  merged_at: z.string().nullable(),
  merge_commit_sha: SHA,
  base: z.object({ sha: SHA }),
});

const iso = (at) => new Date(at).toISOString();

const main = async () => {
  const usage = "node npm-scripts/backfill-persona-metrics.mjs <dev|production> <tenantId>";
  const [stage, tenantId] = process.argv.slice(2);
  if (!(stage in STAGES) || tenantId === undefined) throw new Error(`usage: ${usage}`);
  const config = unstable_readConfig({
    config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
    env: STAGES[stage],
  });
  const database = config.d1_databases.find((each) => each.binding === "DB");
  if (database === undefined) throw new Error("wrangler.jsonc binds no DB");
  const session = await startRemoteProxySession(
    {
      TENANT: { type: "durable_object_namespace", class_name: "Tenant" },
      TENANT_METRICS: { type: "durable_object_namespace", class_name: "TenantMetrics" },
      DB: { type: "d1", database_id: database.database_id },
    },
    { workerName: config.name },
  );
  const miniflare = new Miniflare({
    modules: true,
    script: "export default {}",
    durableObjects: {
      TENANT: { className: "Tenant", remoteProxyConnectionString: session.remoteProxyConnectionString },
      TENANT_METRICS: { className: "TenantMetrics", remoteProxyConnectionString: session.remoteProxyConnectionString },
    },
    d1Databases: { DB: { id: database.database_id, remoteProxyConnectionString: session.remoteProxyConnectionString } },
  });
  try {
    const tenant = (await miniflare.getDurableObjectNamespace("TENANT")).getByName(tenantId);
    const metrics = (await miniflare.getDurableObjectNamespace("TENANT_METRICS")).getByName(tenantId);
    const db = await miniflare.getD1Database("DB");
    const call = async (operation, input) => {
      const response = await tenant.handle({ tenantApiVersion: TenantApiProtocol.Version, operation, input });
      if ("refusal" in response) throw new Error(`the tenant refused ${operation}: ${JSON.stringify(response)}`);
      return response.result;
    };
    const valueOf = async (answer, what) => {
      if (!answer.ok) throw new Error(`${what} failed: ${JSON.stringify(answer.problem)}`);
      return answer.value;
    };
    const record = async (batch) => {
      for (const part of metricBatches(batch, METRICS_LIMITS)) await metrics.record(part);
    };
    const listEvents = async (events) => {
      const listed = [];
      for (let after = 0; ;) {
        const page = (
          await call("listEvents", { tenantId, afterEventId: after, events, sessionId: null, triggerId: null })
        ).listed;
        if (page.kind === "CursorExpired") throw new Error(`the event log no longer keeps event ${after}`);
        listed.push(...page.page.events);
        if (page.page.events.length < EVENT_PAGE) return listed;
        after = page.page.lastEventId;
      }
    };
    const to = Date.now();
    const from = to - METRICS_LIMITS.retentionMs;
    const window = { from: iso(from), to: iso(to) };

    const personas = (await call("listPersonas", { tenantId })).personas;
    const personaNameOf = new Map(personas.map((persona) => [persona.personaId, persona.name]));
    const sessions = [];
    for (let after; ;) {
      const filter = after === undefined ? { limit: SESSION_PAGE } : { limit: SESSION_PAGE, after };
      const page = (await call("listSessions", { tenantId, filter })).sessions;
      if (page === null) throw new Error(`listSessions found no session ${after}`);
      sessions.push(...page);
      if (page.length < SESSION_PAGE) break;
      after = page[page.length - 1].sessionId;
    }
    const sessionOf = new Map(sessions.map((sessionRow) => [sessionRow.sessionId, sessionRow]));
    let withoutSession = 0;
    const personaOf = (sessionId) => {
      const sessionRow = sessionOf.get(sessionId);
      if (sessionRow === undefined) {
        withoutSession += 1;
        return undefined;
      }
      const name = personaNameOf.get(sessionRow.personaId);
      if (name === undefined) throw new Error(`persona ${sessionRow.personaId} of session ${sessionId} has no name`);
      return { personaId: sessionRow.personaId, personaName: name };
    };

    const catalog = await valueOf(await metrics.catalog(window), "the metrics catalog");
    const turnInstruments = catalog.metrics.filter((metric) => metric.kind === "Turn");
    const pageTurns = async (metric) => {
      const points = [];
      let cursor;
      for (;;) {
        const query = cursor === undefined ? window : { ...window, cursor };
        const page = await valueOf(await metrics.turns(metric, query), `the turns of ${metric}`);
        points.push(...page.points);
        if (page.finished) return points;
        cursor = page.cursor;
      }
    };

    let beforeTotal = 0;
    let beforeWithoutPersona = 0;
    const correctionsByMetric = new Map();
    for (const instrument of turnInstruments) {
      const points = await pageTurns(instrument.metric);
      const correctedTurns = new Set();
      for (const point of points) {
        if (point.dimensions.personaId !== undefined) correctedTurns.add(point.turnId);
      }
      for (const point of points) {
        beforeTotal += 1;
        if (point.dimensions.personaId !== undefined) continue;
        beforeWithoutPersona += 1;
        if (correctedTurns.has(point.turnId)) continue;
        const persona = personaOf(point.sessionId);
        if (persona === undefined) continue;
        const turns = correctionsByMetric.get(instrument.metric) ?? [];
        turns.push({
          metric: instrument.metric,
          at: point.at,
          value: point.value,
          dimensions: { ...point.dimensions, ...persona },
          turnId: point.turnId,
          sessionId: point.sessionId,
        });
        correctionsByMetric.set(instrument.metric, turns);
      }
    }
    for (const instrument of turnInstruments) {
      const turns = correctionsByMetric.get(instrument.metric) ?? [];
      if (turns.length === 0) continue;
      await record({
        instruments: [
          { metric: instrument.metric, unit: instrument.unit, kind: instrument.kind, description: instrument.description },
        ],
        samples: [],
        turns,
      });
    }

    let afterTotal = 0;
    let afterWithPersona = 0;
    const personaSeries = new Set();
    for (const instrument of turnInstruments) {
      for (const point of await pageTurns(instrument.metric)) {
        afterTotal += 1;
        if (point.dimensions.personaId === undefined) continue;
        afterWithPersona += 1;
        personaSeries.add(point.dimensions.personaId);
      }
    }
    const personasWithTurns = new Set([...correctionsByMetric.values()].flat().map((point) => point.dimensions.personaId));
    console.log(`turn points before: ${beforeTotal}, without personaId: ${beforeWithoutPersona}`);
    console.log(`turn points after: ${afterTotal}, with personaId: ${afterWithPersona}`);
    console.log(`personaId series after: ${personaSeries.size}, personas with turns: ${personasWithTurns.size}`);
    console.log(`turn points whose session is gone: ${withoutSession}`);

    const started = new Map();
    const ended = new Map();
    for (const event of await listEvents(["TurnStarted", "TurnCompleted", "TurnFailed"])) {
      if (event.event === "TurnStarted") started.set(event.turnId, event);
      else if (!ended.has(event.turnId)) ended.set(event.turnId, event);
    }
    let bothEvents = 0;
    const durations = [];
    for (const [turnId, start] of started) {
      const end = ended.get(turnId);
      if (end === undefined) continue;
      bothEvents += 1;
      const persona = personaOf(start.sessionId);
      if (persona === undefined) continue;
      durations.push({
        metric: "turn.duration",
        at: iso(end.createdAt),
        value: (end.createdAt - start.createdAt) / 1000,
        dimensions: persona,
        turnId,
        sessionId: start.sessionId,
      });
    }
    if (durations.length > 0) {
      await record({
        instruments: [
          { metric: "turn.duration", unit: "s", kind: "Turn", description: "A turn's wall-clock run time in seconds" },
        ],
        samples: [],
        turns: durations,
      });
    }
    console.log(`turns with a started and an ended event: ${bothEvents}, turn.duration points written: ${durations.length}`);

    const kek = process.env.SECRETS_KEK;
    if (kek === undefined) {
      throw new Error("set SECRETS_KEK to the environment's key-encryption key so the job can read the GitHub App key");
    }
    const app = await appKey(db, keyStoreOf({ SECRETS_KEK: kek }));
    if (app === null) throw new Error("the environment stores no GitHub App key");
    const api = config.vars.GITHUB_API_ORIGIN;
    let listedMerged = 0;
    let recorded = 0;
    const samples = [];
    for (const repository of [...new Set(sessions.map((sessionRow) => sessionRow.repository))]) {
      const target = githubRepository(repository);
      if (target === null) {
        console.log(`skipping ${repository}: not a GitHub repository`);
        continue;
      }
      const installation = await installationOn(db, tenantId, target.owner);
      if (installation === null) {
        console.log(`skipping ${repository}: the tenant has no GitHub App installation on ${target.owner}`);
        continue;
      }
      const minted = await mintInstallationToken(fetch, api, app, installation, target, Date.now(), CONTENTS_READ);
      if (minted.kind !== "Minted") throw new Error(`GitHub refused a token for ${repository}: ${JSON.stringify(minted)}`);
      const merged = [];
      for (let page = 1; ; page += 1) {
        const answer = await callGitHub(
          fetch,
          {
            method: "GET",
            url: `${api}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}/pulls?state=closed&sort=updated&direction=desc&per_page=${GITHUB_PAGE}&page=${page}`,
            accept: API_MEDIA_TYPE,
            bearer: minted.token,
            body: null,
          },
          z.array(PullSchema),
          "pull request list",
        );
        if (!answer.ok) throw new Error(answer.detail);
        merged.push(...answer.value);
        if (answer.value.length < GITHUB_PAGE) break;
      }
      for (const pull of merged) {
        if (pull.merged_at === null) continue;
        const mergedAt = Date.parse(pull.merged_at);
        if (mergedAt < from || mergedAt >= to) continue;
        listedMerged += 1;
        for (const sessionRow of sessions) {
          if (sessionRow.repository !== repository) continue;
          if (sessionRow.origin.kind !== "Issue" || sessionRow.origin.issueNumber !== pull.number) continue;
          const persona = personaOf(sessionRow.sessionId);
          if (persona === undefined) continue;
          await tenant.appendEvent(
            {
              event: "ChangeMerged",
              repository: sessionRow.repository,
              commitRange: `${pull.base.sha}..${pull.merge_commit_sha}`,
              sessionId: sessionRow.sessionId,
            },
            Date.now(),
          );
          samples.push({
            metric: "change.merged",
            at: iso(mergedAt),
            value: 1,
            dimensions: { ...persona, sessionId: sessionRow.sessionId, repository: sessionRow.repository },
          });
          recorded += 1;
        }
      }
    }
    if (samples.length > 0) {
      await record({
        instruments: [
          { metric: "change.merged", unit: "1", kind: "Sample", description: "A change merged into a session's repository" },
        ],
        samples,
        turns: [],
      });
    }
    const changeMergedEvents = (await listEvents(["ChangeMerged"])).length;
    console.log(`merged pull requests listed: ${listedMerged}, change.merged points recorded: ${recorded}`);
    console.log(`ChangeMerged events in the log: ${changeMergedEvents}`);
    console.log("tokens for past Vibe turns are not backfillable: no stored token data exists for MistralAgent turns");
  } finally {
    await miniflare.dispose();
    await session.dispose();
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
