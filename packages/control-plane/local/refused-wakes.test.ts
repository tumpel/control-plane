import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { env, harness, openTenant, turnRequests } from "./hosted-tenant.ts";

const RESULT = JSON.stringify({ type: "result", subtype: "success", is_error: false });
const MINUTE = 60_000;
const PERSON = { kind: "Person", principalId: "principal" };
const source = { kind: "GitHub", event: "status", conditions: [] };

after(() => harness.close());

const openFull = async (t: TestContext, tenantId: string) => {
  const { tenant, call, store, runTurn, start, connect } = await openTenant(tenantId, [tenantId, `${tenantId}-away`]);
  await runTurn("crew", tenantId, 64);
  const channel = await connect(tenantId, ["crew"]);
  t.after(channel.close);
  const crew = await turnRequests(tenantId, "crew", await tenant().pass(0));
  const { sessionId } = await start();
  const claimOffer = async (): Promise<{ turnId: string; prompt: string }> => {
    const { turnId, boxId, prompt } = await channel.next("TurnOffer");
    await channel.send({ type: "TurnClaim", turnId, boxId, takesSteers: true });
    return { turnId, prompt };
  };
  const { turnId: first } = await claimOffer();
  const by = (turnId: string) => ({ kind: "Turn", principalId: "principal", sessionId, turnId });
  const send = async (model?: string): Promise<void> => {
    const body = JSON.stringify({ prompt: "from the crew", model });
    const sent = await crew(`/v1/sessions/${sessionId}/turns`, { method: "POST", body });
    assert.equal(sent.status, 200, await sent.text());
  };
  const set = async (wakeName: string, count: number, caller: object = by(first)): Promise<string> => {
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
    const input = { trigger, principalId: "principal", caller: by(first), now: Date.now() };
    return ((await call("createTrigger", input)) as { created: { kind: string } }).created.kind;
  };
  let lastLineSeq = 0;
  const complete = async (turnId: string): Promise<void> => {
    lastLineSeq += 1;
    await channel.send({ type: "TurnLines", turnId, firstLineSeq: lastLineSeq, lines: [RESULT] });
    await channel.send({ type: "TurnComplete", turnId, lastLineSeq, completedAt: new Date().toISOString() });
    let asked = await channel.next("SnapshotRequest");
    while (asked.turnId !== turnId) asked = await channel.next("SnapshotRequest");
    const { snapshotId, storageKey } = asked;
    await env.STORE.put(storageKey, "snapshot");
    await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  };
  const failedAt = new Date().toISOString();
  const fail = (turnId: string) =>
    channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt });
  const spendPlan = (turnId: string, resetsAt?: string) =>
    channel.send({
      type: "TurnFailed",
      turnId,
      reason: "PlanLimitReached",
      detail: "ended",
      failedAt,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  const failUntilReset = async (turnId: string): Promise<void> =>
    spendPlan(turnId, new Date((await tenant().pass(0)) + MINUTE).toISOString());
  const reset = async (): Promise<void> => {
    await tenant().pass(MINUTE);
    await channel.beat({ sessionIds: ["crew", sessionId], turnIds: ["crew"] });
    await tenant().ring();
  };
  const turns = async (): Promise<number> =>
    (await store(`SELECT turn_id FROM turn_records WHERE session_id = '${sessionId}'`)).length;
  const kept = async (): Promise<string[]> => {
    const [row] = await store(
      `SELECT coalesce(refused_wakes -> '$.wakeNames', '[]') AS names FROM session_records WHERE session_id = '${sessionId}'`,
    );
    return JSON.parse((row as { names: string }).names);
  };

  assert.deepEqual([await set("held-1", 10), await set("held-2", 10)], ["Set", "Set"]);
  return {
    call,
    connect,
    channel,
    sessionId,
    first,
    by,
    send,
    claimOffer,
    set,
    create,
    complete,
    fail,
    spendPlan,
    failUntilReset,
    reset,
    turns,
    kept,
  };
};

for (const end of ["complete", "fail"] as const) {
  test(`a turn that drops a refusal is followed by one turn that says so (${end})`, async (t) => {
    const { first, claimOffer, set, create, ...ends } = await openFull(t, `dropped-${end}`);
    assert.deepEqual([await set("pr-1", 1), await create("review")], ["LimitReached", "LimitReached"]);
    await ends[end](first);
    assert.match((await claimOffer()).prompt, /refused the wake-up triggers you asked for under pr-1, review,/);
  });
}

test("a turn that told of a refusal and completed ends that, and a refusal in it starts no other turn but one in a later turn does", async (t) => {
  const { first, by, send, claimOffer, set, complete, fail, turns, kept } = await openFull(t, "told");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await fail(first);
  const notice = await claimOffer();
  for (const wakeName of ["pr-1", "pr-2"]) assert.equal(await set(wakeName, 1, by(notice.turnId)), "LimitReached");
  await complete(notice.turnId);
  assert.equal(await turns(), 2);
  assert.deepEqual(await kept(), []);

  await send();
  const later = await claimOffer();
  assert.equal(await set("pr-1", 1, by(later.turnId)), "LimitReached");
  await fail(later.turnId);
  assert.match((await claimOffer()).prompt, /under pr-1,/);
});

test("a turn that tells of a refusal on a spent plan starts no other one, and the session hears of it after its next turn", async (t) => {
  const { first, by, send, claimOffer, set, spendPlan, complete, turns, kept } = await openFull(t, "spent");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await spendPlan(first);
  const notice = await claimOffer();
  assert.equal(await set("pr-2", 1, by(notice.turnId)), "LimitReached");
  await spendPlan(notice.turnId);
  assert.equal(await turns(), 2);
  assert.deepEqual(await kept(), ["pr-1"]);

  await send();
  await complete((await claimOffer()).turnId);
  assert.match((await claimOffer()).prompt, /under pr-1,/);
});

test("a turn that tells of a refusal and fails on the host it moves to leaves the refusal for after the next turn", async (t) => {
  const { connect, channel, first, send, claimOffer, set, fail, turns, kept } = await openFull(t, "moved");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await fail(first);
  const { turnId } = await claimOffer();
  const away = await connect("moved-away", []);
  t.after(away.close);
  const ended = { type: "TurnFailed", detail: "ended", failedAt: new Date().toISOString() } as const;
  await channel.send({ ...ended, turnId, reason: "HostUpdating" });
  assert.equal((await away.next("TurnOffer")).turnId, turnId);
  await away.send({ ...ended, turnId, reason: "HarnessExited" });
  assert.equal(await turns(), 2);
  assert.deepEqual(await kept(), ["pr-1"]);

  await send();
  const next = await away.next("TurnOffer");
  await away.send({ type: "TurnClaim", turnId: next.turnId, boxId: next.boxId });
  await away.send({ ...ended, turnId: next.turnId, reason: "HarnessExited" });
  assert.match((await away.next("TurnOffer")).prompt, /under pr-1,/);
});

test("a turn that tells of a refusal counts as a crew's once the crew steers it, so a refusal in it is told", async (t) => {
  const { call, first, by, claimOffer, set, complete, fail } = await openFull(t, "steered");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await fail(first);
  const { turnId } = await claimOffer();
  await call("steerTurn", { turnId, steer: { prompt: "wait for pr-2 too" }, now: Date.now() });
  assert.equal(await set("pr-2", 1, by(turnId)), "LimitReached");
  await complete(turnId);
  assert.match((await claimOffer()).prompt, /under pr-2,/);
});

test("a turn that is sent again without its steer is followed by one turn that tells of what was refused after the steer", async (t) => {
  const { call, first, by, claimOffer, set, complete, fail, failUntilReset, reset, turns } = await openFull(
    t,
    "unsteered",
  );
  assert.equal(await set("pr-1", 1), "LimitReached");
  await fail(first);
  const { turnId, prompt } = await claimOffer();
  await call("steerTurn", { turnId, steer: { prompt: "wait for pr-2 too" }, now: Date.now() });
  assert.equal(await set("pr-2", 1, by(turnId)), "LimitReached");
  await failUntilReset(turnId);
  await reset();
  const resent = await claimOffer();
  assert.equal(resent.prompt, prompt);
  await complete(resent.turnId);

  const notice = await claimOffer();
  assert.match(notice.prompt, /under pr-2,/);
  assert.equal(await set("pr-3", 1, by(notice.turnId)), "LimitReached");
  await fail(notice.turnId);
  assert.equal(await turns(), 4);
});

test("a turn that sets the refused list again, empties it, or sees a person refused is followed by no turn", async (t) => {
  const { first, set, create, fail, turns, kept } = await openFull(t, "dealt");
  assert.equal(await set("pr-1", 1), "LimitReached");
  assert.equal(await set("pr-2", 1), "LimitReached");
  assert.equal(await create("review"), "LimitReached");
  assert.equal(await set("pr-3", 1, PERSON), "LimitReached");
  assert.deepEqual(await kept(), ["pr-1", "pr-2", "review"]);
  assert.equal(await set("pr-2", 0), "Set");
  assert.equal(await set("held-1", 0), "Set");
  assert.deepEqual([await set("pr-1", 1), await create("review")], ["Set", "Created"]);
  await fail(first);
  assert.equal(await turns(), 1);
});

test("a cancelled turn is followed by no turn, and the refused names go with the triggers of the session", async (t) => {
  const { call, sessionId, set, turns, kept } = await openFull(t, "cancelled");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await call("stopSession", { sessionId, cancelledBy: "person", now: Date.now() });
  assert.equal(await turns(), 1);
  assert.deepEqual(await kept(), []);
});

test("a session keeps its last ten refused names, and hears of them after its next turn when the turn that lists them never starts", async (t) => {
  const { channel, first, send, claimOffer, set, fail, turns, kept } = await openFull(t, "unstarted");
  const names = Array.from({ length: 12 }, (_, at) => `pr-${at}`);
  const lastTen = [...names.slice(3), "pr-2"];
  for (const wakeName of [...names, "pr-2"]) assert.equal(await set(wakeName, 1), "LimitReached");
  assert.deepEqual(await kept(), lastTen);
  await fail(first);
  await fail((await channel.next("TurnOffer")).turnId);
  assert.equal(await turns(), 2);
  assert.deepEqual(await kept(), lastTen);

  await send();
  await fail((await claimOffer()).turnId);
  assert.ok((await claimOffer()).prompt.includes(`under ${lastTen.join(", ")},`));
});

test("a crew's turn that also told of ten refusals is followed by a turn that tells of the ones refused in it", async (t) => {
  const { first, by, send, claimOffer, set, complete, fail } = await openFull(t, "folded");
  for (let at = 0; at < 10; at += 1) assert.equal(await set(`pr-${at}`, 1), "LimitReached");
  await send();
  await fail(first);
  const { turnId, prompt } = await claimOffer();
  assert.ok(prompt.includes("from the crew") && prompt.includes("under pr-0,"), prompt);
  for (const wakeName of ["pr-5", "pr-10"]) assert.equal(await set(wakeName, 1, by(turnId)), "LimitReached");
  await complete(turnId);
  assert.match((await claimOffer()).prompt, /under pr-5, pr-10,/);
});

test("a crew's turn that told of a refusal and is sent again without it leaves the refusal for after that turn", async (t) => {
  const { first, send, claimOffer, set, complete, fail, failUntilReset, reset } = await openFull(t, "unfolded");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await send();
  await fail(first);
  const told = await claimOffer();
  assert.ok(told.prompt.includes("under pr-1,"));
  await failUntilReset(told.turnId);
  await reset();
  const resent = await claimOffer();
  assert.equal(resent.prompt, "from the crew");
  await complete(resent.turnId);
  assert.match((await claimOffer()).prompt, /under pr-1,/);
});

test("a turn that waits to tell of a refusal also lists the one of the turn before it", async (t) => {
  const { first, by, send, claimOffer, set, fail, turns } = await openFull(t, "waiting");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await send("claude-haiku-4-5");
  await send("claude-sonnet-4-5");
  await fail(first);
  const { turnId, prompt } = await claimOffer();
  assert.equal(prompt, "from the crew");
  assert.equal(await set("pr-2", 1, by(turnId)), "LimitReached");
  await fail(turnId);
  assert.ok((await claimOffer()).prompt.includes("under pr-1, pr-2,"));
  assert.equal(await turns(), 4);
});

test("a turn that is sent again once its plan resets keeps that, and the session hears of the refusal after it", async (t) => {
  const { first, by, claimOffer, set, fail, failUntilReset, reset, turns } = await openFull(t, "resent");
  assert.equal(await set("pr-1", 1), "LimitReached");
  await failUntilReset(first);
  assert.equal(await turns(), 1);
  await reset();
  const resent = await claimOffer();
  assert.equal(resent.prompt, "prompt");
  await fail(resent.turnId);

  const notice = await claimOffer();
  assert.match(notice.prompt, /under pr-1,/);
  await failUntilReset(notice.turnId);
  await reset();
  const again = await claimOffer();
  assert.equal(again.prompt, notice.prompt);
  assert.equal(await set("pr-2", 1, by(again.turnId)), "LimitReached");
  await fail(again.turnId);
  assert.equal(await turns(), 4);
});
