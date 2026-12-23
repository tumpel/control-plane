import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { env, HOUR, harness, openTenant } from "./hosted-tenant.ts";

const RESULT = JSON.stringify({ type: "result", subtype: "success", is_error: false });
const PERSON = { kind: "Person", principalId: "principal" };
const source = { kind: "GitHub", event: "status", conditions: [] };

after(() => harness.close());

const openFull = async (t: TestContext, tenantId: string) => {
  const { call, store, start, connect } = await openTenant(tenantId, [tenantId]);
  const channel = await connect(tenantId, []);
  t.after(channel.close);
  const { sessionId } = await start();
  const claimOffer = async (): Promise<{ turnId: string; prompt: string }> => {
    const { turnId, boxId, prompt } = await channel.next("TurnOffer");
    await channel.send({ type: "TurnClaim", turnId, boxId });
    return { turnId, prompt };
  };
  const { turnId: first } = await claimOffer();
  const turn = { kind: "Turn", principalId: "principal", sessionId, turnId: first };
  const set = async (wakeName: string, count: number, caller: object = turn): Promise<string> => {
    const triggers = Array.from({ length: count }, (_, at) => ({
      source,
      prompt: `${at}`,
      triggerId: `${wakeName}-${at}`,
    }));
    const input = { sessionId, wakeName, triggers, principalId: "principal", caller, now: Date.now() };
    return ((await call("setWakeTriggers", input)) as { set: { kind: string } }).set.kind;
  };
  const create = async (name: string): Promise<string> => {
    const trigger = { name, source, personaId: "persona", sessionId, prompt: "Look" };
    const input = { trigger, principalId: "principal", caller: turn, now: Date.now() };
    return ((await call("createTrigger", input)) as { created: { kind: string } }).created.kind;
  };
  const complete = async (turnId: string): Promise<void> => {
    await channel.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: ["{}", RESULT] });
    await channel.send({ type: "TurnComplete", turnId, lastLineSeq: 2, completedAt: new Date().toISOString() });
    const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
    await env.STORE.put(storageKey, "snapshot");
    await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  };
  const fail = (turnId: string, reason: "HarnessExited" | "PlanLimitReached" = "HarnessExited", resetsAt?: string) =>
    channel.send({
      type: "TurnFailed",
      turnId,
      reason,
      detail: "ended",
      failedAt: new Date().toISOString(),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  const turns = async (): Promise<number> => (await store("SELECT turn_id FROM turn_records")).length;

  assert.deepEqual([await set("held-1", 10), await set("held-2", 10)], ["Set", "Set"]);
  return { call, store, sessionId, first, claimOffer, set, create, complete, fail, turns };
};

for (const end of ["complete", "fail"] as const) {
  test(`a turn that drops a refusal is followed by one turn that says so, once while the limit stays full (${end})`, async (t) => {
    const { first, claimOffer, set, create, turns, ...ends } = await openFull(t, `dropped-${end}`);
    assert.deepEqual([await set("pr-1", 1), await create("review")], ["LimitReached", "LimitReached"]);
    await ends[end](first);

    const { turnId, prompt } = await claimOffer();
    assert.match(prompt, /refused the wake-up triggers you asked for under pr-1, review,/);
    assert.equal(await set("pr-1", 1), "LimitReached");
    await ends.fail(turnId);
    assert.equal(await turns(), 2);
  });
}

test("a turn that sets the refused list again, empties it, or sees a person refused is followed by no turn", async (t) => {
  const { first, set, create, fail, turns, store } = await openFull(t, "dealt");
  assert.equal(await set("pr-1", 1), "LimitReached");
  assert.equal(await set("pr-2", 1), "LimitReached");
  assert.equal(await create("review"), "LimitReached");
  assert.equal(await set("pr-3", 1, PERSON), "LimitReached");
  assert.equal(await set("pr-2", 0), "Set");
  assert.equal(await set("held-1", 0), "Set");
  assert.deepEqual([await set("pr-1", 1), await create("review")], ["Set", "Created"]);
  assert.deepEqual(await store("SELECT wake_name FROM refused_wake_names"), []);
  await fail(first);
  assert.equal(await turns(), 1);
});

test("a cancelled turn is followed by no turn, and the refused names go with the triggers of the session", async (t) => {
  const { call, sessionId, set, turns, store } = await openFull(t, "cancelled");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await call("stopSession", { sessionId, cancelledBy: "person", now: Date.now() });
  assert.equal(await turns(), 1);
  assert.deepEqual(await store("SELECT wake_name FROM refused_wake_names"), []);
});

test("a turn that is sent again once its plan resets keeps that, and the session hears of the refusal after it", async (t) => {
  const { first, set, fail, turns, store } = await openFull(t, "resent");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await fail(first, "PlanLimitReached", new Date(Date.now() + HOUR).toISOString());
  assert.equal(await turns(), 1);
  assert.deepEqual(await store("SELECT details ->> '$.resend.turnId' AS resent FROM session_records"), [
    { resent: first },
  ]);
  assert.deepEqual(await store("SELECT wake_name, told FROM refused_wake_names"), [{ wake_name: "pr-1", told: 0 }]);
});
