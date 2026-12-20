import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, StartedSessionSchema } from "@tumpel/schemas";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

test("a host's suspended disks queue a default 131072 MiB start one MiB over budget, a heartbeat lowering only them offers it, and they add to that unacknowledged offer so a second start queues", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", {
    protocolVersion: CHANNEL_PROTOCOL_NEWEST,
    usage: { ...DEFAULT_USAGE, diskBudgetMib: 300_000, diskHeldMib: 0, suspendedDiskMib: 168_929 },
    diskRoom: { diskAvailableMib: 1_000_000, diskFloorMib: 47_628 },
  });
  const patched = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/hosts/${host.hostId}`,
    JSON.stringify({ diskOversubscriptionPercent: 0 }),
  );
  assert.equal(patched.status, 200, await patched.clone().text());
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [seeded] = PersonaSchema.array().parse(await listed.json());
  assert.ok(seeded);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/personas",
    JSON.stringify({ name: "Default disk", harness: "ClaudeCode", connectorIds: [], secretSetId: seeded.secretSetId }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const persona = PersonaSchema.parse(await created.json());
  assert.equal(persona.boxDiskMib, 131_072);
  const start = (prompt: string) =>
    world.fetch(
      world.owner,
      "POST",
      "/v1/sessions",
      JSON.stringify({
        personaId: persona.personaId,
        repository: "https://github.com/acme/app",
        model: "opus",
        prompt,
      }),
    );

  const first = await start("build part one");
  assert.equal(first.status, 200, await first.clone().text());
  const { session } = StartedSessionSchema.parse(await first.json());
  assert.equal(session.state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);

  await host.reports({});
  await host.reports({});
  assert.equal(host.holds("TurnOffer"), false);
  await host.reports({ suspendedDiskMib: 168_928 });
  await host.beats();
  const offer = host.takeOffer();
  assert.deepEqual([offer.sessionId, offer.boxDiskMib], [session.sessionId, 131_072]);

  const second = await start("build part two");
  assert.equal(second.status, 200, await second.clone().text());
  assert.equal(StartedSessionSchema.parse(await second.json()).session.state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);
});
