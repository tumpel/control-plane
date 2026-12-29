import { fileURLToPath } from "node:url";
import { TenantApiProtocol as SessionListProtocol, TenantApiProtocol } from "@tumpel/schemas";
import { Miniflare } from "miniflare";
import { startRemoteProxySession, unstable_readConfig } from "wrangler";
import { z } from "zod";
import { API_MEDIA_TYPE, callGitHub, githubRepository, mintInstallationToken } from "../src/github.ts";
import { appKey, installationOn } from "../src/github-store.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { METRICS_LIMITS, metricBatches } from "../src/metrics-store.ts";

const STAGES = { dev: "dev", production: "production" };
const SESSION_PAGE = 50;
const EVENT_PAGE = 100;
const GITHUB_PAGE = 100;
const HOUR_MS = 3_600_000;
const PULLS_READ = { kind: "Exact", permissions: { pull_requests: "read" } };
const SHA = z.string().regex(/^[0-9a-f]{40}$/);
const PullSchema = z.object({
  number: z.number().int().min(1),
  merged_at: z.string().nullable(),
  head: z.object({
    ref: z.string().min(1),
    sha: SHA,
    repo: z.object({ html_url: z.string() }).nullable(),
  }),
  base: z.object({ sha: SHA }),
});

const iso = (at) => new Date(at).toISOString();

const answerOf = async (response, what) => {
  if (!response.ok) {
    throw new Error(`${what} answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  const body = await response.json();
  return body.result;
};

const accountIdOf = async (token) => {
  const configured = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (configured !== undefined) return configured;
  const accounts = await answerOf(
    await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } }),
    "the Cloudflare accounts list",
  );
  const [account] = accounts;
  if (account === undefined) throw new Error("the Cloudflare token lists no account");
  return account.id;
};

const deployedDatabaseId = async (script, environment, accountId, token) => {
  const bindings = await answerOf(
    await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/services/${script}/environments/${environment}/bindings`,
      { headers: { authorization: `Bearer ${token}` } },
    ),
    `the bindings of ${script} ${environment}`,
  );
  const database = bindings.find((binding) => binding.type === "d1" && binding.name === "DB");
  if (database === undefined || typeof database.id !== "string") {
    throw new Error(`the deployed ${script} ${environment} binds no DB`);
  }
  return database.id;
};

