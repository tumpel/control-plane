import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import type { TurnFailureReason } from "../src/turn-failures.ts";
import { arbiter, env, harness, openTenant, planFor, RESULT, type Ruling, turnRequests } from "./hosted-tenant.ts";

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
  const complete = async ({ sessionId, turnId }: Turn, answer?: string): Promise<void> => {
    const content = [{ type: "text", text: answer }];
    const said = answer === undefined ? [] : [JSON.stringify({ type: "assistant", message: { content } })];
    const printed = [...said, RESULT];
    const firstLineSeq = (lines.get(sessionId) ?? 0) + 1;
    const lastLineSeq = firstLineSeq + printed.length - 1;
    lines.set(sessionId, lastLineSeq);
    await channel.send({ type: "TurnLines", turnId, firstLineSeq, lines: printed });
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
    const events = ["QuestionAsked", "SubscriptionEnded"];
    const created = await planFor(call, sessionId, { now, lifetimeMs: DAY, events, crewTags });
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

test("a busy foreman still hears the question of a job that a person resumed by then", async (t) => {
  const { tenant, call, foreman, claimOffer, complete, startJob, plan } = await openCrew(t, "late-question");
  const { sessionId, turnId } = await startJob();
  const subscriptionId = await plan(sessionId, ["crew:y"]);
  const now = await tenant().pass(0);
  await call("sendTurn", { sessionId: foreman, send: { prompt: "from a person" }, caller: PERSON, hosts: [], now });
  const busy = await claimOffer();

  const caller = { kind: "Turn", principalId: "principal", sessionId, turnId };
  await call("pauseSubscription", { subscriptionId, message: "Which one?", now, caller });
  await call("resumeSubscription", { subscriptionId, now });

  await complete(busy);
  const wake = await claimOffer();
  assert.equal(wake.sessionId, foreman);
  assert.match(wake.prompt, /"event":"QuestionAsked".*"question":"Which one\?"/);
});

test("a busy foreman still hears that the subscription of a job ended when the job has a new one by then", async (t) => {
  const { tenant, call, foreman, claimOffer, complete, startJob, plan } = await openCrew(t, "late-end");
  const { sessionId } = await startJob();
  const subscriptionId = await plan(sessionId, ["crew:y"]);
  const now = await tenant().pass(0);
  await call("sendTurn", { sessionId: foreman, send: { prompt: "from a person" }, caller: PERSON, hosts: [], now });
  const busy = await claimOffer();

  await call("completeSubscription", { subscriptionId, now });
  await plan(sessionId, ["crew:y"]);

  await complete(busy);
  const wake = await claimOffer();
  assert.equal(wake.sessionId, foreman);
  assert.match(wake.prompt, /"event":"SubscriptionEnded".*"reason":"GoalMet"/);
});

test("a busy foreman still hears that a job failed when the job has a subscription by then", async (t) => {
  const { tenant, call, foreman, claimOffer, complete, fail, startJob, plan } = await openCrew(t, "late-failure");
  const job = await startJob();
  const now = await tenant().pass(0);
  await call("sendTurn", { sessionId: foreman, send: { prompt: "from a person" }, caller: PERSON, hosts: [], now });
  const busy = await claimOffer();

  await fail(job);
  await plan(job.sessionId, ["crew:y"]);

  await complete(busy);
  const wake = await claimOffer();
  assert.equal(wake.sessionId, foreman);
  assert.match(wake.prompt, /"event":"TurnFailed".*"reason":"HarnessExited"/);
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

type Verdict = { verdict: string; detail?: string; condition: object };
type Judged = { event: string; sessionId: string; turnId: string; atRest: boolean; verdicts: Verdict[] };

const openJudged = async (t: TestContext, tenantId: string) => {
  const crew = await openCrew(t, tenantId);
  const { tenant, call, store, start, foreman, claimOffer } = crew;
  const [{ secretSetId } = assert.fail("no secret set")] = (await store(
    "SELECT secret_set_id AS secretSetId FROM secret_sets",
  )) as {
    secretSetId: string;
  }[];
  const member = { kind: "ApiKey", name: "KEY", provider: "TypeSafe", value: "key" };
  const by = { caller: PERSON, now: await tenant().pass(0) };
  await call("setSecretMember", { secretSetId, member, githubUser: { githubUserId: 1, login: "user" }, ...by });
  const { written } = (await call("createArbiter", {
    arbiter: { name: "judge", provider: "TypeSafe", model: "model", secretSetId },
    ...by,
  })) as { written: { arbiter: { arbiterId: string } } };
  const { arbiterId } = written.arbiter;
  const goalMet = { judge: "Arbiter", arbiterId, condition: "the goal is met" };

  const startOwn = async (conditions: object[]): Promise<Turn> => {
    await start({ tags: ["crew:x"] }, 10, {
      kind: "Turn",
      principalId: "principal",
      sessionId: foreman,
      turnId: "turn",
    });
    const job = await claimOffer();
    const { set } = (await call("setSmartSubscription", {
      sessionId: job.sessionId,
      foremanSessionId: foreman,
      conditions,
      now: await tenant().pass(0),
    })) as { set: { kind: string } };
    assert.equal(set.kind, "Set");
    return job;
  };
  const judgedOf = async ({ sessionId }: Turn): Promise<Judged[]> => {
    const filter = { events: ["TurnJudged"], sessionId, triggerId: null, afterEventId: 0 };
    return ((await call("listEvents", filter)) as { listed: { page: { events: Judged[] } } }).listed.page.events;
  };
  return { ...crew, arbiterId, goalMet, startOwn, judgedOf };
};

const eventsIn = ({ prompt }: Turn): Judged[] =>
  prompt.split("\n").flatMap((each) => (each.startsWith('{"event') ? [JSON.parse(each) as Judged] : []));

const namesIn = (turn: Turn): string[] => eventsIn(turn).map(({ event }) => event);

const holdArbiter = () => {
  const [asked, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<Ruling>()];
  arbiter.rule = () => {
    asked.resolve();
    return answered.promise;
  };
  return { asked: asked.promise, answer: answered.resolve };
};

test("a foreman gets no turn while every verdict is no and its job goes on, then one turn with the verdict and the stop", async (t) => {
  const crew = await openJudged(t, "judged-no");
  const { foreman, goalMet, startOwn, wakeAt, complete, judgedOf, turnsOf, passMinute, claimOffer, eventsOf } = crew;
  arbiter.rule = () => ({ choice: "No", probability: 1 });
  const job = await startOwn([goalMet, { judge: "Regex", pattern: "PR #\\d+ is open" }]);
  await wakeAt(job.sessionId, "again");
  await complete(job, "half of it");
  await passMinute([foreman, job.sessionId]);
  const again = await claimOffer();
  assert.equal(again.sessionId, job.sessionId);
  const [first] = await judgedOf(job);
  assert.deepEqual([first?.atRest, first?.verdicts.map(({ verdict }) => verdict)], [false, ["No", "No"]]);
  assert.equal(await turnsOf(foreman), 1);

  await complete(again, "still half");
  const wake = await claimOffer();
  assert.equal(wake.sessionId, foreman);
  assert.deepEqual(namesIn(wake), ["TurnJudged", "SessionAtRest"]);
  assert.deepEqual([eventsIn(wake)[0]?.turnId, eventsIn(wake)[0]?.atRest], [again.turnId, true]);
  await complete(wake);
  assert.equal(await turnsOf(foreman), 2);
  assert.equal(atRest(await eventsOf(job.sessionId)), 1);
});

test("a yes from either judge wakes the foreman of a job that goes on, and the regex reads only the last answer", async (t) => {
  const crew = await openJudged(t, "judged-yes");
  const { foreman, goalMet, startOwn, wakeAt, complete, passMinute, claimOffer } = crew;
  arbiter.rule = ({ state }) => ({ choice: state.includes("all of it") ? "Yes" : "No", probability: 1 });
  const job = await startOwn([goalMet, { judge: "Regex", pattern: "PR #\\d+ is open" }]);
  await wakeAt(job.sessionId, "first");
  await complete(job, "PR #12 is open");
  const opened = await claimOffer();
  assert.equal(opened.sessionId, foreman);
  assert.deepEqual(namesIn(opened), ["TurnJudged"]);
  assert.deepEqual(
    eventsIn(opened)[0]?.verdicts.map(({ verdict }) => verdict),
    ["No", "Yes"],
  );
  await complete(opened);

  await passMinute([foreman, job.sessionId]);
  const again = await claimOffer();
  await wakeAt(job.sessionId, "second");
  await complete(again, "all of it");
  const met = await claimOffer();
  assert.equal(met.sessionId, foreman);
  assert.deepEqual(
    eventsIn(met)[0]?.verdicts.map(({ verdict }) => verdict),
    ["Yes", "No"],
  );
  const { state, questions } = arbiter.asked.at(-1) ?? assert.fail("the arbiter was not asked");
  assert.match(questions.ruling.instructions, /the goal is met$/);
  assert.match(
    state,
    /left for later:\nprompt\n[\s\S]*only its last turn was asked to do:\nlook again\n[\s\S]*PR #12 is open\n[\s\S]*all of it/,
  );
});

for (const [fault, detail] of [
  ["never answers", /^The arbiter gave no answer within 2 seconds\.$/],
  ["is unsure", /^The arbiter leaned to no, but it was only 71 percent sure\.$/],
  ["is deleted", /^The arbiter of this condition was deleted\.$/],
  ["has no transcript to read", /subrequest depth/],
] as const) {
  test(`a foreman hears in one turn that its job stopped when its judge ${fault}`, async (t) => {
    const crew = await openJudged(t, `judged-${fault.replaceAll(" ", "-")}`);
    const { tenant, call, foreman, arbiterId, goalMet, startOwn, complete, claimOffer, turnsOf } = crew;
    const held = holdArbiter();
    if (fault !== "never answers") held.answer({ choice: "No", probability: 0.71 });
    const job = await startOwn([goalMet]);
    if (fault === "is deleted") await call("deleteArbiter", { arbiterId });
    if (fault === "has no transcript to read") await tenant().failNext("Read");
    await complete(job, "done");
    const wake = await claimOffer();
    assert.equal(wake.sessionId, foreman);
    assert.deepEqual(namesIn(wake), ["TurnJudged", "SessionAtRest"]);
    const [verdict] = eventsIn(wake)[0]?.verdicts ?? [];
    assert.equal(verdict?.verdict, "Unsure");
    assert.match(verdict.detail ?? "", detail);
    held.answer({ choice: "Yes", probability: 1 });
    await complete(wake);
    assert.equal(await turnsOf(foreman), 2);
  });
}

test("a foreman hears in one turn that its job stopped when the tenant restarts while the arbiter decides", async (t) => {
  const crew = await openJudged(t, "judged-twice");
  const { tenant, foreman, goalMet, startOwn, complete, claimOffer, judgedOf, passMinute } = crew;
  const held = holdArbiter();
  const job = await startOwn([goalMet]);
  await complete(job, "done");
  await held.asked;
  await tenant()
    .reset()
    .catch(() => undefined);
  await passMinute([foreman, job.sessionId]);
  const wake = await claimOffer();
  assert.deepEqual(namesIn(wake), ["TurnJudged", "SessionAtRest"]);
  assert.match(eventsIn(wake)[0]?.verdicts[0]?.detail ?? "", /restarted/);
  held.answer({ choice: "No", probability: 1 });
  assert.equal((await judgedOf(job)).length, 1);
});

test("archiving a job while its judge decides tells its foreman at once that it stopped", async (t) => {
  const crew = await openJudged(t, "judged-archived");
  const { tenant, call, foreman, goalMet, startOwn, complete, claimOffer, judgedOf, turnsOf } = crew;
  const held = holdArbiter();
  const job = await startOwn([goalMet]);
  await complete(job, "done");
  await held.asked;
  await call("archiveSession", { sessionId: job.sessionId, now: await tenant().pass(0) });
  const wake = await claimOffer();
  assert.deepEqual([wake.sessionId, ...namesIn(wake)], [foreman, "SessionAtRest"]);
  held.answer({ choice: "Yes", probability: 1 });
  await complete(wake);
  assert.deepEqual([await judgedOf(job), await turnsOf(foreman)], [[], 2]);
});

const rulingDocuments = async (tenantId: string): Promise<string[]> =>
  (await env.STORE.list({ prefix: `${tenantId}/` })).objects
    .map(({ key }) => key)
    .filter((key) => key.includes("rulings/"));

test("deleting a job deletes the rulings on its turns, also one from before, and keeps the one it asked for itself", async (t) => {
  const crew = await openJudged(t, "judged-deleted");
  const { tenant, call, store, arbiterId, goalMet, startOwn, complete, claimOffer, judgedOf } = crew;
  arbiter.rule = () => ({ choice: "No", probability: 1 });
  const job = await startOwn([goalMet]);
  const request = await turnRequests("judged-deleted", job.sessionId, await tenant().pass(0), job.turnId);
  const send = async (method: string, path: string, body: object): Promise<{ rulingId: string }> => {
    const answer = await request(path, { method, body: JSON.stringify(body) });
    assert.equal(answer.status, 200);
    return (await answer.json()) as { rulingId: string };
  };
  const choices = ["Yes", "No"].map((key) => ({ key, description: key }));
  const asked = await send("POST", `/v1/arbiters/${arbiterId}/rulings`, { question: "Next?", state: "s", choices });
  await send("PUT", `/v1/rulings/${asked.rulingId}/outcome`, {
    verdict: { verdict: "Followed" },
    result: "Succeeded",
    note: "",
  });
  await complete(job, "half");
  await complete(await claimOffer());
  const before = "judged-deleted/rulings/before.json";
  await env.STORE.put(before, "{}");
  await store(
    `UPDATE rulings SET document_key = '${before}', question = 'Does this condition hold at the end of the transcript? the goal is met' WHERE ruling_id <> '${asked.rulingId}'`,
  );
  await call("sendTurn", {
    sessionId: job.sessionId,
    send: { prompt: "go on" },
    caller: PERSON,
    hosts: [],
    now: await tenant().pass(0),
  });
  await complete(await claimOffer(), "done");
  await complete(await claimOffer());
  assert.equal((await rulingDocuments("judged-deleted")).length, 4);

  const { deleted } = (await call("deleteSession", { sessionId: job.sessionId })) as { deleted: { kind: string } };
  assert.equal(deleted.kind, "Deleted");
  const { rulings } = (await call("listRulings", { filter: { sessionId: job.sessionId } })) as {
    rulings: { rulingId: string; outcome: { kind: string } }[];
  };
  assert.deepEqual(
    rulings.map(({ rulingId, outcome }) => [rulingId, outcome.kind]),
    [[asked.rulingId, "Recorded"]],
  );
  assert.deepEqual(await rulingDocuments("judged-deleted"), [`judged-deleted/rulings/${asked.rulingId}.json`]);
  assert.equal((await judgedOf(job)).length, 2);
});

test("a ruling that arrives after its job is deleted leaves nothing behind", async (t) => {
  const crew = await openJudged(t, "judged-late");
  const { tenant, call, store, foreman, arbiterId, goalMet, startOwn, complete, claimOffer } = crew;
  const held = holdArbiter();
  const job = await startOwn([goalMet]);
  await complete(job, "done");
  await held.asked;
  await call("deleteSession", { sessionId: job.sessionId });
  const wake = await claimOffer();
  held.answer({ choice: "No", probability: 1 });
  const request = await turnRequests("judged-late", foreman, await tenant().pass(0), wake.turnId);
  const choices = ["Yes", "No"].map((key) => ({ key, description: key }));
  const asked = await request(`/v1/arbiters/${arbiterId}/rulings`, {
    method: "POST",
    body: JSON.stringify({ question: "Next?", state: "s", choices }),
  });
  const { rulingId } = (await asked.json()) as { rulingId: string };
  assert.deepEqual(await rulingDocuments("judged-late"), [`judged-late/rulings/${rulingId}.json`]);
  assert.deepEqual(await store("SELECT ruling_id AS rulingId FROM rulings"), [{ rulingId }]);
});

test("only the session that started a job sets conditions on it, with a pattern RE2 can read", async (t) => {
  const { tenant, foreman, claimOffer, complete, startJob, startOwn, call } = await openJudged(t, "judged-set");
  const regex = { judge: "Regex", pattern: "done" };
  const job = await startOwn([regex]);
  const stranger = await startJob();
  await complete(stranger);
  await call("sendTurn", {
    sessionId: foreman,
    send: { prompt: "go on" },
    caller: PERSON,
    hosts: [],
    now: await tenant().pass(0),
  });
  const heard = await claimOffer();
  const request = await turnRequests("judged-set", foreman, await tenant().pass(0), heard.turnId);
  const set = async (sessionId: string, conditions: object[]) => {
    const body = JSON.stringify({ conditions });
    const answer = await request(`/v1/sessions/${sessionId}/smart-subscriptions`, { method: "PUT", body });
    const { code, conditions: kept } = (await answer.json()) as { code?: string; conditions?: object[] };
    return [answer.status, code ?? kept];
  };
  assert.deepEqual(await set(job.sessionId, [regex, { judge: "Regex", pattern: "(?=x)" }]), [400, "InvalidRequest"]);
  const half = { judge: "Regex", pattern: ".{1000}".repeat(3) };
  assert.deepEqual(await set(job.sessionId, [half, half]), [400, "InvalidRequest"]);
  assert.deepEqual(await set(stranger.sessionId, [regex]), [403, "Forbidden"]);
  assert.deepEqual(await set(job.sessionId, [{ judge: "Regex", pattern: "ready" }]), [
    200,
    [{ judge: "Regex", pattern: "ready" }],
  ]);
  const view = async () =>
    ((await call("readSessionView", { sessionId: job.sessionId })) as { view: { smartSubscription?: object } }).view
      .smartSubscription;
  assert.ok(await view());
  assert.deepEqual(await set(job.sessionId, []), [200, []]);
  assert.equal(await view(), undefined);
});
