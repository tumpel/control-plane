import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigPlanSchema, ProblemSchema, SessionLifecycleTimersSchema, TriggerSchema } from "@tumpel/schemas";
import { z } from "zod";
import { TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";
import { statusTrigger } from "./trigger-fixtures.ts";

const TIMERS = { idleSeconds: 60, suspendedSeconds: 120, stoppedSeconds: 180 };
const EMPTY_CONFIG = { personas: [], secretSets: [], harnessPins: [], hosts: [] };

const DueSchema = z.object({ step: z.string(), due_at: z.string() });

const dues = (world: World, sessionId: string): z.infer<typeof DueSchema>[] =>
  DueSchema.array().parse(
    world.tenantSql().exec("SELECT step, due_at FROM session_lifecycle_dues WHERE session_id = ?", sessionId).toArray(),
  );

const notices = (world: World, sessionId: string): { step: string; dueAt: string }[] =>
  z
    .object({ step: z.string(), dueAt: z.string() })
    .array()
    .parse(
      world
        .tenantSql()
        .exec(
          "SELECT json_extract(payload, '$.step') AS step, json_extract(payload, '$.dueAt') AS dueAt FROM events JOIN event_sessions USING (event_id) WHERE session_id = ? AND json_extract(payload, '$.event') = 'SessionStepScheduled' ORDER BY event_id",
          sessionId,
        )
        .toArray(),
    );

const setTimers = async (world: World): Promise<void> => {
  const set = await world.fetch(world.owner, "PUT", "/v1/session-lifecycle", JSON.stringify(TIMERS));
  assert.equal(set.status, 200, await set.clone().text());
};

test("an Owner sets the lifecycle timers through REST and config, a Member reads them, and a config without them keeps them", async (t) => {
  const world = await World.open();
  t.after(() => world.close());

  const fresh = await world.fetch(world.owner, "GET", "/v1/session-lifecycle");
  assert.equal(fresh.status, 200, await fresh.clone().text());
  const defaults = SessionLifecycleTimersSchema.parse(await fresh.json());
  assert.deepEqual([defaults.idleSeconds, defaults.suspendedSeconds, defaults.stoppedSeconds], [300, 300, 300]);

  const set = await world.fetch(world.owner, "PUT", "/v1/session-lifecycle", JSON.stringify(TIMERS));
  assert.equal(set.status, 200, await set.clone().text());
  assert.deepEqual(SessionLifecycleTimersSchema.parse(await set.json()), { ...TIMERS, updatedAt: Date.now() });
  const read = await world.fetch(world.owner, "GET", "/v1/session-lifecycle");
  assert.deepEqual(SessionLifecycleTimersSchema.parse(await read.json()), { ...TIMERS, updatedAt: Date.now() });

  const invited = await world.fetch(
    world.owner,
    "POST",
    "/v1/invitations",
    JSON.stringify({ email: "member@example.com", role: "Member" }),
  );
  const invitation = new URL((await invited.json()).acceptUrl).searchParams.get("token");
  const accepted = await world.postJson(
    "/v1/invitations/accept",
    { token: invitation },
    world.browser("member@example.com"),
  );
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const member = { tenantId: TENANT_ID, token: (await world.device(TENANT_ID, "member@example.com")).token };
  const memberRead = await world.fetch(member, "GET", "/v1/session-lifecycle");
  assert.equal(memberRead.status, 200, await memberRead.clone().text());
  assert.equal(SessionLifecycleTimersSchema.parse(await memberRead.json()).idleSeconds, 60);
  const memberSet = await world.fetch(member, "PUT", "/v1/session-lifecycle", JSON.stringify(TIMERS));
  assert.equal(memberSet.status, 403);
  assert.equal(ProblemSchema.parse(await memberSet.json()).code, "OwnerRequired");

  const lifecycleChanges = async (config: unknown) => {
    const planned = await world.fetch(
      world.owner,
      "POST",
      "/v1/tenant-config/plan",
      JSON.stringify({ config, files: [], secretValues: [], expiryValues: [] }),
    );
    assert.equal(planned.status, 200, await planned.clone().text());
    return ConfigPlanSchema.parse(await planned.json()).changes.filter(
      (change) => change.resource === "SessionLifecycle",
    );
  };
  const wanted = { idleSeconds: 90, suspendedSeconds: 120, stoppedSeconds: 180 };
  assert.deepEqual(
    (await lifecycleChanges({ ...EMPTY_CONFIG, sessionLifecycle: wanted })).map(({ action, name }) => [action, name]),
    [["Update", "SessionLifecycle"]],
  );
  assert.deepEqual(await lifecycleChanges({ ...EMPTY_CONFIG, sessionLifecycle: TIMERS }), []);
  assert.deepEqual(await lifecycleChanges(EMPTY_CONFIG), []);

  const memberApply = await world.fetch(
    member,
    "POST",
    "/v1/tenant-config/apply",
    JSON.stringify({
      config: { ...EMPTY_CONFIG, sessionLifecycle: wanted },
      files: [],
      secretValues: [],
      expiryValues: [],
    }),
  );
  assert.equal(memberApply.status, 403);
  const kept = await world.fetch(world.owner, "GET", "/v1/session-lifecycle");
  assert.equal(SessionLifecycleTimersSchema.parse(await kept.json()).idleSeconds, 60);
});

test("a crew session walks Idle to Archived on its own timers, and its crew hears each step first", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  await setTimers(world);

  const listener = await world.startSession({ prompt: "lead the crew", tags: ["role:listener"] });
  const lead = host.takeOffer();
  await host.claims(lead);
  await world.subscribe(listener, {
    prompt: "react to crew steps",
    goal: "every crew step is seen",
    events: ["SessionStepScheduled"],
    crewTags: ["crew:walk"],
  });
  const crew = await world.startSession({ prompt: "do the crew work", tags: ["crew:walk"] });
  const work = host.takeOffer();
  const own = await world.subscribe(crew, {
    prompt: "own subscription",
    goal: "the crew work is done",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  await host.claims(work);
  await host.finishes(work);
  const idleAt = Date.now();
  assert.equal((await world.session(crew.sessionId)).state, "Idle");
  assert.deepEqual(dues(world, crew.sessionId), [{ step: "Suspend", due_at: new Date(idleAt + 60_000).toISOString() }]);
  const idle = await world.session(crew.sessionId);
  assert.deepEqual("next" in idle ? idle.next : null, {
    step: "Suspend",
    dueAt: new Date(idleAt + 60_000).toISOString(),
  });

  await world.passes(59_000);
  await world.alarmStep();
  assert.equal((await world.session(crew.sessionId)).state, "Idle");

  await world.passes(1_000);
  await world.alarmStep();
  assert.equal((await world.session(crew.sessionId)).state, "Stopping");
  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", sessionId: crew.sessionId, boxId: work.boxId });
  await host.says({ type: "BoxSuspended", sessionId: crew.sessionId, boxId: work.boxId, diskBytes: 4_294_967_296 });
  assert.equal((await world.session(crew.sessionId)).state, "Suspended");
  assert.deepEqual(dues(world, crew.sessionId), [{ step: "Stop", due_at: new Date(idleAt + 180_000).toISOString() }]);

  await host.says({ type: "BoxSuspended", sessionId: crew.sessionId, boxId: work.boxId, diskBytes: 4_294_967_296 });
  assert.equal(notices(world, crew.sessionId).length, 2);

  await world.passes(120_000);
  await world.alarmStep();
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", sessionId: crew.sessionId, boxId: work.boxId });
  await host.says({ type: "BoxSuspended", sessionId: crew.sessionId, boxId: work.boxId, diskBytes: 4_294_967_296 });
  assert.equal((await world.session(crew.sessionId)).state, "Stopping");
  await host.says({ type: "BoxGone", sessionId: crew.sessionId, boxId: work.boxId });
  assert.equal((await world.session(crew.sessionId)).state, "Stopped");
  assert.equal(
    world.tenantSql().exec("SELECT snapshot_id FROM snapshots WHERE session_id = ?", crew.sessionId).toArray().length,
    1,
  );

  await world.passes(180_000);
  await world.alarmStep();
  assert.equal((await world.session(crew.sessionId)).state, "Archived");
  assert.deepEqual(dues(world, crew.sessionId), []);
  assert.equal(world.deletionSends.length, 1);
  assert.equal(
    world.tenantSql().exec("SELECT snapshot_id FROM snapshots WHERE session_id = ?", crew.sessionId).toArray().length,
    0,
  );
  assert.deepEqual(notices(world, crew.sessionId), [
    { step: "Suspend", dueAt: new Date(idleAt + 60_000).toISOString() },
    { step: "Stop", dueAt: new Date(idleAt + 180_000).toISOString() },
    { step: "Archive", dueAt: new Date(idleAt + 360_000).toISOString() },
  ]);
  assert.equal((await world.subscription(own.subscriptionId)).state, "Active");

  await host.finishes(lead);
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, listener.sessionId);
  for (const step of ["Suspend", "Stop", "Archive"]) {
    assert.match(delivery.prompt, new RegExp(`"event":"SessionStepScheduled"[^}]*"step":"${step}"`));
  }
  assert.match(delivery.prompt, new RegExp(`"sessionId":"${crew.sessionId}"`));

  await world.sendTurn(crew.sessionId, "wake from the archive");
  const woken = await host.next("TurnOffer");
  assert.equal(woken.sessionId, crew.sessionId);
  assert.notEqual(woken.boxId, work.boxId);
  assert.equal(woken.snapshots.length, 0);
});

test("a send during a Suspend step waits for BoxSuspended, and a timer change leaves an announced step at its time", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  await setTimers(world);
  const session = await world.startSession({ prompt: "work then rest", tags: [] });
  const work = host.takeOffer();
  await host.claims(work);
  await host.finishes(work);
  const idleAt = Date.now();

  const changed = await world.fetch(
    world.owner,
    "PUT",
    "/v1/session-lifecycle",
    JSON.stringify({ ...TIMERS, idleSeconds: 600 }),
  );
  assert.equal(changed.status, 200, await changed.clone().text());
  await world.restartTenant();
  assert.deepEqual(dues(world, session.sessionId), [
    { step: "Suspend", due_at: new Date(idleAt + 60_000).toISOString() },
  ]);

  await world.passes(60_000);
  await world.alarmStep();
  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", sessionId: session.sessionId, boxId: work.boxId });
  await world.sendTurn(session.sessionId, "keep going");
  assert.equal(host.holds("TurnOffer"), false);

  await host.says({ type: "BoxSuspended", sessionId: session.sessionId, boxId: work.boxId, diskBytes: 4_294_967_296 });
  assert.deepEqual(dues(world, session.sessionId), []);
  const next = host.takeOffer();
  assert.equal(next.sessionId, session.sessionId);
  await host.claims(next);
  await host.finishes(next);
  assert.deepEqual(dues(world, session.sessionId), [
    { step: "Suspend", due_at: new Date(Date.now() + 600_000).toISOString() },
  ]);
});

