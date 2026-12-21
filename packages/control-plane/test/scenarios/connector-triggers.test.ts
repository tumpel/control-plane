import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  ConfigPlanSchema,
  ConnectorSchema,
  PersonaSummarySchema,
  ProblemSchema,
  SecretSetSchema,
  TriggerSchema,
  TriggerSummarySchema,
} from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { ScenarioServer } from "./harness/server.ts";
import { World } from "./harness/world.ts";

const ORIGIN = "https://builds.example.com";

const connectedSender = async (t: TestContext) => {
  const world = await World.open();
  t.after(() => world.close());
  const provider = await ScenarioServer.listen(async (request) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: `${ORIGIN}/mcp`, webhooks_document: "/openapi.json" });
    }
    if (path === "/openapi.json") {
      return Response.json({
        openapi: "3.1.0",
        webhooks: { "run.finished": {} },
        paths: {
          "/webhooks": { post: { operationId: "createWebhook" } },
          "/webhooks/{id}": { delete: { operationId: "deleteWebhook" } },
        },
        "x-webhook-subscription": { create: "createWebhook", delete: "deleteWebhook" },
      });
    }
    assert.equal(path, "/webhooks");
    return Response.json({ id: "wh_1", secret: "whsec_dGVzdC1zaWduaW5nLWtleQ==" }, { status: 201 });
  });
  t.after(() => provider.close());
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.origin === ORIGIN
      ? outbound(new URL(url.pathname + url.search, provider.origin), init)
      : outbound(input, init);
  });
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/static-connectors",
    JSON.stringify({ name: "builds", url: `${ORIGIN}/mcp` }),
  );
  const { connectorId, updatedAt } = ConnectorSchema.parse(await created.json());
  const connected = await world.fetch(
    world.owner,
    "PUT",
    `/v1/static-connectors/${connectorId}/token?updatedAt=${updatedAt}`,
    JSON.stringify({ value: "builds-token" }),
  );
  assert.equal(connected.status, 200, await connected.clone().text());
  const [persona] = listItems(PersonaSummarySchema).parse(
    await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
  );
  assert.ok(persona);
  return { world, connectorId, persona };
};

test("connector triggers are refused unless the connector, its catalog, the session and the persona fit", async (t) => {
  const { world, connectorId, persona } = await connectedSender(t);
  const { personaId } = persona;
  const repository = "https://github.com/acme/app";
  await world.hostOnline("host-1");
  const unattached = await world.startSession({ prompt: "work without the connector", tags: [] });
  const create = (body: unknown) => world.fetch(world.owner, "POST", "/v1/triggers", JSON.stringify(body));
  const draft = { personaId, model: "opus", prompt: "run {{data.runId}} failed" };
  const runFinished = {
    kind: "Connector",
    connectorId,
    event: "run.finished",
    conditions: [{ field: "data.status", values: ["failed"] }],
  };

  const refusals: [unknown, number, string, RegExp][] = [
    [
      { ...draft, name: "unknown", source: { ...runFinished, connectorId: "missing", repository } },
      404,
      "NotFound",
      /no connector missing/,
    ],
    [
      { ...draft, name: "outside", source: { ...runFinished, event: "run.started", repository } },
      400,
      "InvalidRequest",
      /delivers run\.finished, not run\.started/,
    ],
    [{ ...draft, name: "bare", source: runFinished }, 400, "InvalidRequest", /needs source\.repository/],
    [
      { ...draft, name: "unlisted", source: { ...runFinished, repository } },
      400,
      "InvalidRequest",
      /does not list connector builds/,
    ],
    [
      {
        ...draft,
        name: "targeted-repository",
        source: { ...runFinished, repository },
        sessionId: unattached.sessionId,
      },
      400,
      "InvalidRequest",
      /wakes session .* on its own repository/,
    ],
    [
      { ...draft, name: "unattached", source: runFinished, sessionId: unattached.sessionId },
      403,
      "Forbidden",
      /does not have the trigger's connector attached/,
    ],
  ];
  for (const [body, status, code, detail] of refusals) {
    const refused = await create(body);
    const problem = ProblemSchema.parse(await refused.json());
    assert.equal(refused.status, status, problem.detail);
    assert.equal(problem.code, code);
    assert.match(problem.detail, detail);
  }
  assert.deepEqual(world.tenantSql().exec("SELECT trigger_id FROM triggers").toArray(), []);
});

