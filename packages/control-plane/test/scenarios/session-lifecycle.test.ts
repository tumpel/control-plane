import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConfigPlanSchema,
  CreateTriggerResultSchema,
  PersonaSchema,
  ProblemSchema,
  SessionLifecycleReadSchema,
  SessionSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { type Host, LIMITS, type Member, PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";
import { claimedForeman } from "./trigger-fixtures.ts";

const SECOND = 1000;
const STEP_ROWS_BOUND = 24;

const lifecycle = async (world: World, member: Member = world.owner) => {
  const response = await world.fetch(member, "GET", "/v1/session-lifecycle");
  assert.equal(response.status, 200, await response.clone().text());
  return SessionLifecycleReadSchema.parse(await response.json());
};

const setLifecycle = async (world: World, timeouts: Record<string, number>): Promise<void> => {
  const response = await world.fetch(world.owner, "PUT", "/v1/session-lifecycle", JSON.stringify(timeouts));
  assert.equal(response.status, 200, await response.clone().text());
};

const state = async (world: World, sessionId: string): Promise<string> => {
  const response = await world.fetch(world.owner, "GET", `/v1/sessions/${sessionId}`);
  assert.equal(response.status, 200, await response.clone().text());
  return SessionSchema.parse(await response.json()).state;
};

const dues = (world: World, sessionId: string) =>
  world
    .tenantSql()
    .exec<{ step: string; due_at: number }>(
      "SELECT step, due_at FROM session_lifecycle_dues WHERE session_id = ?",
      sessionId,
    )
    .toArray()
    .map(({ step, due_at }) => ({ step, dueAt: due_at }));

const boxOf = (message: unknown): string => z.object({ boxId: z.string() }).parse(message).boxId;

const idle = async (world: World, host: Host, prompt: string) => {
  const { sessionId } = await world.startSession({ prompt, tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  return { sessionId, boxId: offer.boxId };
};

const member = async (world: World): Promise<Member> => {
  const invited = await world.fetch(
    world.owner,
    "POST",
    "/v1/invitations",
    JSON.stringify({ email: "lifecycle-member@example.com", role: "Member" }),
  );
  const token = new URL((await invited.json()).acceptUrl).searchParams.get("token");
  const accepted = await world.postJson(
    "/v1/invitations/accept",
    { token },
    world.browser("lifecycle-member@example.com"),
  );
  assert.equal(accepted.status, 200, await accepted.clone().text());
  return { tenantId: TENANT_ID, token: (await world.device(TENANT_ID, "lifecycle-member@example.com")).token };
};

const planned = async (world: World, config: Record<string, unknown>, action: "plan" | "apply") => {
  const response = await world.fetch(
    world.owner,
    "POST",
    `/v1/tenant-config/${action}`,
    JSON.stringify({ config, files: [], secretValues: [], expiryValues: [] }),
  );
  assert.equal(response.status, 200, await response.clone().text());
  return ConfigPlanSchema.parse(await response.json()).changes.filter(
    (change) => change.resource === "SessionLifecycle",
  );
};

test("a new tenant reads 300 seconds for each timeout, an Owner sets them, a Member is refused, a persona overrides them and a config sets or keeps them", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  assert.deepEqual(await lifecycle(world), {
    timeouts: {},
    resolved: { idleSeconds: 300, suspendedSeconds: 300, stoppedSeconds: 300 },
  });

  await setLifecycle(world, { idleSeconds: 60, suspendedSeconds: 120, stoppedSeconds: 180 });
  const owned = {
    timeouts: { idleSeconds: 60, suspendedSeconds: 120, stoppedSeconds: 180 },
    resolved: { idleSeconds: 60, suspendedSeconds: 120, stoppedSeconds: 180 },
  };
  assert.deepEqual(await lifecycle(world), owned);

  const reader = await member(world);
  const refused = await world.fetch(reader, "PUT", "/v1/session-lifecycle", JSON.stringify({ idleSeconds: 1 }));
  assert.equal(refused.status, 403);
  assert.equal(ProblemSchema.parse(await refused.json()).code, "OwnerRequired");
  assert.deepEqual(await lifecycle(world, reader), owned);

  const [listed] = (await (await world.fetch(world.owner, "GET", "/v1/personas")).json()).items;
  const path = `/v1/personas/${listed.personaId}`;
  const patched = await world.fetch(
    world.owner,
    "PATCH",
    path,
    JSON.stringify({ sessionLifecycle: { idleSeconds: 30 } }),
  );
  assert.equal(patched.status, 200, await patched.clone().text());
  const persona = PersonaSchema.parse(await (await world.fetch(world.owner, "GET", path)).json());
  assert.deepEqual(persona.sessionLifecycle, { idleSeconds: 30 });
  assert.deepEqual(persona.resolvedSessionLifecycle, { idleSeconds: 30, suspendedSeconds: 120, stoppedSeconds: 180 });

  const config = { personas: [], secretSets: [], harnessPins: [], hosts: [] };
  const timed = { ...config, sessionLifecycle: { idleSeconds: 90, suspendedSeconds: 120, stoppedSeconds: 180 } };
  assert.deepEqual(await planned(world, timed, "plan"), [
    {
      action: "Update",
      resource: "SessionLifecycle",
      name: "SessionLifecycle",
      description: "update the session lifecycle timeouts to idleSeconds 90, suspendedSeconds 120, stoppedSeconds 180",
    },
  ]);
  assert.equal((await planned(world, timed, "apply")).length, 1);
  const applied = { idleSeconds: 90, suspendedSeconds: 120, stoppedSeconds: 180 };
  assert.deepEqual(await lifecycle(world), { timeouts: applied, resolved: applied });
  assert.deepEqual(await planned(world, config, "apply"), []);
  assert.deepEqual(await lifecycle(world), { timeouts: applied, resolved: applied });

  const memberApply = await world.fetch(
    reader,
    "POST",
    "/v1/tenant-config/apply",
    JSON.stringify({
      config: { ...config, sessionLifecycle: { idleSeconds: 5 } },
      files: [],
      secretValues: [],
      expiryValues: [],
    }),
  );
  assert.equal(memberApply.status, 403);
  assert.equal(ProblemSchema.parse(await memberApply.json()).code, "OwnerRequired");
  assert.deepEqual(await lifecycle(world), { timeouts: applied, resolved: applied });
});

test("timeouts of 60, 120 and 180 seconds walk a session from Idle to Archived 60, 180 and 360 seconds after its turn ends, each step within its row bound", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await setLifecycle(world, { idleSeconds: 60, suspendedSeconds: 120, stoppedSeconds: 180 });
  const host = await world.hostOnline("host-1");
  const { sessionId, boxId } = await idle(world, host, "walk the lifecycle");
  const ended = Date.now();
  assert.equal(await state(world, sessionId), "Idle");
  assert.deepEqual(dues(world, sessionId), [{ step: "Suspend", dueAt: ended + 60 * SECOND }]);

  await world.tick(60 * SECOND - 1);
  await world.alarmStep();
  assert.equal(host.received("BoxSuspend").length, 0);
  await world.tick(1);
  let before = world.tenantRowsWritten();
  assert.ok(await world.alarmStep());
  assert.deepEqual(await host.next("BoxSuspend"), { type: "BoxSuspend", sessionId, boxId });
  assert.equal(await state(world, sessionId), "Stopping");
  await host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1_073_741_824 });
  let written = world.tenantRowsWritten() - before;
  assert.ok(written <= STEP_ROWS_BOUND, `the Suspend step wrote ${written} rows, over ${STEP_ROWS_BOUND}`);
  assert.equal(await state(world, sessionId), "Suspended");
  assert.deepEqual(dues(world, sessionId), [{ step: "Stop", dueAt: ended + 180 * SECOND }]);

  await world.tick(120 * SECOND);
  before = world.tenantRowsWritten();
  assert.ok(await world.alarmStep());
  assert.deepEqual(await host.next("BoxTeardown"), { type: "BoxTeardown", sessionId, boxId });
  await host.says({ type: "BoxGone", sessionId, boxId });
  written = world.tenantRowsWritten() - before;
  assert.ok(written <= STEP_ROWS_BOUND, `the Stop step wrote ${written} rows, over ${STEP_ROWS_BOUND}`);
  assert.equal(await state(world, sessionId), "Stopped");
  assert.deepEqual(dues(world, sessionId), [{ step: "Archive", dueAt: ended + 360 * SECOND }]);

  await world.tick(180 * SECOND);
  before = world.tenantRowsWritten();
  assert.ok(await world.alarmStep());
  written = world.tenantRowsWritten() - before;
  assert.ok(written <= STEP_ROWS_BOUND, `the Archive step wrote ${written} rows, over ${STEP_ROWS_BOUND}`);
  assert.equal(await state(world, sessionId), "Archived");
  assert.deepEqual(dues(world, sessionId), []);
});

