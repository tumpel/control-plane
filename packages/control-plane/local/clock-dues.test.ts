import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import type { DueWork } from "../src/work.ts";
import { DAY, MINUTE, openCrew, PERSON } from "./foreman-crew.ts";
import { type Address, env, harness, supervisorApi } from "./hosted-tenant.ts";

const MOVED: Address = { origin: supervisorApi };
const DEPLOY_DRAIN_KEY = "deploy-drain.json";
const NIGHTLY = { kind: "Cron", expression: "0 3 * * *", timeZone: "UTC" };

after(() => harness.close());

const deploying = async (during: () => Promise<void>): Promise<void> => {
  await env.RELEASES.put(DEPLOY_DRAIN_KEY, new Uint8Array());
  await during();
  await env.RELEASES.delete(DEPLOY_DRAIN_KEY);
};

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

test("a trigger tells the clock each change of its times, and a ring wakes its session once", async (t) => {
  const { tenant, call, told, ring, schedule, wakeAt, turnsOf, foreman } = await openClocked(t, "triggers");
  await told();
  const nightly = await schedule("nightly", NIGHTLY);
  assert.equal((await told()).get(`trigger/${nightly}`)?.cron, NIGHTLY.expression);
  const now = await tenant().pass(0);
  for (const [operation, input, cron] of [
    ["pauseTrigger", { triggerId: nightly, now }, undefined],
    ["resumeTrigger", { triggerId: nightly, now }, NIGHTLY.expression],
    ["deleteTrigger", { triggerId: nightly, now }, undefined],
  ] as const) {
    await call(operation, input);
    const change = (await told()).get(`trigger/${nightly}`);
    assert.ok(change, operation);
    assert.equal(change.cron, cron, operation);
  }

  const once = await wakeAt(foreman, "once");
  const { work, at } = (await told()).get(`trigger/${once}`) ?? {};
  assert.ok(at);
  assert.equal(await tenant().alarmAt(), null);
  const before = await turnsOf(foreman);
  await tenant().pass(MINUTE);
  await ring(work);
  await ring(work);
  assert.equal(await turnsOf(foreman), before + 1);
});

