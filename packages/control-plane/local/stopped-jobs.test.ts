import assert from "node:assert/strict";
import { after, test } from "node:test";
import { atRest, openCrew, PERSON } from "./foreman-crew.ts";
import { harness } from "./hosted-tenant.ts";

after(() => harness.close());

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