test("a send between the Suspend step and the host's reply waits, then wakes the session from Suspended", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await setLifecycle(world, { idleSeconds: 60 });
  const host = await world.hostOnline("host-1");
  const { sessionId, boxId } = await idle(world, host, "suspend me");
  await world.tick(60 * SECOND);
  assert.ok(await world.alarmStep());
  await host.next("BoxSuspend");

  const sent = await world.sendTurn(sessionId, "carry on");
  assert.equal(host.received("TurnOffer").length, 0);
  assert.deepEqual(dues(world, sessionId), []);
  await host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1_073_741_824 });

  const offer = await host.next("TurnOffer");
  assert.deepEqual([offer.turnId, offer.sessionId], [sent.turnId, sessionId]);
  assert.deepEqual(dues(world, sessionId), []);
});

test("a Suspend step resent after the host reconnects settles the session once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await setLifecycle(world, { idleSeconds: 60 });
  const host = await world.hostOnline("host-1");
  const { sessionId, boxId } = await idle(world, host, "survive a reconnect");
  host.close();
  await world.tick(60 * SECOND);
  assert.ok(await world.alarmStep());

  const back = await world.reconnect(host);
  await back.arrives("BoxSuspend");
  assert.deepEqual(
    back.received("BoxSuspend").map(boxOf),
    [boxId],
    "the reconnected host is asked to suspend the box once",
  );
  assert.equal(back.received("BoxTeardown").length, 0);
  await back.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1_073_741_824 });
  await back.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1_073_741_824 });
  assert.equal(await state(world, sessionId), "Suspended");
  const suspended = world.events(world.owner).filter((event) => event === "SessionSuspended");
  assert.equal(suspended.length, 1);
});

