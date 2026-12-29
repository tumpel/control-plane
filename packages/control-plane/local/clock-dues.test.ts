import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import { DAY, MINUTE, openCrew, PERSON } from "./foreman-crew.ts";
import { type Address, env, harness, openTenant, planFor, supervisorApi, type Told } from "./hosted-tenant.ts";

const LAST_ALARM_RETRY = 6;
const MOVED: Address = { origin: supervisorApi };
const NIGHTLY = { kind: "Cron", expression: "0 3 * * *", timeZone: "UTC" };

after(() => harness.close());

const openClocked = async (t: TestContext, tenantId: string, address = MOVED) => {
  const crew = await openCrew(t, tenantId, address);
  const { tenant, call } = crew;
  const told = async () => new Map((await tenant().takeTold()).map((each) => [each.name, each]));
  return {
    ...crew,
    told,
    ring: async (rung: Told | undefined, lastTry = false): Promise<void> => {
      assert.ok(rung?.work && rung.dueAt);
      await tenant().due(rung.work, rung.dueAt, lastTry);
    },
    schedule: async (name: string, when: object, sessionId?: string): Promise<string> => {
      const source = { kind: "Schedule", when, ...(sessionId ? {} : { repository: "https://github.com/a/b" }) };
      const { created } = (await call("createTrigger", {
        trigger: { name, source, personaId: "persona", sessionId, prompt: "look" },
        principalId: "principal",
        caller: PERSON,
        now: await tenant().pass(0),
      })) as { created: { trigger: { triggerId: string } } };
      return created.trigger.triggerId;
    },
  };
};

test("a session behind the supervisor API stops when its time rings, once, and no alarm is set for it", async (t) => {
  const { tenant, told, ring, startJob, complete, sessionOf, channel } = await openClocked(t, "steps");
  const job = await startJob({});
  await told();
  await complete(job);
  const step = (await told()).get(`session-step/${job.sessionId}`);
  assert.ok(step?.dueAt);
  assert.equal(await tenant().alarmAt(), null);

  await ring({ ...step, dueAt: new Date(await tenant().pass(0)).toISOString() });
  assert.equal((await sessionOf(job.sessionId)).state, "Idle");
  await tenant().pass(Date.parse(step.dueAt) - (await tenant().pass(0)));
  await ring(step);
  assert.equal((await sessionOf(job.sessionId)).state, "Stopping");
  assert.equal((await channel().next("BoxSuspend")).sessionId, job.sessionId);
  await told();
  await ring(step);
  assert.deepEqual([...(await told()).keys()], []);
});

test("at the old address the alarm does everything that waits and the clock hears nothing", async (t) => {
  const { tenant, told, startJob, complete, sessionOf, wakeAt, turnsOf, foreman } = await openClocked(t, "alarmed", {});
  const job = await startJob({});
  await complete(job);
  await wakeAt(foreman, "later");
  const before = await turnsOf(foreman);
  assert.notEqual(await tenant().alarmAt(), null);
  await tenant().pass(MINUTE);
  await tenant().ring();
  assert.equal(await turnsOf(foreman), before + 1);
  await tenant().pass(5 * MINUTE);
  await tenant().ring();
  assert.equal((await sessionOf(job.sessionId)).state, "Stopping");
  assert.deepEqual([...(await told()).keys()], []);
});

test("a clock that does not answer refuses the message of a host, and hears the time when the host sends it again", async (t) => {
  const { tenant, told, startJob, complete, channel, reconnect, foreman } = await openClocked(t, "refused");
  const job = await startJob({});
  await told();
  const refused = channel();
  await tenant().failNext("Clock");
  void complete(job);
  assert.equal((await refused.closed).code, CloseCode.StoreFailed);
  await reconnect([foreman, job.sessionId], MOVED);
  await Promise.all(refused.unacked().map(channel().send));
  assert.ok((await told()).has(`session-step/${job.sessionId}`));
});

test("a host that moves hands its times to the clock, and one that moves back sets the alarm again", async (t) => {
  const crew = await openClocked(t, "moved", {});
  const { tenant, told, reconnect, foreman, subscriptionId, schedule } = crew;
  const nightly = await schedule("nightly", NIGHTLY);
  await reconnect([foreman], MOVED);
  const names = [`session-step/${foreman}`, `subscription/${subscriptionId}`, `trigger/${nightly}`];
  const handed = await told();
  for (const name of names) assert.ok(handed.get(name)?.work, name);

  await reconnect([foreman], {});
  assert.notEqual(await tenant().alarmAt(), null);
  await told();
  await schedule("second", NIGHTLY);
  assert.equal((await told()).size, 0);
});

test("a host that starts to sign its requests hands its times to the clock", async (t) => {
  const { told, reconnect, foreman, subscriptionId } = await openClocked(t, "signs", {});
  await reconnect([foreman], { ...MOVED, signed: true });
  const handed = await told();
  for (const name of [`session-step/${foreman}`, `subscription/${subscriptionId}`]) assert.ok(handed.get(name)?.work);
});

