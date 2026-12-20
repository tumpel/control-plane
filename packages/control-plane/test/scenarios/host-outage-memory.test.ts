import assert from "node:assert/strict";
import { test } from "node:test";
import { HostSchema, PersonaSchema } from "@tumpel/schemas";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { SETTINGS, World } from "./harness/world.ts";

test("the memory of boxes lost in a host outage is released when the host reconnects, and a new start fits again", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 36130, memoryAvailableMib: 36130 };
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST, usage });
  host.quiet();
  const patched = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/hosts/${host.hostId}`,
    JSON.stringify({ memoryOversubscriptionPercent: 0 }),
  );
  assert.equal(patched.status, 200, await patched.clone().text());
  const [persona] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.ok(persona);
  const sized = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ boxMemoryMib: 10240 }),
  );
  assert.equal(sized.status, 200, await sized.clone().text());
  const readHost = async () => {
    const response = await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`);
    return HostSchema.parse(await response.json());
  };
  const heldMib = async () => {
    const read = await readHost();
    assert.ok(read.presence === "Online");
    return read.usage.memoryHeldMib;
  };
  const offers = [];
  for (const prompt of ["run on", "go warm", "go warm too"]) {
    await world.startSession({ prompt, tags: [], boxRetention: "Warm" });
    const offer = host.takeOffer();
    await host.claims(offer);
    offers.push(offer);
  }
  for (const offer of offers.slice(1)) await host.finishes(offer);
  await host.beats();
  assert.equal(await heldMib(), 30720);
  const waiting = await world.startSession({ prompt: "start while the host is full", tags: [] });
  assert.equal(waiting.state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);

  await host.closesSocket();
  await world.passes((SETTINGS.heartbeatDeadlineSeconds + 1) * 1000);
  assert.equal((await readHost()).presence, "Degraded");
  const back = await world.reconnect(host);
  back.quiet();
  await world.until("the reconnected host is welcomed", () => back.isWelcomed(), Boolean);
  await back.beats({ heldTurnIds: [], heldSessionIds: [] });

  assert.equal(await heldMib(), 10240);
  assert.equal(back.takeOffer().sessionId, waiting.sessionId);
});
