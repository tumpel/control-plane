import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, ProblemSchema, StartedSessionSchema, TurnSchema } from "@tumpel/schemas";
import { TENANT_ID, World } from "./harness/world.ts";

test("a persona stores maxIdleSeconds only when sent, keeps it through an update and a patch without it, reads 0 after a patch to 0, refuses -1 and drops the row on delete", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const [existing] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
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

test("a turn offer carries the persona's maxIdleSeconds above zero from each next turn, none for 0 or a persona without it, and a Warm session stays Warm through Suspended and Stopped", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const [existing] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.ok(existing);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/personas",
    JSON.stringify({ name: "foreman", harness: "ClaudeCode", secretSetId: existing.secretSetId, connectorIds: [] }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const { personaId } = PersonaSchema.parse(await created.json());
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "plan",
      boxRetention: "Warm",
      tags: [],
    }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { sessionId } = StartedSessionSchema.parse(await started.json()).session;
  const turn = async (prompt: string) => {
    const sent = await world.fetch(world.owner, "POST", `/v1/sessions/${sessionId}/turns`, JSON.stringify({ prompt }));
    assert.equal(sent.status, 200, await sent.clone().text());
    TurnSchema.parse(await sent.json());
    const offer = await host.next("TurnOffer");
    await host.claims(offer);
    await host.finishes(offer);
    return offer;
  };
  const patch = async (maxIdleSeconds: number) => {
    const patched = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/personas/${personaId}`,
      JSON.stringify({ maxIdleSeconds }),
    );
    assert.equal(patched.status, 200, await patched.clone().text());
  };

  const first = await host.next("TurnOffer");
  assert.equal(first.boxRetention, "Warm");
  assert.equal("maxIdleSeconds" in first, false);
  await host.claims(first);
  await host.finishes(first);

  await patch(600);
  const limited = await turn("limited");
  assert.equal(limited.boxRetention, "Warm");
  assert.equal(limited.maxIdleSeconds, 600);
  assert.equal(limited.idleSeconds, 900);

  await patch(0);
  assert.equal("maxIdleSeconds" in (await turn("no maximum")), false);

  await patch(1800);
  const raised = await turn("raised");
  assert.equal(raised.maxIdleSeconds, 1800);

  await host.says({ type: "BoxSuspended", sessionId, boxId: raised.boxId, diskBytes: 4_294_967_296 });
  assert.equal((await world.session(sessionId)).state, "Suspended");
  const woken = await turn("wake");
  assert.equal(woken.boxRetention, "Warm");
  assert.equal(woken.maxIdleSeconds, 1800);
  assert.equal((await world.session(sessionId)).state, "Idle");

  await host.says({ type: "BoxGone", sessionId, boxId: woken.boxId });
  assert.equal((await world.session(sessionId)).state, "Stopped");
  const rebooted = await turn("reboot");
  assert.equal(rebooted.boxRetention, "Warm");
  assert.equal(rebooted.maxIdleSeconds, 1800);
});
