import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, PersonaSummarySchema, ProblemSchema, StartedSessionSchema, TurnSchema } from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import type { TurnOffer } from "./harness/supervisor.ts";
import { TENANT_ID, World } from "./harness/world.ts";

test("a persona takes a box disk from 1024 to 262144 MiB through create, PUT and PATCH and is refused 1023 and 262145", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [existing] = listItems(PersonaSummarySchema).parse(await listed.json());
  assert.ok(existing);
  const create = (name: string, boxDiskMib: number) =>
    world.fetch(
      world.owner,
      "POST",
      "/v1/personas",
      JSON.stringify({ name, harness: "ClaudeCode", secretSetId: existing.secretSetId, connectorIds: [], boxDiskMib }),
    );
  const large = await create("large", 262144);
  assert.equal(large.status, 200, await large.clone().text());
  const { personaId: largeId } = PersonaSchema.parse(await large.json());
  const readLarge = await world.fetch(world.owner, "GET", `/v1/personas/${largeId}`);
  assert.equal(PersonaSchema.parse(await readLarge.json()).boxDiskMib, 262144);
  const created = await create("small", 1024);
  assert.equal(created.status, 200, await created.clone().text());
  const { personaId } = PersonaSchema.parse(await created.json());
  const put = (boxDiskMib: number) =>
    world.fetch(
      world.owner,
      "PUT",
      `/v1/personas/${personaId}`,
      JSON.stringify({ name: "small", secretSetId: existing.secretSetId, connectorIds: [], boxDiskMib, files: [] }),
    );
  const patch = (boxDiskMib: number) =>
    world.fetch(world.owner, "PATCH", `/v1/personas/${personaId}`, JSON.stringify({ boxDiskMib }));
  const read = async () =>
    PersonaSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json()).boxDiskMib;
  assert.equal(await read(), 1024);

  for (const [write, boxDiskMib] of [
    [put, 262144],
    [patch, 1024],
    [put, 1024],
    [patch, 262144],
  ] as const) {
    const written = await write(boxDiskMib);
    assert.equal(written.status, 200, await written.clone().text());
    assert.equal(await read(), boxDiskMib);
  }
  for (const refused of [
    await create("tiny", 1023),
    await create("huge", 262145),
    await put(1023),
    await put(262145),
    await patch(1023),
    await patch(262145),
  ]) {
    assert.equal(refused.status, 400, await refused.clone().text());
    assert.match(ProblemSchema.parse(await refused.json()).detail, /boxDiskMib/);
  }
  assert.equal(await read(), 262144);
});

test("a session of a 1024 MiB persona boots a 1024 MiB disk, keeps it after the persona grows, and a session recorded before session_box_disk cold boots with its own disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1");
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [persona] = listItems(PersonaSummarySchema).parse(await listed.json());
  assert.ok(persona);
  const size = async (boxDiskMib: number) => {
    const patched = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/personas/${persona.personaId}`,
      JSON.stringify({ boxDiskMib }),
    );
    assert.equal(patched.status, 200, await patched.clone().text());
  };
  const start = async () => {
    const started = await world.fetch(
      world.owner,
      "POST",
      "/v1/sessions",
      JSON.stringify({
        personaId: persona.personaId,
        repository: "https://github.com/acme/app",
        model: "opus",
        prompt: "go",
      }),
    );
    assert.equal(started.status, 200, await started.clone().text());
    return StartedSessionSchema.parse(await started.json()).session;
  };
  const coldBoot = async (sessionId: string, first: TurnOffer): Promise<number | undefined> => {
    await host.claims(first);
    await host.finishes(first);
    await host.dropsIdleBox(first);
    const sent = await world.fetch(
      world.owner,
      "POST",
      `/v1/sessions/${sessionId}/turns`,
      JSON.stringify({ prompt: "continue" }),
    );
    assert.equal(sent.status, 200, await sent.clone().text());
    TurnSchema.parse(await sent.json());
    const second = host.takeOffer();
    await host.claims(second);
    await host.finishes(second);
    return second.boxDiskMib;
  };

  await size(1024);
  const small = await start();
  const smallOffer = host.takeOffer();
  assert.equal(smallOffer.boxDiskMib, 1024);
  await size(131072);
  assert.equal(await coldBoot(small.sessionId, smallOffer), 1024);

  const legacy = await start();
  const legacyOffer = host.takeOffer();
  assert.equal(legacyOffer.boxDiskMib, 131072);
  const sql = world.tenantStorage(TENANT_ID).sql;
  sql.exec("DELETE FROM session_box_disk WHERE session_id = ?", legacy.sessionId);
  sql.exec("UPDATE sessions SET box_disk_mib = 65536 WHERE session_id = ?", legacy.sessionId);
  assert.equal(await coldBoot(legacy.sessionId, legacyOffer), 65536);
});
