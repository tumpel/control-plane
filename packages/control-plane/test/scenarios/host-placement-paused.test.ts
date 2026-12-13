import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BoxMemoryLimit,
  ClaudeSetupSchema,
  HostSchema,
  ProblemSchema,
  SecretSetSchema,
  StartSessionResultSchema,
  TurnSchema,
} from "@tumpel/schemas";
import { flight } from "./harness/runtime.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

const BOX = BoxMemoryLimit.DefaultMib;

const pause = async (world: World, hostId: string): Promise<void> => {
  const patched = await world.fetch(world.owner, "PATCH", `/v1/hosts/${hostId}`, '{"placement":"Paused"}');
  assert.equal(patched.status, 200, await patched.clone().text());
};

test("a send to a stopped session whose only fitting host is paused is held, even while another host is under pressure", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const paused = await world.hostOnline("paused");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = paused.takeOffer();
  await paused.claims(first);
  await paused.finishes(first);
  await paused.dropsIdleBox(first);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  const pressed = await world.hostOnline("pressed");
  await pressed.reports({ memoryAvailableMib: 4095 });
  await pause(world, paused.hostId);

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  assert.equal(TurnSchema.parse(await sent.json()).state, "Offered");
  await world.passes(60_000);
  assert.equal(paused.holds("TurnOffer"), false);
  assert.equal(pressed.holds("TurnOffer"), false);
});

test("a send to a stopped session is refused when only a host under pressure fits it, even beside a paused host too small for it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const pressed = await world.hostOnline("pressed");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = pressed.takeOffer();
  await pressed.claims(first);
  await pressed.finishes(first);
  await pressed.dropsIdleBox(first);
  const small = await world.online(world.owner, "small", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: BOX / 2 } });
  await pause(world, small.hostId);
  await pressed.reports({ memoryAvailableMib: 4095 });

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 409, await sent.clone().text());
  assert.equal(ProblemSchema.parse(await sent.json()).code, "PoolExhausted");
});

test("a send to a stopped session is refused when only a host under pressure fits it, beside a paused host that has not reported", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const pressed = await world.hostOnline("pressed");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = pressed.takeOffer();
  await pressed.claims(first);
  await pressed.finishes(first);
  await pressed.dropsIdleBox(first);
  const { hostId } = await world.enrol(world.owner, "silent");
  await pause(world, hostId);
  await pressed.reports({ memoryAvailableMib: 4095 });

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 409, await sent.clone().text());
  assert.equal(ProblemSchema.parse(await sent.json()).code, "PoolExhausted");
});

test("a pause queues a new start, while the host's running turn finishes and a send already waiting there for room starts there", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const paused = await world.online(world.owner, "paused", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: 2 * BOX } });
  await world.startSession({ prompt: "keep running", tags: [] });
  const running = paused.takeOffer();
  await paused.claims(running);
  const cold = await world.startSession({ prompt: "leave a stopped session", tags: [] });
  const coldOffer = paused.takeOffer();
  await paused.claims(coldOffer);
  await paused.finishes(coldOffer);
  await paused.dropsIdleBox(coldOffer);
  await world.startSession({ prompt: "leave an idle box", tags: [] });
  const idle = paused.takeOffer();
  await paused.claims(idle);
  await paused.finishes(idle);
  await paused.reports({ memoryHeldMib: 2 * BOX });
  const waiting = await world.sendTurn(cold.sessionId, "wait for room");
  assert.equal((await world.session(idle.sessionId)).state, "Stopping");
  assert.equal(paused.holds("TurnOffer"), false);

  await pause(world, paused.hostId);
  const late = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start after the pause", tags: [] }),
  );
  assert.equal(late.started.kind, "Started", JSON.stringify(late));
  const queued = late.started.kind === "Started" ? late.started.started.session : undefined;
  assert.equal(queued?.state, "Queued");

  await paused.finishes(running);
  assert.equal((await world.turn(running.turnId)).state, "Completed");
  await paused.dropsIdleBox(idle);
  await paused.beats();
  assert.equal(paused.holds("TurnOffer"), false);
  await paused.reports({ memoryHeldMib: BOX });
  const offered = paused.takeOffer();
  assert.equal(offered.turnId, waiting.turnId);
  await paused.claims(offered);
  await paused.finishes(offered);
  assert.equal((await world.turn(offered.turnId)).state, "Completed");

  await paused.reports({ memoryBudgetMib: 4 * BOX, memoryHeldMib: 2 * BOX });
  assert.equal((await world.session(queued?.sessionId ?? "")).state, "Queued");
  assert.equal(paused.holds("TurnOffer"), false);
});

