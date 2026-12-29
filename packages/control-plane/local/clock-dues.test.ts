import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { DAY, MINUTE, openCrew, PERSON } from "./foreman-crew.ts";
import { harness, type Told } from "./hosted-tenant.ts";

const NIGHTLY = { kind: "Cron", expression: "0 3 * * *", timeZone: "UTC" };

after(() => harness.close());

const openClocked = async (t: TestContext, tenantId: string) => {
  const crew = await openCrew(t, tenantId);
  const { tenant, call, channel, foreman } = crew;
  const told = async () => new Map((await tenant().takeTold()).map((each) => [each.name, each]));
  return {
    ...crew,
    told,
    passHeard: async (ms: number, sessionIds: string[] = []): Promise<void> => {
      await tenant().pass(ms);
      await channel().beat({ sessionIds: [foreman, ...sessionIds], turnIds: [] });
    },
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

test("a session stops when its time rings, once", async (t) => {
  const { tenant, told, ring, passHeard, startJob, complete, sessionOf, channel } = await openClocked(t, "steps");
  const job = await startJob({});
  await told();
  await complete(job);
  const step = (await told()).get(`session-step/${job.sessionId}`);
  assert.ok(step?.dueAt);

  await ring({ ...step, dueAt: new Date(await tenant().pass(0)).toISOString() });
  assert.equal((await sessionOf(job.sessionId)).state, "Idle");
  await passHeard(Date.parse(step.dueAt) - (await tenant().pass(0)), [job.sessionId]);
  await ring(step);
  assert.equal((await sessionOf(job.sessionId)).state, "Stopping");
  assert.equal((await channel().next("BoxSuspend")).sessionId, job.sessionId);
  await told();
  await ring(step);
  assert.deepEqual([...(await told()).keys()], []);
});

test("a clock that does not answer refuses the message of a host, and hears the time when the host sends it again", async (t) => {
  const { tenant, told, startJob, fail } = await openClocked(t, "refused");
  const job = await startJob({});
  await told();
  await tenant().failNext("Clock");
  await assert.rejects(fail(job));
  await fail(job);
  assert.ok((await told()).has(`session-step/${job.sessionId}`));
});

test("a trigger tells the clock each change of its times", async (t) => {
  const { tenant, call, told, schedule } = await openClocked(t, "triggers");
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
});

test("the clock hears the stored moment of a cron trigger, also when it has passed", async (t) => {
  const { tenant, passHeard, store, told, ring, schedule, sessionOf, foreman, turnsOf } = await openClocked(
    t,
    "passed",
  );
  const minutely = await schedule("minutely", { ...NIGHTLY, expression: "* * * * *" }, foreman);
  const { dueAt } = (await told()).get(`trigger/${minutely}`) ?? {};
  assert.ok(dueAt);
  await tenant().pass(3 * MINUTE);
  await assert.rejects(tenant().reset("passed"));
  await sessionOf(foreman);
  const passed = (await told()).get(`trigger/${minutely}`);
  assert.equal(passed?.dueAt, dueAt);
  await passHeard(0);
  await ring(passed);
  await ring(passed);
  assert.equal(await turnsOf(foreman), 2);
  const [due] = await store("SELECT due_at AS dueAt FROM wake_schedules");
  assert.ok((due as { dueAt: string }).dueAt > dueAt);
});

test("a cron trigger starts a session when its moment rings, and stays armed", async (t) => {
  const { passHeard, store, told, ring, schedule, claimOffer } = await openClocked(t, "minutely");
  const minutely = await schedule("minutely", { ...NIGHTLY, expression: "* * * * *" });
  const armed = (await told()).get(`trigger/${minutely}`);
  assert.ok(armed?.dueAt);
  await passHeard(MINUTE);
  await ring(armed);
  assert.equal((await claimOffer()).prompt, "look");
  const [due] = await store("SELECT due_at AS dueAt FROM trigger_schedule_dues");
  assert.ok((due as { dueAt: string }).dueAt > armed.dueAt);
});

test("a subscription ends when its time rings, also when its session has not started", async (t) => {
  const { tenant, store, told, ring, start, foreman, subscriptionId, plan } = await openClocked(t, "expiry");
  const { sessionId } = await start({}, await tenant().pass(0));
  const queued = await plan(sessionId);
  const ends = await told();
  await tenant().pass(DAY);
  for (const id of [subscriptionId, queued]) await ring(ends.get(`subscription/${id}`));
  for (const [table, id] of [
    ["subscription_records", foreman],
    ["queued_start_subscriptions", sessionId],
  ])
    assert.deepEqual(await store(`SELECT state FROM ${table} WHERE session_id = '${id}'`), [{ state: "Ended" }]);
});

test("a change is answered while the clock is down, and the next report of a host tells the clock", async (t) => {
  const { tenant, call, told, schedule, passHeard, foreman } = await openClocked(t, "person");
  const at = new Date((await tenant().pass(0)) + MINUTE).toISOString();
  const paused = await schedule("paused", { kind: "At", at }, foreman);
  await told();
  await tenant().failNext("Clock", Number.POSITIVE_INFINITY);
  const made = await schedule("made", { kind: "At", at }, foreman);
  await call("pauseTrigger", { triggerId: paused, now: await tenant().pass(0) });
  assert.equal((await told()).size, 0);

  await tenant().failNext("Clock", 0);
  await passHeard(0);
  assert.deepEqual(
    await told(),
    new Map<string, Told>([
      [`trigger/${made}`, { name: `trigger/${made}`, dueAt: at, work: { type: "TriggerDue", triggerId: made } }],
      [`trigger/${paused}`, { name: `trigger/${paused}` }],
    ]),
  );
});

test("a trigger that finds its host offline goes with a later try, and only the last try refuses it", async (t) => {
  const crew = await openClocked(t, "offline");
  const { tenant, told, ring, reconnect, wakeAt, claimOffer, complete, turnsOf, eventsOf, foreman } = crew;
  const wakes = [];
  for (const name of ["later", "never"]) {
    const triggerId = await wakeAt(foreman, name);
    wakes.push((await told()).get(`trigger/${triggerId}`));
  }
  const [later, never] = wakes;
  await tenant().pass(MINUTE);
  await assert.rejects(ring(later));
  assert.equal(await turnsOf(foreman), 1);
  await reconnect([foreman]);
  await ring(later);
  const woken = await claimOffer();
  assert.match(woken.prompt, /look again/);
  await complete(woken);
  await tenant().pass(MINUTE);
  await ring(never, true);
  assert.equal((await eventsOf(foreman)).filter((event) => event === "TriggerStartRefused").length, 1);
});

test("a person's turn that waited for its plan and finds its host silent goes with a later try", async (t) => {
  const { tenant, passHeard, told, ring, startJob, fail, claimOffer, turnsOf, channel } = await openClocked(
    t,
    "resent",
  );
  const job = await startJob({});
  await fail(job, new Date((await tenant().pass(0)) + MINUTE).toISOString());
  const resend = (await told()).get(`resend/${job.sessionId}`);
  await passHeard(2 * MINUTE, [job.sessionId]);
  channel().line.answers = false;
  await assert.rejects(ring(resend));
  channel().line.answers = true;
  await ring(resend);
  await ring(resend);
  assert.equal((await claimOffer()).prompt, job.prompt);
  assert.equal(await turnsOf(job.sessionId), 2);
});

test("a snapshot that has to go later waits on the deletion queue", async (t) => {
  const { tenant, store, sessionOf, foreman } = await openClocked(t, "deletions");
  const retryAt = (await tenant().pass(0)) + MINUTE;
  await store(`INSERT INTO snapshot_deletions (storage_key, attempts, retry_at) VALUES ('gone', 0, ${retryAt})`);
  await sessionOf(foreman);
  const [delay = 0, ...others] = await tenant().takeDeletionDelays();
  assert.ok(delay > 50 && delay <= 60, `the deletion waits ${delay} seconds`);
  assert.deepEqual(others, []);
});