const main = async () => {
  const usage = "node npm-scripts/backfill-persona-metrics.mjs <dev|production> <tenantId>";
  const [stage, tenantId] = process.argv.slice(2);
  if (!(stage in STAGES) || tenantId === undefined) throw new Error(`usage: ${usage}`);
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (token === undefined) {
    throw new Error("set CLOUDFLARE_API_TOKEN so the job can resolve the environment's database and bindings");
  }
  const config = unstable_readConfig({
    config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
    env: stage === "dev" ? "dev" : undefined,
  });
  const databaseId = await deployedDatabaseId(config.name, STAGES[stage], await accountIdOf(token), token);
  const session = await startRemoteProxySession(
    {
      TENANT: { type: "durable_object_namespace", class_name: "Tenant" },
      TENANT_METRICS: { type: "durable_object_namespace", class_name: "TenantMetrics" },
      DB: { type: "d1", database_id: databaseId },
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
    d1Databases: {
      DB: { id: databaseId, remoteProxyConnectionString: session.remoteProxyConnectionString },
    },
  });
  try {
    const tenant = (await miniflare.getDurableObjectNamespace("TENANT")).getByName(tenantId);
    const metrics = (await miniflare.getDurableObjectNamespace("TENANT_METRICS")).getByName(tenantId);
    const db = await miniflare.getD1Database("DB");
    const call = async (operation, input) => {
      const { Version: tenantApiVersion } = operation === "listSessions" ? SessionListProtocol : TenantApiProtocol;
      const response = await tenant.handle({ tenantApiVersion, operation, input });
      if ("refusal" in response) {
        if (response.refusal === "TenantApiVersionUnsupported") {
          throw new Error(
            `the deployed control plane serves tenant API ${response.oldestTenantApiVersion} to ${response.tenantApiVersion}; deploy a control plane that serves ${operation} at version ${tenantApiVersion} before running the backfill`,
          );
        }
        throw new Error(`the tenant refused ${operation}: ${JSON.stringify(response)}`);
      }
      return response.result;
    };
    const unwrapped = async (answer, what) => {
      if (!answer.ok) throw new Error(`${what} failed: ${JSON.stringify(answer.problem)}`);
      return answer.value;
    };
    const record = async (batch) => {
      for (const part of metricBatches(batch, METRICS_LIMITS)) {
        const { refusal } = await metrics.record(part);
        if (refusal !== undefined) throw new Error(refusal);
      }
    };
    const pageEvents = async (events, after) =>
      (await call("listEvents", { tenantId, afterEventId: after, events, sessionId: null, triggerId: null })).listed;
    const listEvents = async (events) => {
      let after = 0;
      let page = await pageEvents(events, after);
      if (page.kind === "CursorExpired") {
        after = page.oldestEventId - 1;
        page = await pageEvents(events, after);
      }
      if (page.kind === "CursorExpired") throw new Error(`the event log no longer keeps event ${after}`);
      const all = [...page.page.events];
      while (page.page.events.length === EVENT_PAGE) {
        page = await pageEvents(events, page.page.lastEventId);
        if (page.kind === "CursorExpired") {
          throw new Error(`the event log pruned past ${page.oldestEventId} while it was read`);
        }
        all.push(...page.page.events);
      }
      return all;
    };
    const to = Date.now();
    const from = to - METRICS_LIMITS.retentionMs;
    const window = { from: iso(from), to: iso(to) };
    const verifiableFrom = Math.ceil((from + HOUR_MS) / HOUR_MS) * HOUR_MS;

    const personas = (await call("listPersonas", { tenantId })).personas;
    const personaNameOf = new Map(personas.map((persona) => [persona.personaId, persona.name]));
    const sessions = [];
    let after = null;
    do {
      const filter = after === null ? { limit: SESSION_PAGE } : { limit: SESSION_PAGE, after };
      const { sessions: page, nextCursor } = await call("listSessions", { tenantId, filter });
      if (page === null) throw new Error(`listSessions could not read cursor ${after}`);
      sessions.push(...page);
      after = nextCursor;
    } while (after !== null);
    const sessionOf = new Map(sessions.map((sessionRow) => [sessionRow.sessionId, sessionRow]));
    const sessionIdByBranch = new Map();
    for (const sessionRow of sessions) {
      if (sessionRow.origin.kind === "Issue") {
        sessionIdByBranch.set(`${sessionRow.repository} ${sessionRow.origin.branch}`, sessionRow.sessionId);
      }
    }
    let withoutSession = 0;
    const sessionDimensions = (sessionId) => {
      const sessionRow = sessionOf.get(sessionId);
      if (sessionRow === undefined) {
        withoutSession += 1;
        return undefined;
      }
      const name = personaNameOf.get(sessionRow.personaId);
      if (name === undefined) throw new Error(`persona ${sessionRow.personaId} of session ${sessionId} has no name`);
      return { personaId: sessionRow.personaId, personaName: name, model: sessionRow.model };
    };

    const catalog = await unwrapped(await metrics.catalog(window), "the metrics catalog");
    const turnInstruments = catalog.metrics.filter((metric) => metric.kind === "Turn");
    const pageTurns = async (metric) => {
      const points = [];
      let cursor;
      for (;;) {
        const query = cursor === undefined ? window : { ...window, cursor };
        const page = await unwrapped(await metrics.turns(metric, query), `the turns of ${metric}`);
        points.push(...page.points);
        if (page.finished) return points;
        cursor = page.cursor;
      }
    };
    const pointKey = (metric, point) =>
      [
        metric,
        point.turnId,
        point.at,
        point.value,
        JSON.stringify(
          Object.fromEntries(
            Object.entries(point.dimensions).filter(
              ([key]) => key !== "personaId" && key !== "personaName" && key !== "model",
            ),
          ),
        ),
      ].join("|");

    const enriched = (point) => point.dimensions.personaId !== undefined && point.dimensions.model !== undefined;

    let beforeTotal = 0;
    let beforeUnenriched = 0;
    let saturated = 0;
    const correctionsByMetric = new Map();
    for (const instrument of turnInstruments) {
      const points = await pageTurns(instrument.metric);
      const stamped = new Set();
      for (const point of points) {
        if (enriched(point)) stamped.add(pointKey(instrument.metric, point));
      }
      for (const point of points) {
        beforeTotal += 1;
        if (enriched(point)) continue;
        beforeUnenriched += 1;
        if (stamped.has(pointKey(instrument.metric, point))) continue;
        const session = sessionDimensions(point.sessionId);
        if (session === undefined) continue;
        const dimensions = { ...point.dimensions, ...session };
        if (Object.keys(dimensions).length > METRICS_LIMITS.dimensionsPerPoint) {
          saturated += 1;
          continue;
        }
        const turns = correctionsByMetric.get(instrument.metric) ?? [];
        turns.push({
          metric: instrument.metric,
          at: point.at,
          value: point.value,
          dimensions,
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
          {
            metric: instrument.metric,
            unit: instrument.unit,
            kind: instrument.kind,
            description: instrument.description,
          },
        ],
        samples: [],
        turns,
      });
    }

    const personasWithTurns = new Set(
      [...correctionsByMetric.values()].flat().map((point) => point.dimensions.personaId),
    );

    const withDuration = new Set();
    if (catalog.metrics.some((metric) => metric.metric === "turn.duration")) {
      for (const point of await pageTurns("turn.duration")) withDuration.add(point.turnId);
    }
    const started = new Map();
    const ended = new Map();
    for (const event of await listEvents(["TurnStarted", "TurnCompleted", "TurnFailed"])) {
      if (event.event === "TurnStarted") started.set(event.turnId, event);
      else if (!ended.has(event.turnId)) ended.set(event.turnId, event);
    }
    let bothEvents = 0;
    let skippedDuration = 0;
    const durations = [];
    for (const [turnId, start] of started) {
      const end = ended.get(turnId);
      if (end === undefined) continue;
      bothEvents += 1;
      if (withDuration.has(turnId)) {
        skippedDuration += 1;
        continue;
      }
      const session = sessionDimensions(start.sessionId);
      if (session === undefined) continue;
      durations.push({
        metric: "turn.duration",
        at: iso(end.createdAt),
        value: (end.createdAt - start.createdAt) / 1000,
        dimensions: session,
        turnId,
        sessionId: start.sessionId,
      });
    }
    if (durations.length > 0) {
      await record({
        instruments: [
          {
            metric: "turn.duration",
            unit: "s",
            kind: "Turn",
            description: "A turn's wall-clock run time in seconds",
          },
        ],
        samples: [],
        turns: durations,
      });
    }
    console.log(
      `turns with a started and an ended event: ${bothEvents}, already carrying a duration: ${skippedDuration}, turn.duration points written: ${durations.length}`,
    );
    console.log("the event log keeps seven days, so durations are reconstructed only within that coverage");

    const afterCatalog = await unwrapped(await metrics.catalog(window), "the metrics catalog after the writes");
    const afterInstruments = afterCatalog.metrics.filter((metric) => metric.kind === "Turn");
    let afterTotal = 0;
    let afterEnriched = 0;
    const personaSeries = new Set();
    const coverageByMetric = new Map();
    for (const instrument of afterInstruments) {
      let total = 0;
      let withModel = 0;
      const models = new Set();
      for (const point of await pageTurns(instrument.metric)) {
        afterTotal += 1;
        total += 1;
        if (point.dimensions.model !== undefined) {
          withModel += 1;
          models.add(point.dimensions.model);
        }
        if (!enriched(point)) continue;
        afterEnriched += 1;
        personaSeries.add(point.dimensions.personaId);
      }
      coverageByMetric.set(instrument.metric, { total, withModel, modelCount: models.size });
    }
    console.log(`turn points before: ${beforeTotal}, without personaId or model: ${beforeUnenriched}`);
    console.log(`turn points after: ${afterTotal}, with personaId and model: ${afterEnriched}`);
    console.log(`personaId series after: ${personaSeries.size}, personas with turns: ${personasWithTurns.size}`);
    for (const [metric, coverage] of coverageByMetric) {
      console.log(
        `${metric}: ${coverage.withModel}/${coverage.total} points carry model, ${coverage.modelCount} model series`,
      );
    }
    console.log(`turn points whose session is gone: ${withoutSession}`);
    console.log(`turn points with all eight dimension slots occupied, left uncorrected: ${saturated}`);

    const kek = process.env.SECRETS_KEK;
    if (kek === undefined) {
      throw new Error("set SECRETS_KEK to the environment's key-encryption key so the job can read the GitHub App key");
    }
    const app = await appKey(db, keyStoreOf({ SECRETS_KEK: kek }));
    if (app === null) throw new Error("the environment stores no GitHub App key");
    const api = config.vars.GITHUB_API_ORIGIN;
    let matched = 0;
    let unmatched = 0;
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
      const minted = await mintInstallationToken(fetch, api, app, installation, target, Date.now(), PULLS_READ);
      if (minted.kind !== "Minted") {
        throw new Error(`GitHub refused a token for ${repository}: ${JSON.stringify(minted)}`);
      }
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
        if (mergedAt < verifiableFrom || mergedAt >= to) continue;
        const headRepository = pull.head.repo?.html_url.toLowerCase();
        if (headRepository !== repository.toLowerCase()) {
          console.log(
            `skipping pull request ${pull.number} of ${repository}: its head lives in ${headRepository ?? "a deleted fork"}`,
          );
          continue;
        }
        const commitRange = `${pull.base.sha}..${pull.head.sha}`;
        const result = (
          await call("changeMerged", {
            tenantId,
            repository,
            commitRange,
            pullNumber: pull.number,
            branch: pull.head.ref,
            mergedAt,
            now: Date.now(),
          })
        ).merged;
        if (result.kind === "Unmatched") {
          unmatched += 1;
          continue;
        }
        if (result.kind === "Ambiguous") {
          throw new Error(
            `pull request ${pull.number} of ${repository} matches several sessions: ${result.sessionIds.join(", ")}`,
          );
        }
        const sessionId = sessionIdByBranch.get(`${repository} ${pull.head.ref}`);
        if (sessionId === undefined) {
          throw new Error(
            `pull request ${pull.number} of ${repository} recorded against a session the session list does not carry on branch ${pull.head.ref}`,
          );
        }
        matched += 1;
      }
    }
    console.log(`merged pull requests matched: ${matched}, unmatched: ${unmatched}`);
    console.log("tokens for past Vibe turns are not backfillable: no stored token data exists for MistralAgent turns");
  } finally {
    await miniflare.dispose();
    await session.dispose();
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