test("a trigger tells the clock each change of its times, and at the old address its ring does nothing", async (t) => {
  const { tenant, call, told, ring, reconnect, schedule, wakeAt, turnsOf, foreman } = await openClocked(t, "triggers");
  await told();
  const nightly = await schedule("nightly", NIGHTLY);
  assert.equal((await told()).get(`trigger/${nightly}`)?.cron, NIGHTLY.expression);
  const now = await tenant().pass(0);
  for (const [operation, cron] of [
    ["pauseTrigger", undefined],
    ["resumeTrigger", NIGHTLY.expression],
    ["deleteTrigger", undefined],
  ] as const) {
    await call(operation, { triggerId: nightly, now });
    const change = (await told()).get(`trigger/${nightly}`);
    assert.ok(change, operation);
    assert.equal(change.cron, cron, operation);
  }

  const [once] = (await wakeAt(foreman, "once").then(told)).values();
  await reconnect([foreman], {});
  const before = await turnsOf(foreman);
  await tenant().pass(MINUTE);
  await ring(once);
  assert.equal(await turnsOf(foreman), before);
  await tenant().ring();
  assert.equal(await turnsOf(foreman), before + 1);
});

test("the clock hears the stored moment of a cron trigger, also when it has passed", async (t) => {
  const { tenant, store, told, ring, schedule, sessionOf, foreman, turnsOf } = await openClocked(t, "passed");
  const minutely = await schedule("minutely", { ...NIGHTLY, expression: "* * * * *" }, foreman);
  const { dueAt } = (await told()).get(`trigger/${minutely}`) ?? {};
  assert.ok(dueAt);
  await tenant().pass(3 * MINUTE);
  await assert.rejects(tenant().reset("passed"));
  await sessionOf(foreman);
  const passed = (await told()).get(`trigger/${minutely}`);
  assert.equal(passed?.dueAt, dueAt);
  await ring(passed);
  await ring(passed);
  assert.equal(await turnsOf(foreman), 2);
  const [due] = await store("SELECT due_at AS dueAt FROM wake_schedules");
  assert.ok((due as { dueAt: string }).dueAt > dueAt);
});

test("a cron trigger starts a session when its moment rings, and stays armed", async (t) => {
  const { tenant, store, told, ring, schedule, claimOffer } = await openClocked(t, "minutely");
  const minutely = await schedule("minutely", { ...NIGHTLY, expression: "* * * * *" });
  const armed = (await told()).get(`trigger/${minutely}`);
  assert.ok(armed?.dueAt);
  await tenant().pass(MINUTE);
  await ring(armed);
  assert.equal((await claimOffer()).prompt, "look");
  const [due] = await store("SELECT due_at AS dueAt FROM trigger_schedule_dues");
  assert.ok((due as { dueAt: string }).dueAt > armed.dueAt);
});

test("the end of one subscription leaves another that is over too to its own ring", async (t) => {
  const { tenant, store, told, ring, foreman, subscriptionId, plan } = await openClocked(t, "expiry");
  const other = await plan(foreman);
  const end = (await told()).get(`subscription/${subscriptionId}`);
  await tenant().pass(DAY);
  await ring(end);
  assert.deepEqual(await store("SELECT subscription_id AS id FROM subscription_records WHERE state != 'Ended'"), [
    { id: other },
  ]);
});

test("a person's change is answered while the clock is down, and the alarm only tells the clock again", async (t) => {
  const { tenant, told, wakeAt, foreman, turnsOf } = await openClocked(t, "person");
  await told();
  assert.equal(await tenant().alarmAt(), null);
  await tenant().failNext("Clock", 2);
  const first = await wakeAt(foreman, "first");
  assert.notEqual(await tenant().alarmAt(), null);
  await tenant().pass(MINUTE);
  await assert.rejects(tenant().ring());
  assert.equal(await tenant().alarmAt(), null);

  await tenant().failNext("Clock", 2);
  const second = await wakeAt(foreman, "second");
  await tenant().pass(MINUTE);
  await tenant().ring();
  const names = [...(await told()).keys()];
  for (const triggerId of [first, second]) assert.ok(names.includes(`trigger/${triggerId}`));
  assert.equal(await turnsOf(foreman), 1);
});

test("the alarm's last try leaves an alarm for a time that comes later and that the clock did not take", async (t) => {
  const { tenant, store, told, wakeAt, foreman } = await openClocked(t, "last-try");
  await told();
  await tenant().failNext("Clock", 2);
  await wakeAt(foreman, "later");
  await tenant().pass(MINUTE / 2);
  await assert.rejects(tenant().ring(LAST_ALARM_RETRY));
  const [wake] = await store("SELECT due_at AS dueAt FROM wake_schedules");
  assert.equal(await tenant().alarmAt(), Date.parse((wake as { dueAt: string }).dueAt));
});

