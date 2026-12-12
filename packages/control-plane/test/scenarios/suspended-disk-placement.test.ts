import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, StartedSessionSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

const CASES = [
  { suspendedDiskMib: 68_928, placed: true },
  { suspendedDiskMib: 68_929, placed: false },
];

for (const { suspendedDiskMib, placed } of CASES) {
  test(`a v52 host holding 200000 MiB plus ${suspendedDiskMib} MiB of suspended disks of a 400000 MiB budget ${placed ? "places" : "queues"} a persona's default 131072 MiB box disk`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", {
      protocolVersion: 52,
      usage: { ...DEFAULT_USAGE, diskBudgetMib: 400_000, diskHeldMib: 200_000, suspendedDiskMib },
      diskRoom: { diskAvailableMib: 120_000, diskFloorMib: 47_628 },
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
      JSON.stringify({
        name: "Default disk",
        harness: "ClaudeCode",
        connectorIds: [],
        secretSetId: seeded.secretSetId,
      }),
    );
    assert.equal(created.status, 200, await created.clone().text());
    const persona = PersonaSchema.parse(await created.json());
    assert.equal(persona.boxDiskMib, 131_072);

    const started = await world.fetch(
      world.owner,
      "POST",
      "/v1/sessions",
      JSON.stringify({
        personaId: persona.personaId,
        repository: "https://github.com/acme/app",
        model: "opus",
        prompt: "build it",
      }),
    );
    assert.equal(started.status, 200, await started.clone().text());
    if (placed) {
      assert.equal(host.takeOffer().boxDiskMib, 131_072);
      return;
    }
    assert.equal(StartedSessionSchema.parse(await started.json()).session.state, "Queued");
    assert.equal(host.holds("TurnOffer"), false);
  });
}