const startSetup = async (world: World): Promise<Response> => {
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "setup", secrets: [] }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const { secretSetId } = SecretSetSchema.parse(await created.json());
  return world.fetch(world.owner, "POST", "/v1/claude-setups", JSON.stringify({ secretSetId }));
};

test("a setup waiting for an evicted box on a host paused after it was placed is offered there, through a heartbeat still short of memory", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "small", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: 6000 } });
  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = host.takeOffer();
  await host.claims(idle);
  await host.finishes(idle);
  await host.reports({ memoryHeldMib: 2048 });
  const started = await startSetup(world);
  assert.equal(started.status, 200, await started.clone().text());
  const { claudeSetupId } = ClaudeSetupSchema.parse(await started.json());
  host.take("BoxTeardown");

  await pause(world, host.hostId);
  await host.dropsIdleBox(idle);
  await host.beats();
  assert.equal(host.holds("ClaudeSetupBoxOffer"), false);
  const read = await world.fetch(world.owner, "GET", `/v1/claude-setups/${claudeSetupId}`);
  assert.equal(ClaudeSetupSchema.parse(await read.json()).status.state, "Starting");

  await host.reports({ memoryHeldMib: 0 });
  assert.equal((await host.next("ClaudeSetupBoxOffer")).claudeSetupId, claudeSetupId);
});

test("a setup refused beside a paused host and a host short of disk tells the person to resume the paused host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const paused = await world.hostOnline("paused");
  await pause(world, paused.hostId);
  await world.online(world.owner, "cramped", { usage: { ...DEFAULT_USAGE, diskBudgetMib: 1024, diskHeldMib: 1024 } });

  const started = await startSetup(world);

  assert.equal(started.status, 409, await started.clone().text());
  assert.match(
    ProblemSchema.parse(await started.json()).fix ?? "",
    /^Resume a paused host, or lower the persona's boxDiskMib/,
  );
});

test("a resume whose wake fails after the write is retried, and the retry offers the queued start and the held turn on a v42 host with no heartbeat", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "only", { protocolVersion: 42 });
  const cold = await world.startSession({ prompt: "leave a stopped session", tags: [] });
  const coldOffer = host.takeOffer();
  await host.claims(coldOffer);
  await host.finishes(coldOffer);
  await host.dropsIdleBox(coldOffer);
  await pause(world, host.hostId);
  const queued = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start while paused", tags: [] }),
  );
  assert.equal(queued.started.kind, "Started", JSON.stringify(queued));
  const start = queued.started.kind === "Started" ? queued.started.started : undefined;
  assert.equal(start?.session.state, "Queued");
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${cold.sessionId}/turns`,
    JSON.stringify({ prompt: "send while paused" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const heldTurn = TurnSchema.parse(await sent.json());
  assert.equal(heldTurn.state, "Offered");

  const wake = world.holdTenantCall("hostAdmissionRaised");
  const failed = wake.reached.then(() => wake.fail(new Error("the tenant restarted before it woke the host's work")));
  const resume = () => world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}`, '{"placement":"Open"}');
  const first = await resume();
  assert.equal(first.status, 500);
  await failed;
  assert.deepEqual(flight.faults.splice(0).map(String), ["Error: the tenant restarted before it woke the host's work"]);
  assert.equal(
    HostSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`)).json()).placement,
    "Open",
  );
  assert.equal(host.holds("TurnOffer"), false);

  assert.equal((await resume()).status, 200);
  assert.deepEqual(
    [host.takeOffer().turnId, host.takeOffer().turnId].sort(),
    [start?.turn.turnId, heldTurn.turnId].sort(),
  );
});

test("a percentage raise on a v42 host leaves the tenant unwoken, and a resume of the same host wakes it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "only", { protocolVersion: 42 });
  await pause(world, host.hostId);
  const wakes = t.mock.method(world.tenantOperations(), "hostAdmissionRaised");
  const patch = (body: object) => world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}`, JSON.stringify(body));

  assert.equal((await patch({ memoryOversubscriptionPercent: 60, diskOversubscriptionPercent: 200 })).status, 200);
  assert.equal(wakes.mock.callCount(), 0);
  assert.equal((await patch({ placement: "Open" })).status, 200);
  assert.equal(wakes.mock.callCount(), 1);
});
