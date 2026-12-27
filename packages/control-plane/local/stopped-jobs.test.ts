import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import type { TurnFailureReason } from "../src/turn-failures.ts";
import { env, harness, openTenant, planFor, RESULT } from "./hosted-tenant.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PERSON = { kind: "Person", principalId: "principal" };

type Turn = { sessionId: string; turnId: string; prompt: string };

after(() => harness.close());

const openCrew = async (t: TestContext, tenantId: string) => {
  const { tenant, call, store, start, connect } = await openTenant(tenantId, [tenantId]);
  await store("UPDATE personas SET tumpel_mcp = 1");
  const channel = await connect(tenantId, []);
  t.after(channel.close);
  const lines = new Map<string, number>();

  const claimOffer = async (): Promise<Turn> => {
    const { sessionId, turnId, boxId, prompt } = await channel.next("TurnOffer");
    await channel.send({ type: "TurnClaim", turnId, boxId });
    return { sessionId, turnId, prompt };
  };
  const complete = async ({ sessionId, turnId }: Turn): Promise<void> => {
    const lastLineSeq = (lines.get(sessionId) ?? 0) + 1;
    lines.set(sessionId, lastLineSeq);
    await channel.send({ type: "TurnLines", turnId, firstLineSeq: lastLineSeq, lines: [RESULT] });
    await channel.send({ type: "TurnComplete", turnId, lastLineSeq, completedAt: new Date().toISOString() });
    let asked = await channel.next("SnapshotRequest");
    while (asked.turnId !== turnId) asked = await channel.next("SnapshotRequest");
    const { snapshotId, storageKey } = asked;
    await env.STORE.put(storageKey, "snapshot");
    await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  };
  const fail = async (
    { turnId }: Turn,
    resetsAt?: string,
    reason: TurnFailureReason = resetsAt === undefined ? "HarnessExited" : "PlanLimitReached",
  ): Promise<void> =>
    channel.send({
      type: "TurnFailed",
      turnId,
      reason,
      detail: "ended",
      failedAt: new Date().toISOString(),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  const startJob = async (own: object = { tags: ["crew:x"] }): Promise<Turn> => {
    const { sessionId } = await start(own);
    const turn = await claimOffer();
    assert.equal(turn.sessionId, sessionId);
    return turn;
  };
  const plan = async (sessionId: string, crewTags = ["crew:x"]): Promise<string> => {
    const now = await tenant().pass(0);
    const created = await planFor(call, sessionId, { now, lifetimeMs: DAY, events: ["SubscriptionEnded"], crewTags });
    assert.ok(created.subscription, created.kind);
    return created.subscription.subscriptionId;
  };
  const eventsOf = async (sessionId: string): Promise<string[]> => {
    const filter = { events: [], sessionId, triggerId: null, afterEventId: 0 };
    const { listed } = (await call("listEvents", filter)) as { listed: { page: { events: { event: string }[] } } };
    return listed.page.events.map(({ event }) => event);
  };
  const turnsOf = async (sessionId: string): Promise<number> =>
    ((await call("listTurns", { sessionId, limit: 50 })) as { turns: unknown[] }).turns.length;
  const wakeAt = async (sessionId: string, name: string): Promise<string> => {
    const now = await tenant().pass(0);
    const source = { kind: "Schedule", when: { kind: "At", at: new Date(now + MINUTE).toISOString() } };
    const trigger = { name, source, personaId: "persona", sessionId, prompt: "look again" };
    const { created } = (await call("createTrigger", { trigger, principalId: "principal", caller: PERSON, now })) as {
      created: { trigger: { triggerId: string } };
    };
    return created.trigger.triggerId;
  };
  const passMinute = async (sessionIds: string[]): Promise<void> => {
    await tenant().pass(MINUTE);
    await channel.beat({ sessionIds, turnIds: [] });
    await tenant().ring();
  };

  const first = await startJob({});
  await complete(first);
  const foreman = first.sessionId;
  const subscriptionId = await plan(foreman);
  return {
    tenant,
    call,
    store,
    start,
    foreman,
    subscriptionId,
    claimOffer,
    complete,
    fail,
    startJob,
    plan,
    eventsOf,
    turnsOf,
    wakeAt,
    passMinute,
  };
};

const atRest = (events: string[]): number => events.filter((event) => event === "SessionAtRest").length;

test("a foreman hears nothing while a trigger wakes its job, and wakes once when the job ends its last turn", async (t) => {
  const { foreman, claimOffer, complete, startJob, eventsOf, turnsOf, wakeAt, passMinute } = await openCrew(t, "fires");
  const job = await startJob();
  await wakeAt(job.sessionId, "again");
  await complete(job);
  assert.equal(await turnsOf(foreman), 1);

  await passMinute([foreman, job.sessionId]);
  const again = await claimOffer();
  assert.equal(again.sessionId, job.sessionId);
  assert.equal(atRest(await eventsOf(job.sessionId)), 0);

  await complete(again);
  const wake = await claimOffer();
  assert.equal(wake.sessionId, foreman);
  assert.match(wake.prompt, /"event":"SessionAtRest"/);
  assert.doesNotMatch(wake.prompt, /TurnCompleted/);
  await complete(wake);
  assert.equal(await turnsOf(foreman), 2);
  assert.equal(atRest(await eventsOf(job.sessionId)), 1);
});

test("a foreman wakes when the last of the triggers that wake its job is removed", async (t) => {
  const { tenant, call, foreman, claimOffer, complete, startJob, turnsOf, wakeAt } = await openCrew(t, "removed");
  const job = await startJob();
  const first = await wakeAt(job.sessionId, "first");
  const last = await wakeAt(job.sessionId, "last");
  await complete(job);
  const now = await tenant().pass(0);
  await call("deleteTrigger", { triggerId: first, now });
  assert.equal(await turnsOf(foreman), 1);
  await call("deleteTrigger", { triggerId: last, now });
  const wake = await claimOffer();
  assert.equal(wake.sessionId, foreman);
  assert.match(wake.prompt, /"event":"SessionAtRest"/);
});

test("archiving a job that several triggers wake tells its foreman once that it stopped", async (t) => {
  const { tenant, call, claimOffer, complete, startJob, eventsOf, wakeAt } = await openCrew(t, "archived");
  const job = await startJob();
  await wakeAt(job.sessionId, "first");
  await wakeAt(job.sessionId, "last");
  await complete(job);
  await call("archiveSession", { sessionId: job.sessionId, now: await tenant().pass(0) });
  assert.match((await claimOffer()).prompt, /"event":"SessionAtRest"/);
  assert.equal(atRest(await eventsOf(job.sessionId)), 1);
});

test("a foreman wakes when its queued job is stopped", async (t) => {
  const { tenant, call, start, foreman, claimOffer, startJob } = await openCrew(t, "unstarted");
  await startJob({ boxMemoryMib: 9_000 });
  const queued = await start({ boxMemoryMib: 9_000, tags: ["crew:x"] });
  assert.equal(queued.state, "Queued");
  await call("stopSession", { sessionId: queued.sessionId, cancelledBy: "a person", now: await tenant().pass(0) });
  const wake = await claimOffer();
  assert.equal(wake.sessionId, foreman);
  assert.match(wake.prompt, new RegExp(`"event":"TurnFailed".*"sessionId":"${queued.sessionId}"`));
});

test("a job that is a foreman itself stops only after its own crew, and only the foreman that started it hears so", async (t) => {
  const { store, foreman, claimOffer, complete, startJob, plan, eventsOf, turnsOf } = await openCrew(t, "nested");
  const other = await startJob({});
  await complete(other);
  await plan(other.sessionId);
  const lead = await startJob();
  await store(
    `UPDATE session_records SET details = json_set(details, '$.origin', json('{"sessionId":"${foreman}","turnId":"turn"}')) WHERE session_id = '${lead.sessionId}'`,
  );
  await plan(lead.sessionId, ["crew:y"]);
  const worker = await startJob({ tags: ["crew:y"] });
  await complete(lead);
  assert.equal(atRest(await eventsOf(lead.sessionId)), 0);

  await complete(worker);
  const told = await claimOffer();
  assert.equal(told.sessionId, lead.sessionId);
  assert.equal(atRest(await eventsOf(lead.sessionId)), 0);
  await complete(told);
  const wake = await claimOffer();
  assert.equal(wake.sessionId, foreman);
  assert.match(wake.prompt, new RegExp(`"event":"SessionAtRest".*"sessionId":"${lead.sessionId}"`));
  assert.equal(await turnsOf(other.sessionId), 1);
});

for (const between of ["nothing", "a send"] as const) {
  test(`a wake that failed on a plan limit reaches the foreman once, also with ${between} before the reset`, async (t) => {
    const { tenant, call, foreman, subscriptionId, ...crew } = await openCrew(t, `spent-${between.length}`);
    const { claimOffer, complete, fail, startJob, turnsOf, passMinute } = crew;
    const job = await startJob();
    await fail(job);
    const wake = await claimOffer();
    const now = await tenant().pass(0);
    await fail(wake, new Date(now + MINUTE).toISOString());
    if (between === "nothing") await passMinute([foreman, job.sessionId]);
    else {
      await call("sendTurn", { sessionId: foreman, send: { prompt: "from a person" }, caller: PERSON, hosts: [], now });
      const sent = await claimOffer();
      assert.match(sent.prompt, /from a person/);
      await complete(sent);
    }
    const again = await claimOffer();
    assert.equal(again.prompt, wake.prompt);
    await complete(again);
    assert.equal(await turnsOf(foreman), between === "nothing" ? 3 : 4);
    const { subscription } = (await call("getSubscription", { subscriptionId })) as {
      subscription: { state: string; cursorEventId: number };
    };
    const delivered = JSON.parse(wake.prompt.split("\n").at(-1) ?? "") as { eventId: number };
    assert.deepEqual([subscription.state, subscription.cursorEventId], ["Active", delivered.eventId]);
  });
}

test("a wake that a person cancelled waits for the next event, also when that person sends a turn", async (t) => {
  const { tenant, call, foreman, claimOffer, complete, fail, startJob, turnsOf } = await openCrew(t, "cancelled");
  await complete(await startJob());
  const wake = await claimOffer();
  await fail(wake, undefined, "Cancelled");
  const now = await tenant().pass(0);
  await call("sendTurn", { sessionId: foreman, send: { prompt: "from a person" }, caller: PERSON, hosts: [], now });
  await complete(await claimOffer());
  assert.equal(await turnsOf(foreman), 3);

  await complete(await startJob());
  assert.equal((await claimOffer()).prompt, wake.prompt);
});

test("a foreman wakes when a trigger could not wake its job, and the events of the job show it", async (t) => {
  const { tenant, call, foreman, claimOffer, complete, startJob, eventsOf } = await openCrew(t, "refused");
  const job = await startJob();
  const now = await tenant().pass(0);
  const wake = { triggerId: "wake", source: { kind: "GitHub", event: "status", conditions: [] }, prompt: "look" };
  const by = { principalId: "principal", caller: PERSON, now };
  await call("setWakeTriggers", { sessionId: job.sessionId, wakeName: "pr-1", triggers: [wake], ...by });
  await complete(job);
  const fired = { kind: "Refused", refusal: { code: "InvalidRequest", detail: "no such field" } };
  await call("triggerFired", { triggerId: "wake", deliveryId: "delivery", fired, now });
  const told = await claimOffer();
  assert.equal(told.sessionId, foreman);
  assert.match(told.prompt, new RegExp(`"event":"TriggerStartRefused".*"sessionId":"${job.sessionId}"`));
  const events = await eventsOf(job.sessionId);
  assert.deepEqual([events.includes("TriggerStartRefused"), atRest(events)], [true, 0]);
});

test("only a pause by the session itself records a question", async (t) => {
  const { tenant, call, foreman, subscriptionId, eventsOf } = await openCrew(t, "asks");
  const pause = async (caller: object): Promise<void> => {
    const now = await tenant().pass(0);
    await call("pauseSubscription", { subscriptionId, message: "Which one?", now, caller });
    await call("resumeSubscription", { subscriptionId, now });
  };
  const questions = async () => (await eventsOf(foreman)).filter((event) => event === "QuestionAsked").length;
  await pause(PERSON);
  assert.equal(await questions(), 0);
  await pause({ kind: "Turn", principalId: "principal", sessionId: foreman, turnId: "turn" });
  assert.equal(await questions(), 1);
});

test("a subscription without a list keeps the default list of the moment it was created", async (t) => {
  const { tenant, call, foreman } = await openCrew(t, "defaults");
  const create = async (): Promise<string[]> => {
    const now = await tenant().pass(0);
    const expiresAt = new Date(now + DAY).toISOString();
    const subscription = { sessionId: foreman, prompt: "The plan", goal: "goal", crewTags: ["crew:x"], expiresAt };
    const { created } = (await call("createSubscription", { subscription, now })) as {
      created: { subscription: { subscriptionId: string } };
    };
    await call("setSubscriptionSettings", { settings: { events: ["TurnCompleted"] } });
    const { subscriptionId } = created.subscription;
    const read = (await call("getSubscription", { subscriptionId })) as { subscription: { events: string[] } };
    return read.subscription.events;
  };
  const builtIn = await create();
  assert.ok(builtIn.includes("QuestionAsked") && !builtIn.includes("TurnCompleted"));
  assert.deepEqual(await create(), ["TurnCompleted"]);
});