test("a ring for a trigger that was paused at the old address cancels its schedule", async (t) => {
  const { tenant, call, told, ring, reconnect, schedule, foreman } = await openClocked(t, "paused");
  const name = `trigger/${await schedule("nightly", NIGHTLY)}`;
  const nightly = (await told()).get(name);
  await reconnect([foreman], {});
  await call("pauseTrigger", { triggerId: name.replace("trigger/", ""), now: await tenant().pass(0) });
  await reconnect([foreman], MOVED);
  assert.ok(!(await told()).has(name));
  await ring(nightly);
  assert.deepEqual((await told()).get(name), { name });
});

test("a trigger that finds its host offline goes with a later try, and only the last try refuses it", async (t) => {
  const crew = await openClocked(t, "offline");
  const { tenant, call, told, ring, reconnect, wakeAt, claimOffer, turnsOf, eventsOf, foreman, channel } = crew;
  const goOffline = async (): Promise<void> => {
    channel().close();
    await env.HOST.getByName("offline").untilClosed();
    await call("hostGone", { hostId: "offline", heardAt: new Date(await tenant().pass(0)).toISOString() });
  };
  const wakes = [];
  for (const name of ["later", "never"]) {
    const triggerId = await wakeAt(foreman, name);
    wakes.push((await told()).get(`trigger/${triggerId}`));
  }
  const [later, never] = wakes;
  await tenant().pass(MINUTE);
  await goOffline();
  await assert.rejects(ring(later));
  assert.equal(await turnsOf(foreman), 1);
  await reconnect([foreman], MOVED);
  await ring(later);
  assert.match((await claimOffer()).prompt, /look again/);
  await goOffline();
  await ring(never, true);
  assert.equal((await eventsOf(foreman)).filter((event) => event === "TriggerStartRefused").length, 1);
});

test("a person's turn that waited for its plan and finds its host silent goes with a later try", async (t) => {
  const { tenant, told, ring, startJob, fail, claimOffer, turnsOf, line } = await openClocked(t, "resent");
  const job = await startJob({});
  await fail(job, new Date((await tenant().pass(0)) + MINUTE).toISOString());
  const resend = (await told()).get(`resend/${job.sessionId}`);
  await tenant().pass(2 * MINUTE);
  line.answers = false;
  await assert.rejects(ring(resend));
  line.answers = true;
  await ring(resend);
  await ring(resend);
  assert.equal((await claimOffer()).prompt, job.prompt);
  assert.equal(await turnsOf(job.sessionId), 2);
});

test("a snapshot that has to go later waits on the deletion queue, and no alarm is set for it", async (t) => {
  const { tenant, store, sessionOf, foreman } = await openClocked(t, "deletions");
  const retryAt = (await tenant().pass(0)) + MINUTE;
  await store(`INSERT INTO snapshot_deletions (storage_key, attempts, retry_at) VALUES ('gone', 0, ${retryAt})`);
  await sessionOf(foreman);
  const [delay = 0, ...others] = await tenant().takeDeletionDelays();
  assert.ok(delay > 50 && delay <= 60, `the deletion waits ${delay} seconds`);
  assert.deepEqual(others, []);
  assert.equal(await tenant().alarmAt(), null);
});

test("with a host on each address a restart tells the clock nothing, and a new release tells it everything", async (t) => {
  const { tenant, call, store, runTurn, connect } = await openTenant("mixed", ["new", "old"]);
  const channels = {
    new: await connect("new", [], 0, MOVED),
    old: await connect("old", []),
  };
  for (const [hostId, channel] of Object.entries(channels)) {
    t.after(() => channel.close());
    await runTurn(hostId, hostId, 64);
    const failedAt = new Date(await tenant().pass(0)).toISOString();
    await channel.send({ type: "TurnFailed", turnId: hostId, reason: "HarnessExited", detail: "ended", failedAt });
  }
  const states = () => store("SELECT session_id AS id, state FROM session_records ORDER BY session_id");
  const idle = [
    { id: "new", state: "Idle" },
    { id: "old", state: "Idle" },
  ];
  assert.deepEqual(await states(), idle);
  const { subscription } = await planFor(call, "new", { now: await tenant().pass(0) });
  assert.ok(subscription);
  await tenant().takeTold();

  await assert.rejects(tenant().reset());
  await call("listHostUsage", {});
  assert.deepEqual(await tenant().takeTold(), []);

  await assert.rejects(tenant().reset("mixed"));
  await call("listHostUsage", {});
  const told = await tenant().takeTold();
  const names = ["session-step/new", `subscription/${subscription.subscriptionId}`];
  assert.deepEqual(told.map(({ name }) => name).toSorted(), names);
  const [due] = await store("SELECT details ->> '$.due.dueAt' AS at FROM session_records WHERE session_id = 'old'");
  assert.equal(await tenant().alarmAt(), (due as { at: number }).at);

  await tenant().pass(6 * MINUTE);
  await tenant().ring();
  assert.deepEqual(await states(), [idle[0], { id: "old", state: "Stopping" }]);
  const step = told.find(({ name }) => name === "session-step/new");
  assert.ok(step?.work && step.dueAt);
  await tenant().due(step.work, step.dueAt, false);
  assert.deepEqual(await states(), [
    { id: "new", state: "Stopping" },
    { id: "old", state: "Stopping" },
  ]);
});
