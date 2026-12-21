import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, PersonaSummarySchema, ProblemSchema, StartedSessionSchema } from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { TENANT_ID, World } from "./harness/world.ts";

test("a persona stores maxIdleSeconds only when sent, keeps it through an update and a patch without it, reads 0 after a patch to 0, refuses -1 and drops the row on delete", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const [existing] = listItems(PersonaSummarySchema).parse(
    await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
  );
  assert.ok(existing);
  const sql = world.tenantStorage(TENANT_ID).sql;
  const rows = (personaId: string) =>
    sql
      .exec("SELECT max_idle_seconds FROM persona_max_idle WHERE persona_id = ?", personaId)
      .toArray()
      .map((row) => Number(row.max_idle_seconds));
  const create = (body: object) =>
    world.fetch(
      world.owner,
      "POST",
      "/v1/personas",
      JSON.stringify({ harness: "ClaudeCode", secretSetId: existing.secretSetId, connectorIds: [], ...body }),
    );
  const read = async (personaId: string) =>
    PersonaSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json());

  const plain = await create({ name: "plain" });
  assert.equal(plain.status, 200, await plain.clone().text());
  const { personaId: plainId } = PersonaSchema.parse(await plain.json());
  assert.equal("maxIdleSeconds" in (await read(plainId)), false);
  assert.deepEqual(rows(plainId), []);

  const created = await create({ name: "foreman", boxRetention: "Warm", maxIdleSeconds: 600 });
  assert.equal(created.status, 200, await created.clone().text());
  const { personaId } = PersonaSchema.parse(await created.json());
  const path = `/v1/personas/${personaId}`;
  assert.equal((await read(personaId)).maxIdleSeconds, 600);

  const put = await world.fetch(
    world.owner,
    "PUT",
    path,
    JSON.stringify({ name: "foreman", connectorIds: [], files: [], boxRetention: "Warm" }),
  );
  assert.equal(put.status, 200, await put.clone().text());
  assert.equal((await read(personaId)).maxIdleSeconds, 600);
  const renamed = await world.fetch(world.owner, "PATCH", path, JSON.stringify({ name: "lead" }));
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.equal((await read(personaId)).maxIdleSeconds, 600);
  const raised = await world.fetch(
    world.owner,
    "PUT",
    path,
    JSON.stringify({ name: "lead", connectorIds: [], files: [], boxRetention: "Warm", maxIdleSeconds: 1800 }),
  );
  assert.equal(raised.status, 200, await raised.clone().text());
  assert.equal((await read(personaId)).maxIdleSeconds, 1800);

  const written = world.rowsWritten(world.owner);
  const cleared = await world.fetch(world.owner, "PATCH", path, JSON.stringify({ maxIdleSeconds: 0 }));
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.equal(world.rowsWritten(world.owner) - written, 4);
  assert.equal((await read(personaId)).maxIdleSeconds, 0);
  assert.deepEqual(rows(personaId), [0]);

  for (const refused of [
    await create({ name: "negative", maxIdleSeconds: -1 }),
    await world.fetch(
      world.owner,
      "PUT",
      path,
      JSON.stringify({ name: "lead", connectorIds: [], files: [], maxIdleSeconds: -1 }),
    ),
    await world.fetch(world.owner, "PATCH", path, JSON.stringify({ maxIdleSeconds: -1 })),
  ]) {
    assert.equal(refused.status, 400, await refused.clone().text());
    assert.equal(ProblemSchema.parse(await refused.json()).code, "InvalidRequest");
  }
  assert.equal((await read(personaId)).maxIdleSeconds, 0);

  const deleted = await world.fetch(world.owner, "DELETE", path);
  assert.equal(deleted.status, 204, await deleted.clone().text());
  assert.deepEqual(rows(personaId), []);
});

const startOn = async (world: World, personaId: string): Promise<string> => {
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({ personaId, repository: "https://github.com/acme/app", model: "opus", prompt: "plan", tags: [] }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  return StartedSessionSchema.parse(await started.json()).session.sessionId;
};

const timedPersona = async (world: World): Promise<string> => {
  const [existing] = listItems(PersonaSummarySchema).parse(
    await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
  );
  assert.ok(existing);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/personas",
    JSON.stringify({
      name: "foreman",
      harness: "ClaudeCode",
      secretSetId: existing.secretSetId,
      connectorIds: [],
      boxRetention: "Off",
      maxIdleSeconds: 600,
      sessionLifecycle: { idleSeconds: 45 },
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  return PersonaSchema.parse(await created.json()).personaId;
};

test("an offer to a host below channel 58 names Warm with the session's idle timeout and no maxIdleSeconds whatever the persona stores, and the box stays after the turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-57", { protocolVersion: 57 });
  const sessionId = await startOn(world, await timedPersona(world));

  const offer = await host.next("TurnOffer");
  assert.equal(offer.boxRetention, "Warm");
  assert.equal(offer.idleSeconds, 45);
  assert.equal("maxIdleSeconds" in offer, false);
  await host.claims(offer);
  await host.finishes(offer);
  assert.equal((await world.session(sessionId)).state, "Idle");
  assert.equal(host.received("BoxTeardown").length, 0);
});

test("an offer to a host on channel 58 names no box mode and no idle times", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-58");
  await startOn(world, await timedPersona(world));

  const offer = await host.next("TurnOffer");
  assert.equal("boxRetention" in offer, false);
  assert.equal("idleSeconds" in offer, false);
  assert.equal("maxIdleSeconds" in offer, false);
});
