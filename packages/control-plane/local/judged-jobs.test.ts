import assert from "node:assert/strict";
import { after, test } from "node:test";
import { atRest, eventsIn, holdArbiter, namesIn, openJudged, PERSON } from "./foreman-crew.ts";
import { arbiter, harness, QUEUE_TRIES, turnRequests } from "./hosted-tenant.ts";

after(() => harness.close());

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
  ["fails at every try of the queue", /^the tenant is away$/],
] as const) {
  test(`a foreman hears in one turn that its job stopped when its judge ${fault}`, async (t) => {
    const crew = await openJudged(t, `judged-${fault.replaceAll(" ", "-")}`);
    const { tenant, call, foreman, arbiterId, goalMet, startOwn, complete, claimOffer, turnsOf } = crew;
    const held = holdArbiter();
    if (fault !== "never answers") held.answer({ choice: "No", probability: 0.71 });
    const job = await startOwn([goalMet]);
    if (fault === "is deleted") await call("deleteArbiter", { arbiterId });
    if (fault === "fails at every try of the queue") await tenant().failNext("Judge", QUEUE_TRIES);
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