test("a subscription ends when its time rings, and one that ended earlier is taken off the clock", async (t) => {
  const { tenant, call, told, ring, foreman, subscriptionId, plan, eventsOf } = await openClocked(t, "expiry");
  const { work } = (await told()).get(`subscription/${subscriptionId}`) ?? {};
  await tenant().pass(DAY);
  await ring(work);
  await ring(work);
  const ended = async () => (await eventsOf(foreman)).filter((event) => event === "SubscriptionEnded").length;
  assert.equal(await ended(), 1);

  const early = await plan(foreman);
  await told();
  await call("completeSubscription", { subscriptionId: early, now: await tenant().pass(0) });
  const change = (await told()).get(`subscription/${early}`);
  assert.ok(change);
  assert.equal(change.work, undefined);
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

test("a person's call is answered while the clock is down, and the next call tells it the time", async (t) => {
  const { tenant, told, schedule, sessionOf, foreman } = await openClocked(t, "person");
  await told();
  await tenant().failNext("Clock");
  const nightly = await schedule("nightly", NIGHTLY);
  assert.equal((await told()).size, 0);
  await sessionOf(foreman);
  assert.ok((await told()).has(`trigger/${nightly}`));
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

test("a host is emptied when its last moment rings", async (t) => {
  const { tenant, call, store, told, ring, startJob } = await openClocked(t, "drain");
  const { turnId } = await startJob({});
  const now = await tenant().pass(0);
  await told();
  const revoked = { hostId: "drain", hostName: "drain", drainUntil: now + MINUTE, alreadyRevoked: false, now };
  await call("revokeHost", revoked);
  const { work, at } = (await told()).get("host-drain/drain") ?? {};
  assert.equal(at, new Date(now + MINUTE).toISOString());
  await tenant().pass(MINUTE);
  await ring(work);
  assert.deepEqual(await store("SELECT host_id FROM host_drains"), []);
  assert.deepEqual(await store(`SELECT is_open FROM turn_records WHERE turn_id = '${turnId}'`), [{ is_open: 0 }]);
});

test("a turn that waits for its plan is sent once when its time rings, also when a deploy held it up", async (t) => {
  const { tenant, told, ring, startJob, fail, claimOffer, turnsOf } = await openClocked(t, "resend");
  const job = await startJob({});
  await told();
  await fail(job, new Date((await tenant().pass(0)) + MINUTE).toISOString());
  const { work, at } = (await told()).get(`resend/${job.sessionId}`) ?? {};
  assert.ok(at);
  await tenant().pass(Date.parse(at) - (await tenant().pass(0)));
  await deploying(async () => assert.rejects(ring(work)));
  assert.equal(await turnsOf(job.sessionId), 1);
  await ring(work);
  assert.equal((await claimOffer()).prompt, job.prompt);
  await ring(work);
  assert.equal(await turnsOf(job.sessionId), 2);
});

test("a turn that a deploy still holds at the last try is given up, and its session comes to rest", async (t) => {
  const { tenant, told, ring, startJob, fail, turnsOf, eventsOf } = await openClocked(t, "held");
  const job = await startJob({});
  await told();
  await fail(job, new Date((await tenant().pass(0)) + MINUTE).toISOString());
  const { work } = (await told()).get(`resend/${job.sessionId}`) ?? {};
  await tenant().pass(2 * MINUTE);
  await deploying(() => ring(work, true));
  await ring(work);
  assert.equal(await turnsOf(job.sessionId), 1);
  assert.equal((await eventsOf(job.sessionId)).at(-1), "SessionAtRest");
});

test("a session that waits until its write limit resets is woken once when that time rings", async (t) => {
  const { tenant, store, told, ring, foreman, reconnect, claimOffer, turnsOf } = await openClocked(t, "limit", {});
  const now = await tenant().pass(0);
  const wakeAt = new Date(now + MINUTE).toISOString();
  const wakes = [{ wakeAt, action: "write", refusedAt: new Date(now).toISOString(), attempts: 0 }];
  await store(
    `UPDATE session_records SET details = json_set(details, '$.rateLimitWakes', json('${JSON.stringify(wakes)}'))`,
  );
  await reconnect([foreman], MOVED);
  const { work, at } = (await told()).get(`limit-wake/${foreman}`) ?? {};
  assert.equal(at, wakeAt);
  await tenant().pass(MINUTE);
  await ring(work);
  await ring(work);
  assert.match((await claimOffer()).prompt, /hard limit for writes/);
  assert.equal(await turnsOf(foreman), 2);
});

test("a prebuild key is read when its time rings, and one that waits for a build rings again when that build stops", async (t) => {
  const { tenant, call, store, told, ring, startJob, complete, channel } = await openClocked(t, "keys");
  const job = await startJob({});
  await complete(job);
  const inactive = "'https://github.com/a/b', 'main', 0, 0, 'Inactive', 0, 'principal', '', 1, 1";
  for (const statement of [
    `INSERT INTO prebuild_configurations (prebuild_configuration_id, repository, branch, automatic_builds,
       rebuild_on_base_image_change, state, failed_builds, principal_id, onboarded_at, created_at, updated_at)
     VALUES ('configuration', ${inactive})`,
    `INSERT INTO prebuild_records (prebuild_id, prebuild_configuration_id, session_id, branch, head_sha, input_digest,
       guest_image_digest, state, started_by, started_at, created_at, updated_at, details)
     VALUES ('build', 'configuration', '${job.sessionId}', 'main', '', '', '', 'Building', '{}', '', 1, 1, '{}')`,
    `INSERT INTO prebuild_key_reads (prebuild_configuration_id, started_by, due_at)
     VALUES ('configuration', '{"kind":"Person","principalId":"principal"}', 1)`,
  ])
    await store(statement);
  const waiting = async () => (await store("SELECT due_at FROM prebuild_key_reads")).length;
  await ring({ type: "KeyReadDue", prebuildConfigurationId: "configuration" });
  assert.equal(await waiting(), 1);
  await told();

  await call("stopSession", { sessionId: job.sessionId, cancelledBy: "a person", now: await tenant().pass(0) });
  const { sessionId, boxId } = await channel().next("BoxTeardown");
  await channel().send({ type: "BoxGone", sessionId, boxId });
  const { work } = (await told()).get("key-read/configuration") ?? {};
  await ring(work);
  assert.equal(await waiting(), 0);
});

test("a snapshot that has to go later is put on the deletion queue at once, and no alarm is set for it", async (t) => {
  const { tenant, store, sessionOf, foreman } = await openClocked(t, "deletions");
  const retryAt = (await tenant().pass(0)) + MINUTE;
  await store(`INSERT INTO snapshot_deletions (storage_key, attempts, retry_at) VALUES ('gone', 0, ${retryAt})`);
  await sessionOf(foreman);
  assert.deepEqual(await store("SELECT storage_key FROM snapshot_deletions"), []);
  assert.equal(await tenant().alarmAt(), null);
});
