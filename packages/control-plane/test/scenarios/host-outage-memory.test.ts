import assert from "node:assert/strict";
import { test } from "node:test";
import { HostSchema, PersonaSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { SETTINGS, World } from "./harness/world.ts";

test("the memory of boxes lost in a host outage is released when the host reconnects, and a new start fits again", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 36130, memoryAvailableMib: 36130 };
  const host = await world.online(world.owner, "host-1", { usage });
  host.quiet();
  const [persona] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.ok(persona);
  const sized = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ boxMemoryMib: 10240 }),
  );
  assert.equal(sized.status, 200, await sized.clone().text());
  const heldMib = async () => {
    const response = await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`);
    const read = HostSchema.parse(await response.json());
    assert.equal(read.presence, "Online");
    return read.presence === "Online" ? read.usage.memoryHeldMib : null;
  };
  const offers = [];
  for (const prompt of ["run on", "go warm", "go warm too"]) {
    await world.startSession({ prompt, tags: [] });
    const offer = host.takeOffer();
    await host.claims(offer);
    offers.push(offer);
  }
  const [running, ...warm] = offers;
  assert.ok(running);
  for (const offer of warm) await host.finishes(offer);
  await host.beats({ heldTurnIds: [running.turnId], heldSessionIds: offers.map((offer) => offer.sessionId) });
  assert.equal(await heldMib(), 30720);
  const waiting = await world.startSession({ prompt: "start while the host is full", tags: [] });
  assert.equal(host.holds("TurnOffer"), false);

  await host.closesSocket();
  await world.passes((SETTINGS.heartbeatDeadlineSeconds + 1) * 1000);
  const back = await world.reconnect(host);
  back.quiet();
  await back.beats({ heldTurnIds: [], heldSessionIds: [] });

  assert.equal(await heldMib(), 10240);
  assert.equal(back.takeOffer().sessionId, waiting.sessionId);
});