const archive = async (world: World, host: Host, sessionId: string, boxId: string): Promise<void> => {
  await world.tick(SECOND);
  assert.ok(await world.alarmStep());
  assert.equal(boxOf(await host.next("BoxSuspend")), boxId);
  await host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1_073_741_824 });
  await world.tick(SECOND);
  assert.ok(await world.alarmStep());
  assert.equal(boxOf(await host.next("BoxTeardown")), boxId);
  await host.says({ type: "BoxGone", sessionId, boxId });
  await world.tick(SECOND);
  assert.ok(await world.alarmStep());
  assert.equal(await state(world, sessionId), "Archived");
};

test("a rate-limit wake and a schedule trigger each wake a session the lifecycle archived on a fresh box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await setLifecycle(world, { idleSeconds: 1, suspendedSeconds: 1, stoppedSeconds: 1 });
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  const { sessionId } = foreman.session;
  const profile = {
    writesPerMinute: 1,
    hostFramesPerMinute: LIMITS.hostFramesPerMinute,
    usage: [{ measure: "RowsWritten", window: "Hour", limit: 1_000_000 }],
  };
  assert.equal((await world.fetch(world.owner, "PUT", "/v1/limits", JSON.stringify(profile))).status, 200);
  await world.tick(60 * SECOND - (Date.now() % (60 * SECOND)));
  const spent = JSON.stringify({ name: "spend-the-window", secrets: [] });
  assert.equal((await world.fetch(world.owner, "POST", "/v1/secret-sets", spent)).status, 200);
  const wakeAt = Date.now() + 60 * SECOND;
  const start = JSON.stringify({
    personaId,
    repository: "https://github.com/acme/app",
    model: "opus",
    prompt: "build",
  });
  assert.equal((await world.fetch(foreman.token, "POST", "/v1/sessions", start)).status, 429);
  await host.finishes(foreman.offer);
  const triggerAt = wakeAt + 60 * SECOND;
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "wake-archived",
        source: { kind: "Schedule", when: { kind: "At", at: new Date(triggerAt).toISOString() } },
        personaId,
        model: "opus",
        prompt: "wake from the archive",
        sessionId,
      },
      principalId: PRINCIPAL_ID,
      now: Date.now(),
    }),
  );
  assert.equal(created.kind, "Created");

  await archive(world, host, sessionId, foreman.offer.boxId);
  assert.equal(world.tenantSql().exec("SELECT trigger_id FROM triggers").toArray().length, 1);
  assert.equal(world.tenantSql().exec("SELECT session_id FROM rate_limit_wakes").toArray().length, 1);

  await world.tick(wakeAt - Date.now());
  assert.ok(await world.alarmStep());
  const woken = await host.next("TurnOffer");
  assert.equal(woken.sessionId, sessionId);
  assert.notEqual(woken.boxId, foreman.offer.boxId);
  assert.match(woken.prompt, /^Tumpel refused your POST \/v1\/sessions at /);
  await host.claims(woken);
  await host.finishes(woken);
  await archive(world, host, sessionId, woken.boxId);

  await world.tick(triggerAt - Date.now());
  assert.ok(await world.alarmStep());
  const triggered = await host.next("TurnOffer");
  assert.equal(triggered.sessionId, sessionId);
  assert.notEqual(triggered.boxId, woken.boxId);
  assert.equal(triggered.prompt, "wake from the archive");
});
