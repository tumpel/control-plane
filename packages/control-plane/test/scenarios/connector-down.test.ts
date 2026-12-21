import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorSchema, PersonaSchema, PrepareOfferResultSchema, StartedSessionSchema } from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";

const start = (personaId: string, prompt: string) => ({
  personaId,
  repository: "https://github.com/acme/app",
  model: "opus",
  prompt,
  boxRetention: "Warm",
});

const staticConnector = async (world: World, name: string): Promise<{ connectorId: string; updatedAt: number }> => {
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/static-connectors",
    JSON.stringify({ name, url: `https://${name}.example.com/mcp` }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  return ConnectorSchema.parse(await created.json());
};

const attach = async (world: World, personaId: string, connectorId: string): Promise<void> => {
  const patched = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${personaId}`,
    JSON.stringify({ connectorIds: [connectorId] }),
  );
  assert.equal(patched.status, 200, await patched.clone().text());
  assert.deepEqual(PersonaSchema.parse(await patched.json()).connectorIds, [connectorId]);
};

test("a disconnected connector is left out of a turn instead of refusing it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { connectorId, updatedAt } = await staticConnector(world, "notes");
  const connected = await world.fetch(
    world.owner,
    "PUT",
    `/v1/static-connectors/${connectorId}/token?updatedAt=${updatedAt}`,
    JSON.stringify({ value: "notes-token" }),
  );
  assert.equal(connected.status, 200, await connected.clone().text());
  await attach(world, personaId, connectorId);

  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify(start(personaId, "first turn")),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { session } = StartedSessionSchema.parse(await started.json());
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await world.passes(1_000);

  const reread = await world.fetch(world.owner, "GET", `/v1/connectors/${connectorId}`);
  assert.equal(reread.status, 200);
  const cleared = await world.fetch(
    world.owner,
    "DELETE",
    `/v1/connectors/${connectorId}/credential?updatedAt=${ConnectorSchema.parse(await reread.json()).updatedAt}`,
  );
  assert.equal(cleared.status, 200, await cleared.clone().text());

  const { turnId } = await world.sendTurn(session.sessionId, "second turn");
  const offer = host.takeOffer();
  assert.equal(offer.turnId, turnId);
  assert.match(offer.prompt, /the connector notes is not connected/);
  assert.match((await world.turn(turnId)).prompt, /the connector notes is not connected/);

  const { prepared } = PrepareOfferResultSchema.parse(
    await world.call("prepareOffer", {
      tenantId: TENANT_ID,
      turnId: offer.turnId,
      boxId: offer.boxId,
      hostId: host.hostId,
      now: Date.now(),
    }),
  );
  assert.equal(prepared.kind, "Ready");
  if (prepared.kind !== "Ready") return;
  const names = prepared.credential.connectors.map(({ name }) => name);
  assert.ok(!names.includes("notes"), `the down connector stays out: ${names.join(", ")}`);
  assert.ok(names.includes("tumpel"), `the other connectors still run: ${names.join(", ")}`);

  const sql = world.tenantSql();
  const warning = sql
    .exec<{ warning: string }>("SELECT warning FROM turn_warnings WHERE turn_id = ?", turnId)
    .one().warning;
  assert.match(warning, /the connector notes is not connected/);

  const listed = await world.fetch(world.owner, "GET", "/v1/connectors");
  assert.equal(listed.status, 200);
  const connector = listItems(ConnectorSchema)
    .parse(await listed.json())
    .find((each) => each.connectorId === connectorId);
  assert.ok(connector);
  assert.equal(connector.status.state, "Disconnected");

  const restarted = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify(start(personaId, "fresh start")),
  );
  assert.equal(restarted.status, 200, await restarted.clone().text());
  const again = host.takeOffer();
  assert.match(again.prompt, /the connector notes is not connected/);
});

test("a connector whose authorization failed names its failure in the turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/oauth-connectors",
    JSON.stringify({ name: "drive", url: "https://drive.example.com/mcp" }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const { connectorId } = ConnectorSchema.parse(await created.json());
  await attach(world, personaId, connectorId);
  world
    .tenantSql()
    .exec(
      "INSERT INTO connector_authorization_failures (connector_id, reason, detail, failed_at) VALUES (?, ?, ?, ?)",
      connectorId,
      "RefreshRefused",
      "the provider refused the refresh token; an Owner authorizes the connector again with tumpel connector authorize",
      Date.now(),
    );

  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify(start(personaId, "first turn")),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const offer = host.takeOffer();
  assert.match(offer.prompt, /the connector drive is not connected \(the provider refused the refresh token/);
  const { prepared } = PrepareOfferResultSchema.parse(
    await world.call("prepareOffer", {
      tenantId: TENANT_ID,
      turnId: offer.turnId,
      boxId: offer.boxId,
      hostId: host.hostId,
      now: Date.now(),
    }),
  );
  assert.equal(prepared.kind, "Ready");
  if (prepared.kind !== "Ready") return;
  const names = prepared.credential.connectors.map(({ name }) => name);
  assert.ok(!names.includes("drive"), `the failed connector stays out: ${names.join(", ")}`);
  assert.ok(names.includes("tumpel"), `the other connectors still run: ${names.join(", ")}`);
});
