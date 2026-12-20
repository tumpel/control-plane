import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  ConfigPlanSchema,
  ConnectorSchema,
  PersonaSchema,
  ProblemSchema,
  SecretSetSchema,
  TriggerSchema,
} from "@tumpel/schemas";
import { ScenarioServer } from "./harness/server.ts";
import { World } from "./harness/world.ts";

const ORIGIN = "https://builds.example.com";

const connectedSender = async (t: TestContext) => {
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
  const world = await World.open();
  t.after(() => world.close());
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
  const [persona] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.ok(persona);
  return { world, connectorId, persona };
};

const connectorTrigger = (
  name: string,
  personaId: string,
  connectorId: string,
  fields: { event?: string; repository?: string; sessionId?: string },
) => ({
  name,
  source: {
    kind: "Connector",
    connectorId,
    event: fields.event ?? "run.finished",
    conditions: [{ field: "data.status", values: ["failed"] }],
    ...(fields.repository === undefined ? {} : { repository: fields.repository }),
  },
  personaId,
  model: "opus",
  prompt: "run {{data.runId}} failed",
  ...(fields.sessionId === undefined ? {} : { sessionId: fields.sessionId }),
});

test("connector triggers are refused unless the connector, its catalog, the session and the persona fit", async (t) => {
  const { world, connectorId, persona } = await connectedSender(t);
  const { personaId } = persona;
  const repository = "https://github.com/acme/app";
  await world.hostOnline("host-1");
  const unattached = await world.startSession({ prompt: "work without the connector", tags: [] });
  const create = (body: unknown) => world.fetch(world.owner, "POST", "/v1/triggers", JSON.stringify(body));

  const refusals: [unknown, number, string, RegExp][] = [
    [connectorTrigger("unknown", personaId, "missing", { repository }), 404, "NotFound", /no connector missing/],
    [
      connectorTrigger("outside", personaId, connectorId, { event: "run.started", repository }),
      400,
      "InvalidRequest",
      /delivers run\.finished, not run\.started/,
    ],
    [connectorTrigger("bare", personaId, connectorId, {}), 400, "InvalidRequest", /needs source\.repository/],
    [
      connectorTrigger("unlisted", personaId, connectorId, { repository }),
      400,
      "InvalidRequest",
      /does not list connector builds/,
    ],
    [
      connectorTrigger("targeted-repository", personaId, connectorId, { repository, sessionId: unattached.sessionId }),
      400,
      "InvalidRequest",
      /wakes session .* on its own repository/,
    ],
    [
      connectorTrigger("unattached", personaId, connectorId, { sessionId: unattached.sessionId }),
      403,
      "Forbidden",
      /does not have connector builds attached/,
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
    JSON.stringify(
      connectorTrigger("run-failed", persona.personaId, connectorId, { repository: "https://github.com/acme/app" }),
    ),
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
    JSON.stringify(connectorTrigger("wake-on-run", persona.personaId, connectorId, { sessionId: attached.sessionId })),
  );
  assert.equal(targeted.status, 200, await targeted.clone().text());
  assert.equal(TriggerSchema.parse(await targeted.json()).sessionId, attached.sessionId);
  assert.deepEqual(world.db.sql.exec("SELECT trigger_id FROM trigger_routes").toArray(), []);

  const secretSet = SecretSetSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/secret-sets/${persona.secretSetId}`)).json(),
  );
  const planned = await world.fetch(
    world.owner,
    "POST",
    "/v1/tenant-config/plan",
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
  assert.equal(planned.status, 200, await planned.clone().text());
  const { changes } = ConfigPlanSchema.parse(await planned.json());
  assert.deepEqual(
    changes.filter((change) => change.resource === "Trigger"),
    [],
  );
});
