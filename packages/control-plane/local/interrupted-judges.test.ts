import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { eventsIn, holdArbiter, MINUTE, namesIn, openJudged, PERSON } from "./foreman-crew.ts";
import { arbiter, env, harness, isDead, QUEUE_TRIES, turnRequests } from "./hosted-tenant.ts";

after(() => harness.close());

test("a verdict still reaches the foreman when the tenant restarts while the arbiter decides", async (t) => {
  const crew = await openJudged(t, "judged-restarted");
  const { tenant, goalMet, startOwn, complete, claimOffer, judgedOf } = crew;
  const held = holdArbiter();
  const job = await startOwn([goalMet]);
  await complete(job, "done");
  await held.asked;
  await tenant()
    .reset()
    .catch(() => undefined);
  held.answer({ choice: "No", probability: 1 });
  const wake = await claimOffer();
  assert.deepEqual(namesIn(wake), ["TurnJudged", "SessionAtRest"]);
  assert.equal(eventsIn(wake)[0]?.verdicts[0]?.verdict, "No");
  assert.equal((await judgedOf(job)).length, 1);
});

test("a turn is judged once: asking again gives the same judgement, and only the first verdicts count", async (t) => {
  const crew = await openJudged(t, "judged-twice");
  const { tenant, goalMet, startOwn, complete, claimOffer, judgedOf } = crew;
  const held = holdArbiter();
  const job = await startOwn([goalMet]);
  await complete(job, "done");
  await held.asked;
  const { turnId } = job;
  const judgement = async () => JSON.stringify(await tenant().judgement({ type: "JudgeTurn", turnId }));
  const first = await judgement();
  assert.match(first, /^{"kind":"Judgement"/);
  assert.equal(await judgement(), first);
  await tenant().judged({ turnId, verdicts: [{ verdict: "Yes", condition: goalMet }] });
  const wake = await claimOffer();
  held.answer({ choice: "No", probability: 1 });
  await tenant().judgingFailed({ turnId, detail: "too late" });
  await complete(wake);
  assert.deepEqual(
    (await judgedOf(job)).map(({ verdicts }) => verdicts.map(({ verdict }) => verdict)),
    [["Yes"]],
  );
  assert.equal(await judgement(), '{"kind":"NothingToDo"}');
});

test("a judgement that the queue gave up on is asked again when the tenant's alarm rings later", async (t) => {
  const crew = await openJudged(t, "judged-lost");
  const { tenant, foreman, goalMet, startOwn, complete, passMinute, judgedOf } = crew;
  arbiter.rule = () => ({ choice: "Yes", probability: 1 });
  await tenant().failNext("Judge", QUEUE_TRIES + 1);
  const job = await startOwn([goalMet]);
  await complete(job, "done");
  while (!(await isDead(`judge/${job.turnId}`))) await setTimeout(100);
  await tenant().pass(10 * MINUTE);
  await passMinute([foreman, job.sessionId]);
  while ((await judgedOf(job)).length === 0) await setTimeout(100);
  assert.equal((await judgedOf(job))[0]?.verdicts[0]?.verdict, "Yes");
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
  const [judged] = await store(`SELECT document_key FROM rulings WHERE ruling_id <> '${asked.rulingId}'`);
  await env.STORE.delete((judged as { document_key: string }).document_key);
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
  assert.equal((await rulingDocuments("judged-deleted")).length, 3);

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

test("a ruling shows nowhere before it is marked ready, and nothing is left when its job is deleted by then", async (t) => {
  const crew = await openJudged(t, "judged-writing");
  const { tenant, call, store, goalMet, startOwn, complete } = crew;
  const held = holdArbiter();
  const job = await startOwn([goalMet]);
  await complete(job, "done");
  await held.asked;
  await tenant().hold("Publish");
  held.answer({ choice: "Yes", probability: 1 });
  await tenant().reached();
  assert.equal((await rulingDocuments("judged-writing")).length, 1);
  assert.deepEqual(((await call("listRulings", { filter: {} })) as { rulings: object[] }).rulings, []);
  await call("deleteSession", { sessionId: job.sessionId });
  await tenant().release();
  assert.deepEqual(await rulingDocuments("judged-writing"), []);
  assert.deepEqual(await store("SELECT ruling_id FROM rulings"), []);
});