test("a targeted connector trigger follows the session's stored connectors, not its persona's later edits", async (t) => {
  const { world, connectorId, persona } = await connectedSender(t);
  const { personaId } = persona;
  const listConnectors = async (connectorIds: string[]) => {
    const patched = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/personas/${personaId}`,
      JSON.stringify({ connectorIds }),
    );
    assert.equal(patched.status, 200, await patched.clone().text());
  };
  await world.hostOnline("host-1");

  await listConnectors([connectorId]);
  const kept = await world.startSession({ prompt: "start with the connector", tags: [] });
  await listConnectors([]);
  const gained = await world.startSession({ prompt: "start without the connector", tags: [] });
  await listConnectors([connectorId]);

  const draft = {
    source: {
      kind: "Connector",
      connectorId,
      event: "run.finished",
      conditions: [{ field: "data.status", values: ["failed"] }],
    },
    personaId,
    model: "opus",
    prompt: "run {{data.runId}} failed",
  };
  const armed = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify({ ...draft, name: "wake-kept", sessionId: kept.sessionId }),
  );
  assert.equal(armed.status, 200, await armed.clone().text());
  assert.equal(TriggerSchema.parse(await armed.json()).sessionId, kept.sessionId);

  const refused = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify({ ...draft, name: "wake-gained", sessionId: gained.sessionId }),
  );
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(refused.status, 403, problem.detail);
  assert.equal(problem.code, "Forbidden");
  assert.equal(problem.fix, "Target a session that has the connector attached");
});

test("an Owner's untargeted connector trigger stays out of trigger routes and out of config apply's deletes", async (t) => {
  const { world, connectorId, persona } = await connectedSender(t);
  const listed = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ connectorIds: [connectorId] }),
  );
  assert.equal(listed.status, 200, await listed.clone().text());
  await world.hostOnline("host-1");
  const attached = await world.startSession({ prompt: "work with the connector", tags: [] });

  const untargeted = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify({
      name: "run-failed",
      source: {
        kind: "Connector",
        connectorId,
        event: "run.finished",
        conditions: [{ field: "data.status", values: ["failed"] }],
        repository: "https://github.com/acme/app",
      },
      personaId: persona.personaId,
      model: "opus",
      prompt: "run {{data.runId}} failed",
    }),
  );
  assert.equal(untargeted.status, 200, await untargeted.clone().text());
  const started = TriggerSchema.parse(await untargeted.json());
  assert.deepEqual(started.source, {
    kind: "Connector",
    connectorId,
    event: "run.finished",
    conditions: [{ field: "data.status", values: ["failed"] }],
    repository: "https://github.com/acme/app",
  });
  const targeted = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify({
      name: "wake-on-run",
      source: {
        kind: "Connector",
        connectorId,
        event: "run.finished",
        conditions: [{ field: "data.status", values: ["failed"] }],
      },
      personaId: persona.personaId,
      model: "opus",
      prompt: "run {{data.runId}} failed",
      sessionId: attached.sessionId,
    }),
  );
  assert.equal(targeted.status, 200, await targeted.clone().text());
  const woken = TriggerSchema.parse(await targeted.json());
  assert.equal(woken.sessionId, attached.sessionId);
  assert.deepEqual(world.db.sql.exec("SELECT trigger_id FROM trigger_routes").toArray(), []);

  const secretSet = SecretSetSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/secret-sets/${persona.secretSetId}`)).json(),
  );
  const applied = await world.fetch(
    world.owner,
    "POST",
    "/v1/tenant-config/apply",
    JSON.stringify({
      config: {
        personas: [
          {
            name: persona.name,
            harness: persona.harness,
            secretSetName: secretSet.name,
            connectorNames: ["builds"],
            files: [],
            tumpelMcp: true,
          },
        ],
        secretSets: [{ name: secretSet.name, secrets: [] }],
        harnessPins: [],
        hosts: [],
        triggers: [],
      },
      files: [],
      secretValues: [],
      expiryValues: [],
    }),
  );
  assert.equal(applied.status, 200, await applied.clone().text());
  const { changes } = ConfigPlanSchema.parse(await applied.json());
  assert.deepEqual(
    changes.filter((change) => change.resource === "Trigger"),
    [],
  );
  const kept = listItems(TriggerSummarySchema).parse(
    await (await world.fetch(world.owner, "GET", "/v1/triggers")).json(),
  );
  assert.deepEqual(new Set(kept), new Set([started, woken].map((each) => TriggerSummarySchema.parse(each))));
});
