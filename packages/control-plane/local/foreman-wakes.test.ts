import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DAY, MINUTE, openCrew, PERSON } from "./foreman-crew.ts";
import { harness, personRequests, turnRequests } from "./hosted-tenant.ts";

after(() => harness.close());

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

test("a turn of a subscription says which events it delivers, also when it is sent again, and an older turn says none", async (t) => {
  const { call, store, foreman, subscriptionId, claimOffer, complete, fail, startJob } = await openCrew(t, "delivered");
  const job = await startJob();
  await fail(job);
  const wake = await claimOffer();
  const { eventId } = JSON.parse(wake.prompt.split("\n").at(-1) ?? "") as { eventId: number };
  const events = [{ eventId, event: "TurnFailed", sessionId: job.sessionId, turnId: job.turnId }];
  const senders = async (turnId: string): Promise<unknown[]> => {
    const { turn } = (await call("getTurn", { turnId })) as { turn: { sender: unknown } };
    const { view } = (await call("readSessionView", { sessionId: foreman })) as {
      view: { turns: { items: { turnId: string; sender: unknown }[] } };
    };
    return [turn.sender, view.turns.items.find((each) => each.turnId === turnId)?.sender];
  };
  const delivery = { kind: "Subscription", subscriptionId, events };
  assert.deepEqual(await senders(wake.turnId), [delivery, delivery]);

  await fail(wake);
  const again = await claimOffer();
  assert.notEqual(again.turnId, wake.turnId);
  assert.deepEqual(await senders(again.turnId), [delivery, delivery]);
  await complete(again);

  await store(`UPDATE turn_records SET delivered_events = '[]' WHERE turn_id = '${wake.turnId}'`);
  const older = { kind: "Subscription", subscriptionId };
  assert.deepEqual(await senders(wake.turnId), [older, older]);
});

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

test("a foreman replaces the report of its work, a list shows how far it is, and nobody else reports", async (t) => {
  const { tenant, call, foreman, subscriptionId, claimOffer, complete, startJob } = await openCrew(t, "reports");
  await complete(await startJob());
  const wake = await claimOffer();
  assert.match(wake.prompt, /Call tumpel_subscription_report with the title of your work item and its tasks/);
  const now = await tenant().pass(0);
  const byForeman = await turnRequests("reports", foreman, now, wake.turnId);
  const plan = { title: "Repair sign-in", tasks: [{ title: "Find the cause", state: "Open" }] };
  const later = {
    title: "Repair sign-in",
    tasks: [
      { title: "Find the cause", state: "Done", url: "https://github.com/a/b/pull/1" },
      { title: "Ship it", state: "Blocked", note: "waits for a review" },
      { title: "Tell people", state: "Open" },
    ],
  };
  const path = `/v1/subscriptions/${subscriptionId}`;
  const send = (request: typeof byForeman, report: object): Promise<Response> =>
    request(`${path}/report`, { method: "PUT", body: JSON.stringify(report) });
  assert.equal((await send(byForeman, plan)).status, 200);
  const answer = await send(byForeman, later);
  const { report } = (await answer.json()) as { report: { reportedAt: string } };
  assert.deepEqual([answer.status, report], [200, { ...later, reportedAt: report.reportedAt }]);

  const { subscriptions } = (await call("listSubscriptions", { filter: { sessionId: foreman } })) as {
    subscriptions: object[];
  };
  const progress = { title: "Repair sign-in", reportedAt: report.reportedAt, total: 3, done: 1, blocked: 1 };
  assert.deepEqual(
    subscriptions.map((each) => ["report" in each, "progress" in each && each.progress]),
    [[false, progress]],
  );

  const job = await startJob();
  for (const other of [await personRequests("reports"), await turnRequests("reports", job.sessionId, now, job.turnId)])
    assert.equal((await send(other, plan)).status, 403);
  await call("completeSubscription", { subscriptionId, now });
  const refused = await send(byForeman, plan);
  assert.deepEqual([refused.status, ((await refused.json()) as { code: string }).code], [409, "SubscriptionEnded"]);
});