const enrolOld = async (count: number): Promise<{ written: number; enrolled: number; again: number }> => {
  const world = await World.open();
  try {
    const long = Date.now() - 86_400_000;
    for (let index = 0; index < count; index += 1) {
      world
        .tenantSql()
        .exec(
          "INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at) VALUES (?, 'principal', 'host', ?, 'persona', 'https://github.com/acme/app', 'ClaudeCode', '2.0.0', 'opus', 'Stopped', 0, 'https://api.scenario.test', ?, ?)",
          `old-${String(index).padStart(3, "0")}`,
          `box-${index}`,
          long,
          long + index,
        );
    }
    await world.restartTenant();
    const enrolled = (): number =>
      world.tenantSql().exec("SELECT session_id FROM session_lifecycle_dues WHERE step = 'Archive'").toArray().length;
    const before = world.tenantRowsWritten();
    assert.equal(await world.alarmStep(), true);
    const written = world.tenantRowsWritten() - before;
    const first = enrolled();
    assert.deepEqual(notices(world, "old-000"), [
      { step: "Archive", dueAt: new Date(Date.now() + 300_000).toISOString() },
    ]);
    await world.alarmStep();
    assert.equal(notices(world, "old-000").length, 1);
    return { written, enrolled: first, again: enrolled() };
  } finally {
    await world.close();
  }
};

