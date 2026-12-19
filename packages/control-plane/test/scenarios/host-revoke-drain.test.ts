import assert from "node:assert/strict";
import { test } from "node:test";
import { CloseCode, ProblemSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

const HOST_DRAIN_MS = 4 * 60 * 60 * 1000;

test("revoking a host lets its running turn finish and snapshot before the channel closes, and moves both sessions off the host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "box", { protocolVersion: 44 });
  const idle = await world.startSession({ prompt: "leave a warm box", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  const running = await world.startSession({ prompt: "run while the host is revoked", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal((await world.session(idle.sessionId)).state, "Stopped");
  assert.equal((await world.session(running.sessionId)).state, "Running");
  const again = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(again.status, 200, await again.clone().text());
  assert.equal((await world.session(running.sessionId)).state, "Running");
  host.assertOpen("while its running turn drains");

  await host.finishes(offer);
  await world.alarmStep();
  assert.equal((await host.closed()).code, CloseCode.Revoked);
  assert.equal((await world.turn(offer.turnId)).state, "Completed");
  assert.equal((await world.session(running.sessionId)).state, "Stopped");
});

test("a turn still running when the drain limit passes fails HostRevoked, and its session reads Failed and refuses a send naming the host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "box", { protocolVersion: 44 });
  const session = await world.startSession({ prompt: "run past the drain limit", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  await world.tick(HOST_DRAIN_MS);
  await world.alarmStep();

  assert.equal((await host.closed()).code, CloseCode.Revoked);
  const failed = await world.turn(offer.turnId);
  assert.equal(failed.state === "Failed" && failed.reason, "HostRevoked");
  assert.match(failed.state === "Failed" ? failed.detail : "", /host box was revoked before this turn finished/);
  assert.equal((await world.session(session.sessionId)).state, "Failed");
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "go on" }),
  );
  assert.equal(sent.status, 409);
  const problem = ProblemSchema.parse(await sent.json());
  assert.equal(problem.code, "SessionFailed");
  assert.match(problem.detail, /HostRevoked: host box was revoked/);
});

test("revoking a host again fails the idle sessions an earlier revoke left stranded on it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "box", { protocolVersion: 44 });
  const session = await world.startSession({ prompt: "leave a warm box", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  world.db.sql.exec("UPDATE hosts SET state = 'Revoked' WHERE host_id = ?", host.hostId);
  assert.equal((await world.session(session.sessionId)).state, "Idle");

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());

  assert.equal((await host.closed()).code, CloseCode.Revoked);
  assert.equal((await world.session(session.sessionId)).state, "Failed");
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "go on" }),
  );
  assert.equal(sent.status, 409);
  const problem = ProblemSchema.parse(await sent.json());
  assert.equal(problem.code, "SessionFailed");
  assert.match(problem.detail, /its host box was revoked before the session moved off it/);
});
