import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { GuestProtocol } from "@tumpel/schemas";
import { claimTurn, type TurnOffer } from "../../control-plane-test/test/turns.ts";
import { openCrew } from "./foreman-crew.ts";
import { env, harness, openRepositories, supervisorApi } from "./hosted-tenant.ts";

const DEPLOY_DRAIN_KEY = "deploy-drain.json";
const GUEST_PROTOCOL = {
  guestProtocolOldest: GuestProtocol.Oldest,
  guestProtocolVersion: GuestProtocol.Version,
};
const SOON_MS = 2_000;
const LONGEST_WAIT_MS = 40_000;

after(() => harness.close());

const openRinging = async (t: TestContext, tenantId: string) => {
  const crew = await openCrew(t, tenantId, { origin: supervisorApi, guestProtocol: GUEST_PROTOCOL });
  await crew.tenant().ringForReal();
  return crew;
};

const until = async (what: string, holds: () => boolean | Promise<boolean>): Promise<void> => {
  const latest = Date.now() + LONGEST_WAIT_MS;
  while (!(await holds())) {
    assert.ok(Date.now() < latest, `${what} did not happen within ${LONGEST_WAIT_MS} ms`);
    await pause(100);
  }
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
  await until("the end of the drain", async () => (await store("SELECT host_id FROM host_drains")).length === 0);
  assert.ok(Date.now() >= now + SOON_MS);
  assert.deepEqual(await store(`SELECT state FROM turn_records WHERE turn_id = '${turnId}'`), [{ state: "Failed" }]);
});

test("the clock starts a prebuild, and a rebuild only once the build before it is done", async (t) => {
  const { tenant, call, store, complete, channel } = await openRinging(t, "builds");
  await openRepositories("builds");
  const { created } = (await call("createPrebuildConfiguration", {
    principalId: "principal",
    repository: "local-user/sandbox",
    branch: "main",
    secretSetIds: [],
    automaticBuilds: false,
    rebuildOnBaseImageChange: true,
    now: Date.now(),
  })) as { created: { prebuildConfiguration: { prebuildConfigurationId: string } } };
  const { prebuildConfigurationId } = created.prebuildConfiguration;
  const states = () => store("SELECT state FROM prebuild_records");
  const finish = async (build: TurnOffer): Promise<void> => {
    await complete(build);
    const { sessionId, boxId } = await channel().next("BoxTeardown");
    await channel().send({ type: "BoxGone", sessionId, boxId });
  };
  const first = await claimTurn(channel());
  const active = { prebuildConfigurationId, status: "Active", principalId: "principal", now: Date.now() };
  await call("setPrebuildConfigurationStatus", active);
  await tenant().due({ type: "KeyReadDue", prebuildConfigurationId }, new Date().toISOString(), false);
  assert.equal((await states()).length, 1);

  await finish(first);
  const second = await claimTurn(channel());
  assert.notEqual(second.sessionId, first.sessionId);
  await finish(second);
  assert.deepEqual(await states(), [{ state: "Done" }]);
  assert.deepEqual(await store("SELECT due_at FROM prebuild_key_reads"), []);
});

for (const [tenantId, turns, ending] of [
  ["held", 2, "is sent by the next try of the queue"],
  ["given-up", 1, "is given up after the last one"],
] as const) {
  test(`a turn that waits for its plan while a deploy runs ${ending}`, async (t) => {
    const { startJob, fail, claimOffer, turnsOf, eventsOf, sessionOf } = await openRinging(t, tenantId);
    const job = await startJob({});
    await env.RELEASES.put(DEPLOY_DRAIN_KEY, new Uint8Array());
    t.after(() => env.RELEASES.delete(DEPLOY_DRAIN_KEY));
    await fail(job, new Date(Date.now() + SOON_MS).toISOString());
    await until("the first try", () => triesOf(`resend/${job.sessionId}`) === 1);
    if (turns === 2) {
      await env.RELEASES.delete(DEPLOY_DRAIN_KEY);
      assert.equal((await claimOffer()).prompt, job.prompt);
    } else await until("the end of the tries", async () => (await eventsOf(job.sessionId)).at(-1) === "SessionAtRest");
    assert.equal(await turnsOf(job.sessionId), turns);
    assert.equal((await sessionOf(job.sessionId)).state, turns === 2 ? "Running" : "Idle");
  });
}
