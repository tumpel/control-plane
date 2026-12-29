import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import type { DueWork } from "../src/work.ts";
import { DAY, MINUTE, openCrew, PERSON } from "./foreman-crew.ts";
import { type Address, harness, openTenant, planFor, supervisorApi, turnRequests } from "./hosted-tenant.ts";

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
    ring: async (work: DueWork | undefined, lastTry = false): Promise<void> => {
      assert.ok(work);
      await tenant().due(work, lastTry);
    },
    schedule: async (name: string, when: object): Promise<string> => {
      const source = { kind: "Schedule", when, repository: "https://github.com/a/b" };
      const { created } = (await call("createTrigger", {
        trigger: { name, source, personaId: "persona", prompt: "look" },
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
  assert.ok(step?.at);
  assert.equal(await tenant().alarmAt(), null);

  await ring(step.work);
  assert.equal((await sessionOf(job.sessionId)).state, "Idle");
  await tenant().pass(Date.parse(step.at) - (await tenant().pass(0)));
  await ring(step.work);
  assert.equal((await sessionOf(job.sessionId)).state, "Stopping");
  assert.equal((await channel().next("BoxSuspend")).sessionId, job.sessionId);
  await told();
  await ring(step.work);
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

  const { work } = (await wakeAt(foreman, "once").then(told)).values().next().value ?? {};
  await reconnect([foreman], {});
  const before = await turnsOf(foreman);
  await tenant().pass(MINUTE);
  await ring(work);
  assert.equal(await turnsOf(foreman), before);
  await tenant().ring();
  assert.equal(await turnsOf(foreman), before + 1);
});

test("a cron moment that passes before the clock hears of it goes on the queue at once", async (t) => {
  const { tenant, call, told, foreman, sessionOf } = await openClocked(t, "passed");
  const now = await tenant().pass(0);
  const source = { kind: "Schedule", when: { ...NIGHTLY, expression: "* * * * *" } };
  const trigger = { name: "minutely", source, personaId: "persona", sessionId: foreman, prompt: "look" };
  await tenant().takeQueued();
  const { created } = (await call("createTrigger", {
    trigger,
    principalId: "principal",
    caller: PERSON,
    now: now - 2 * MINUTE,
  })) as { created: { trigger: { triggerId: string } } };
  const { triggerId } = created.trigger;
  assert.ok((await told()).has(`trigger/${triggerId}`));
  assert.deepEqual(
    (await tenant().takeQueued()).map(({ work }) => work),
    [{ type: "TriggerDue", triggerId }],
  );
  await sessionOf(foreman);
  assert.deepEqual(await tenant().takeQueued(), []);
});

test("the end of one subscription leaves another that is over too to its own ring", async (t) => {
  const { tenant, store, told, ring, foreman, subscriptionId, plan } = await openClocked(t, "expiry");
  const other = await plan(foreman);
  const { work } = (await told()).get(`subscription/${subscriptionId}`) ?? {};
  await tenant().pass(DAY);
  await ring(work);
  assert.deepEqual(await store("SELECT subscription_id AS id FROM subscription_records WHERE state != 'Ended'"), [
    { id: other },
  ]);
});

test("a person's change fails while the clock is down, a read does not, and the next call tells the time", async (t) => {
  const { tenant, store, told, schedule, sessionOf, foreman } = await openClocked(t, "person");
  await told();
  await tenant().failNext("Clock", 2);
  await assert.rejects(schedule("nightly", NIGHTLY));
  await sessionOf(foreman);
  assert.equal((await told()).size, 0);
  await sessionOf(foreman);
  const [{ id } = assert.fail("the trigger is not stored")] = (await store(
    "SELECT trigger_id AS id FROM triggers WHERE name = 'nightly'",
  )) as { id: string }[];
  assert.ok((await told()).has(`trigger/${id}`));
});

test("a turn over its write limit asks the clock for its session's wake, and is woken once", async (t) => {
  const { tenant, told, ring, startJob, complete, claimOffer, turnsOf, line } = await openClocked(t, "limit");
  const { sessionId, turnId } = await startJob({});
  await told();
  const write = await turnRequests("limit", sessionId, await tenant().pass(0), turnId);
  const statuses: number[] = [];
  while (!statuses.includes(429))
    statuses.push(
      ...(await Promise.all(
        Array.from({ length: 50 }, () =>
          write(`/v1/crews/${sessionId}`, { method: "DELETE" }).then(({ status }) => status),
        ),
      )),
    );
  const { work, at } = (await told()).get(`limit-wake/${sessionId}`) ?? {};
  assert.ok(at);
  await complete({ sessionId, turnId, prompt: "" });
  await tenant().pass(Date.parse(at) - (await tenant().pass(0)));
  line.answers = false;
  await assert.rejects(ring(work));
  line.answers = true;
  await ring(work);
  await ring(work);
  assert.match((await claimOffer()).prompt, /hard limit for writes/);
  assert.equal(await turnsOf(sessionId), 2);
});

test("a trigger that finds its host silent goes with a later try, and only the last try refuses it", async (t) => {
  const { tenant, told, ring, wakeAt, claimOffer, turnsOf, eventsOf, line, foreman } = await openClocked(t, "silent");
  await told();
  const wakes = [];
  for (const name of ["later", "never"]) {
    const triggerId = await wakeAt(foreman, name);
    wakes.push((await told()).get(`trigger/${triggerId}`)?.work);
  }
  const [later, never] = wakes;
  await tenant().pass(MINUTE);
  line.answers = false;
  await assert.rejects(ring(later));
  assert.equal(await turnsOf(foreman), 1);
  line.answers = true;
  await ring(later);
  assert.match((await claimOffer()).prompt, /look again/);
  line.answers = false;
  await ring(never, true);
  assert.equal((await eventsOf(foreman)).filter((event) => event === "TriggerStartRefused").length, 1);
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

test("with a host on each address a restart hands over what waits on the new one, and the alarm leaves it alone", async (t) => {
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
  const told = await tenant().takeTold();
  const names = ["session-step/new", `subscription/${subscription.subscriptionId}`];
  assert.deepEqual(told.map(({ name }) => name).toSorted(), names);
  const [due] = await store("SELECT details ->> '$.due.dueAt' AS at FROM session_records WHERE session_id = 'old'");
  assert.equal(await tenant().alarmAt(), (due as { at: number }).at);

  await tenant().pass(6 * MINUTE);
  await tenant().ring();
  assert.deepEqual(await states(), [idle[0], { id: "old", state: "Stopping" }]);
  const step = told.find(({ name }) => name === "session-step/new")?.work;
  assert.ok(step);
  await tenant().due(step, false);
  assert.deepEqual(await states(), [
    { id: "new", state: "Stopping" },
    { id: "old", state: "Stopping" },
  ]);
});