test("sessions that sat still before the lifecycle all join it in one alarm firing, at a fixed number of rows each, and only once", async () => {
  const one = await enrolOld(1);
  const two = await enrolOld(2);
  const many = await enrolOld(250);
  assert.deepEqual([one.enrolled, two.enrolled, many.enrolled, many.again], [1, 2, 250, 250]);
  const perSession = two.written - one.written;
  assert.ok(perSession > 0);
  assert.equal(many.written, one.written + 249 * perSession);
});

test("a Stopped session keeps its targeted trigger when its last subscription ends and through a timed archive, and a person's archive retires it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const crew = await startBox(world, host, personaId, "build the change", "Auto");
  await host.finishes(crew.offer);
  const subscription = await world.subscribe(crew.session, {
    prompt: "own subscription",
    goal: "the change is built",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify(statusTrigger("wake-crew", personaId, crew.session.sessionId)),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const { triggerId } = TriggerSchema.parse(await created.json());
  const triggerStatus = async (): Promise<number> =>
    (await world.fetch(world.owner, "GET", `/v1/triggers/${triggerId}`)).status;

  await host.dropsIdleBox(crew.offer);
  assert.equal((await world.session(crew.session.sessionId)).state, "Stopped");
  const completed = await world.fetch(world.owner, "POST", `/v1/subscriptions/${subscription.subscriptionId}/complete`);
  assert.equal(completed.status, 200, await completed.clone().text());
  assert.equal(await triggerStatus(), 200);

  await world.passes(300_000);
  await world.alarmStep();
  assert.equal((await world.session(crew.session.sessionId)).state, "Archived");
  assert.equal(await triggerStatus(), 200);

  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${crew.session.sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.equal(await triggerStatus(), 404);
});
