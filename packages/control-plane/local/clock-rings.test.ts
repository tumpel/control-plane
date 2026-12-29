import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { openCrew } from "./foreman-crew.ts";
import { env, harness, supervisorApi } from "./hosted-tenant.ts";

const DEPLOY_DRAIN_KEY = "deploy-drain.json";
const SOON_MS = 2_000;

after(() => harness.close());

const openRinging = async (t: TestContext, tenantId: string) => {
  const crew = await openCrew(t, tenantId, { origin: supervisorApi });
  await crew.tenant().ringForReal();
  return crew;
};

const until = async (holds: () => boolean | Promise<boolean>): Promise<void> => {
  while (!(await holds())) await pause(100);
};

const triesOf = (name: string): number =>
  harness.getLogs().filter(({ message }) => message.includes("WorkFailed") && message.includes(name)).length;

test("the clock empties a host at its last moment", async (t) => {
  const { call, store, startJob } = await openRinging(t, "drain");
  const { turnId } = await startJob({});
  const now = Date.now();
  await call("revokeHost", {
    hostId: "drain",
    hostName: "drain",
    drainUntil: now + SOON_MS,
    alreadyRevoked: false,
    now,
  });
  assert.equal((await store("SELECT host_id FROM host_drains")).length, 1);
  await until(async () => (await store("SELECT host_id FROM host_drains")).length === 0);
  assert.ok(Date.now() >= now + SOON_MS);
  assert.deepEqual(await store(`SELECT is_open FROM turn_records WHERE turn_id = '${turnId}'`), [{ is_open: 0 }]);
});

for (const [tenantId, turns, ending] of [
  ["held", 2, "is sent by the next try of the queue"],
  ["given-up", 1, "is given up after the last one"],
] as const) {
  test(`a turn that waits for its plan while a deploy runs ${ending}`, async (t) => {
    const { startJob, fail, claimOffer, turnsOf, eventsOf } = await openRinging(t, tenantId);
    const job = await startJob({});
    await env.RELEASES.put(DEPLOY_DRAIN_KEY, new Uint8Array());
    t.after(() => env.RELEASES.delete(DEPLOY_DRAIN_KEY));
    await fail(job, new Date(Date.now() + SOON_MS).toISOString());
    await until(() => triesOf(`resend/${job.sessionId}`) === 1);
    if (turns === 2) {
      await env.RELEASES.delete(DEPLOY_DRAIN_KEY);
      assert.equal((await claimOffer()).prompt, job.prompt);
    } else await until(async () => (await eventsOf(job.sessionId)).at(-1) === "SessionAtRest");
    assert.equal(await turnsOf(job.sessionId), turns);
  });
}
