import assert from "node:assert/strict";
import { after, test } from "node:test";
import { eventsIn, holdArbiter, namesIn, openJudged, PERSON } from "./foreman-crew.ts";
import { arbiter, env, harness, turnRequests } from "./hosted-tenant.ts";

after(() => harness.close());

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

test("a ruling whose document could not be written shows nowhere, and deleting its job deletes it", async (t) => {
  const crew = await openJudged(t, "judged-unwritten");
  const { tenant, call, store, goalMet, startOwn, complete, claimOffer } = crew;
  const held = holdArbiter();
  const job = await startOwn([goalMet]);
  await complete(job, "done");
  await held.asked;
  await tenant().failNext("Write");
  held.answer({ choice: "Yes", probability: 1 });
  assert.match(eventsIn(await claimOffer())[0]?.verdicts[0]?.detail ?? "", /the store is away/);
  assert.equal((await store("SELECT ruling_id FROM rulings")).length, 1);
  assert.deepEqual(((await call("listRulings", { filter: {} })) as { rulings: object[] }).rulings, []);
  await call("deleteSession", { sessionId: job.sessionId });
  assert.deepEqual(await store("SELECT ruling_id FROM rulings"), []);
});

test("deleting a job while its ruling is written leaves no document behind", async (t) => {
  const crew = await openJudged(t, "judged-writing");
  const { tenant, call, store, goalMet, startOwn, complete } = crew;
  const held = holdArbiter();
  const job = await startOwn([goalMet]);
  await complete(job, "done");
  await held.asked;
  await tenant().hold("Write");
  held.answer({ choice: "Yes", probability: 1 });
  await tenant().reached();
  await call("deleteSession", { sessionId: job.sessionId });
  await tenant().release();
  assert.deepEqual(await rulingDocuments("judged-writing"), []);
  assert.deepEqual(await store("SELECT ruling_id FROM rulings"), []);
});
