import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, StartRefusedEventSchema, TurnFailedEventSchema, TurnFailureSchema } from "@tumpel/schemas";
import { z } from "zod";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
import { type Host, PRINCIPAL_ID, TENANT_ID, type TurnOffer, UNMETERED, World } from "./harness/world.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const planLimit = async (host: Host, offer: TurnOffer, reset: number): Promise<void> => {
  await host.says({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "PlanLimitReached",
    detail: "The five-hour plan limit was reached",
    failedAt: new Date().toISOString(),
    resetsAt: new Date(reset).toISOString(),
  });
};

const failure = async (world: World, turnId: string): Promise<z.infer<typeof TurnFailureSchema>> => {
  const response = await world.fetch(world.owner, "GET", `/v1/turns/${turnId}/failure`);
  assert.equal(response.status, 200);
  return TurnFailureSchema.parse(await response.json());
};

test("a plan limit resends the same prompt and model at the reset after a Tenant restart", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", {
    protocolVersion: CHANNEL_PROTOCOL_NEWEST,
    channelProtocolOldest: CHANNEL_PROTOCOL_NEWEST,
  });
  host.quiet();
  const { sessionId } = await world.startSession({
    prompt: "finish the five-hour task",
    tags: [],
    boxRetention: "Warm",
  });
  const first = host.takeOffer();
  await host.claims(first);
  const reset = Date.now() + HOUR;
  const before = world.tenantRowsWritten();
  await planLimit(host, first, reset);
  const written = world.tenantRowsWritten() - before;
  assert.ok(written <= 23, `one failure and one pending resend wrote ${written} rows`);
  await host.answersSnapshot(sessionId);
  assert.equal((await failure(world, first.turnId)).resendAt, new Date(reset).toISOString());
  await world.restartTenant();

  await world.tick(reset - Date.now() - 1);
  await host.beats();
  assert.equal(await world.alarmStep(), false);
  assert.equal(host.received("TurnOffer").length, 0);
  await world.tick(1);
  assert.ok(await world.alarmStep());

  const resent = await host.next("TurnOffer");
  assert.equal(resent.sessionId, sessionId);
  assert.notEqual(resent.turnId, first.turnId);
  assert.equal(resent.model, first.model);
  assert.equal(resent.prompt, first.prompt);
  assert.equal((await world.turn(resent.turnId)).createdAt, reset);
  const original = await failure(world, first.turnId);
  assert.equal(original.reason, "PlanLimitReached");
  assert.equal(original.resendAt, undefined);

  await host.claims(resent);
  const nextReset = Date.now() + HOUR;
  await planLimit(host, resent, nextReset);
  assert.equal((await failure(world, resent.turnId)).resendAt, new Date(nextReset).toISOString());
  assert.equal((await failure(world, first.turnId)).resendAt, undefined);
});

test("a drained resend backs off for ten stored retries, then records its last refusal once", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  host.quiet();
  const { sessionId } = await world.startSession({ prompt: "finish through the deploy", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  const reset = Date.now() + MINUTE;
  await planLimit(host, first, reset);
  await host.answersSnapshot(sessionId);
  const pending = () => ({
    ...world
      .tenantSql()
      .exec<{ attempts: number; resend_at: string }>(
        "SELECT attempts, resend_at FROM turn_resends WHERE turn_id = ?",
        first.turnId,
      )
      .one(),
  });
  assert.deepEqual(pending(), { attempts: 0, resend_at: new Date(reset).toISOString() });
  await world.releases.put("deploy-drain.json", JSON.stringify({ drainToken: "drain" }));

  await world.tick(reset - Date.now());
  const initialWrites = world.tenantRowsWritten();
  const rejected = t.mock.method(world.tenantStorage(TENANT_ID), "setAlarm", async (_at: number | Date) => {
    throw new Error("retry alarm refused");
  });
  await assert.rejects(world.alarmStep(), /retry alarm refused/);
  rejected.mock.restore();
  assert.equal(world.tenantRowsWritten() - initialWrites, 2);
  assert.deepEqual(pending(), { attempts: 1, resend_at: new Date(reset + 30_000).toISOString() });
  assert.equal((await failure(world, first.turnId)).detail, "The five-hour plan limit was reached");
  await world.restartTenant();

  for (let attempt = 1; attempt <= 10; attempt++) {
    const stored = pending();
    const due = Date.parse(stored.resend_at);
    assert.equal(stored.attempts, attempt);
    if (attempt === 5) await world.restartTenant();
    if (attempt === 10) {
      world.tenantSql().exec(`CREATE TRIGGER refuse_start_refused BEFORE INSERT ON events
        WHEN json_extract(NEW.payload, '$.event') = 'StartRefused'
        BEGIN SELECT RAISE(ABORT, 'start refusal insert refused'); END`);
    }
    await world.tick(due - Date.now() - 1);
    assert.equal(await world.alarmStep(), false);
    await world.tick(1);
    if (attempt === 10) {
      await assert.rejects(world.alarmStep(), /start refusal insert refused/);
      assert.deepEqual(pending(), stored);
      assert.equal((await failure(world, first.turnId)).detail, "The five-hour plan limit was reached");
      world.tenantSql().exec("DROP TRIGGER refuse_start_refused");
      await world.restartTenant();
    }
    const writes = world.tenantRowsWritten();
    assert.ok(await world.alarmStep());
    const written = world.tenantRowsWritten() - writes;
    if (attempt === 10) assert.ok(written <= 6, `the terminal refusal wrote ${written} rows and indexes`);
    else assert.equal(written, 2);
    if (attempt < 10) {
      assert.deepEqual(pending(), {
        attempts: attempt + 1,
        resend_at: new Date(due + 30_000 * 2 ** attempt).toISOString(),
      });
    }
    assert.equal(host.received("TurnOffer").length, 0);
  }

  assert.equal(world.tenantSql().exec("SELECT 1 FROM turn_resends").toArray().length, 0);
  assert.equal((await failure(world, first.turnId)).resendAt, undefined);
  const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=StartRefused");
  const { events } = z.object({ events: StartRefusedEventSchema.array() }).parse(await listed.json());
  assert.deepEqual(
    events.map((event) => ({ operation: event.operation, refusal: event.refusal })),
    [
      {
        operation: "Send",
        refusal: {
          code: "ImageNotReleased",
          detail: "a deploy of the control plane is in progress, so no new session or turn starts until it ends",
        },
      },
    ],
  );
  assert.equal(await world.alarmStep(), false);
});

test("a resend restores the session after retention Off tears down its box", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const { sessionId } = await world.startSession({ prompt: "finish after the reset", tags: [], boxRetention: "Off" });
  const first = host.takeOffer();
  await host.claims(first);
  const reset = Date.now() + MINUTE;
  await planLimit(host, first, reset);
  await host.answersSnapshot(sessionId);
  assert.equal((await host.next("BoxTeardown")).boxId, first.boxId);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(sessionId)).state, "Stopped");
  assert.equal((await failure(world, first.turnId)).resendAt, new Date(reset).toISOString());

  await world.tick(reset - Date.now() - 1);
  assert.equal(await world.alarmStep(), false);
  await world.tick(1);
  assert.ok(await world.alarmStep());
  const resent = await host.next("TurnOffer");
  assert.equal(resent.sessionId, sessionId);
  assert.notEqual(resent.boxId, first.boxId);
  assert.equal(resent.snapshots?.length, 1);
  assert.equal(resent.prompt, first.prompt);
  assert.equal((await world.turn(resent.turnId)).createdAt, reset);
});

test("a resend that cannot read its release records the refusal and consumes the row", async (t) => {
  const world = await World.open({
    limits: UNMETERED,
    start: Date.parse("2027-01-01T00:00:00Z"),
  });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const { sessionId } = await world.startSession({ prompt: "restore with a release", tags: [], boxRetention: "Off" });
  const first = host.takeOffer();
  await host.claims(first);
  const reset = Date.now() + MINUTE;
  await planLimit(host, first, reset);
  await host.answersSnapshot(sessionId);
  assert.equal((await host.next("BoxTeardown")).boxId, first.boxId);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(sessionId)).state, "Stopped");
  await world.releases.put("current.json", "{");

  await world.tick(reset - Date.now());
  assert.ok(await world.alarmStep());
  assert.equal(world.tenantSql().exec("SELECT 1 FROM turn_resends").toArray().length, 0);
  assert.equal(host.received("TurnOffer").length, 0);
  assert.equal((await failure(world, first.turnId)).resendAt, undefined);
  const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=StartRefused");
  const { events } = z.object({ events: StartRefusedEventSchema.array() }).parse(await listed.json());
  assert.equal(events.length, 1);
  assert.equal(events[0]?.operation, "Send");
  assert.equal(events[0]?.refusal.code, "ImageNotReleased");
  assert.match(events[0]?.refusal.detail ?? "", /^the published release is unreadable: current\.json/);
});

test("a plan limit with a reset at or before the failure has no pending resend", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  for (const offset of [-MINUTE, 0]) {
    const { sessionId } = await world.startSession({ prompt: "report the old reset", tags: [] });
    const turn = host.takeOffer();
    await host.claims(turn);
    await planLimit(host, turn, Date.now() + offset);
    await host.answersSnapshot(sessionId);
    const result = await failure(world, turn.turnId);
    assert.equal(result.reason, "PlanLimitReached");
    assert.equal(result.resendAt, undefined);
  }
  assert.equal(await world.alarmStep(), false);
  assert.equal(host.received("TurnOffer").length, 0);
});

test("a queued follow-up runs after a plan-limit failure without scheduling a duplicate resend", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  host.quiet();
  const { sessionId } = await world.startSession({ prompt: "finish the five-hour task", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  const follow = await world.sendTurn(sessionId, "continue past the limit");
  const reset = Date.now() + HOUR;
  await planLimit(host, first, reset);
  const queued = host.takeOffer();
  assert.equal(queued.sessionId, sessionId);
  assert.equal(queued.turnId, follow.turnId);
  assert.equal(world.tenantSql().exec("SELECT 1 FROM turn_resends").toArray().length, 0);
  assert.equal((await failure(world, first.turnId)).resendAt, undefined);
  await host.claims(queued);
  await host.finishes(queued);
  assert.equal((await world.turn(follow.turnId)).state, "Completed");

  await world.tick(reset - Date.now() - 1);
  await host.beats();
  assert.equal(await world.alarmStep(), false);
  await world.tick(1);
  assert.equal(await world.alarmStep(), false);
  assert.equal(host.holds("TurnOffer"), false);
});

test("a queued follow-up runs after retention Off tears the box down on an expired plan reset", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const { sessionId } = await world.startSession({ prompt: "finish after the reset", tags: [], boxRetention: "Off" });
  const first = host.takeOffer();
  await host.claims(first);
  const follow = await world.sendTurn(sessionId, "continue after the limit");
  await planLimit(host, first, Date.now());
  await host.answersSnapshot(sessionId);
  assert.equal((await host.next("BoxTeardown")).boxId, first.boxId);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(sessionId)).state, "Stopped");
  const queued = await host.next("TurnOffer");
  assert.equal(queued.sessionId, sessionId);
  assert.equal(queued.turnId, follow.turnId);
  assert.notEqual(queued.boxId, first.boxId);
  assert.equal(queued.snapshots?.length, 1);
  assert.equal(world.tenantSql().exec("SELECT 1 FROM turn_resends").toArray().length, 0);
  assert.equal((await failure(world, first.turnId)).resendAt, undefined);
});

for (const [action, boxRetention] of [
  ["stop", "Auto"],
  ["stop", "Off"],
  ["archive", "Auto"],
  ["delete", "Auto"],
  ["send", "Auto"],
] as const) {
  test(`${action} cancels the pending plan-limit resend with box retention ${boxRetention}`, async (t) => {
    const world = await World.open({ limits: UNMETERED });
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
    host.quiet();
    const orphan = `${TENANT_ID}/packs/${"c".repeat(64)}`;
    await world.store.put(orphan, "orphan pack");
    const { sessionId } = await world.startSession({ prompt: "waiting for a reset", tags: [], boxRetention });
    const first = host.takeOffer();
    await host.claims(first);
    const reset = Date.now() + HOUR;
    await planLimit(host, first, reset);
    await host.answersSnapshot(sessionId);
    if (boxRetention === "Off") {
      assert.equal((await host.next("BoxTeardown")).boxId, first.boxId);
      await host.dropsIdleBox(first);
      assert.equal((await world.session(sessionId)).state, "Stopped");
    }
    assert.equal((await failure(world, first.turnId)).resendAt, new Date(reset).toISOString());

    if (action === "send") {
      const newer = await world.sendTurn(sessionId, "do different work");
      const offered = host.takeOffer();
      assert.equal(offered.turnId, newer.turnId);
    } else {
      const path = `/v1/sessions/${sessionId}`;
      const response =
        action === "delete"
          ? await world.fetch(world.owner, "DELETE", path)
          : await world.fetch(world.owner, "POST", `${path}/${action}`);
      assert.ok(response.ok, `the ${action} answered ${response.status}`);
    }

    if (action !== "delete") assert.equal((await failure(world, first.turnId)).resendAt, undefined);
    if (action === "archive" || action === "delete") {
      await world.tick(10 * MINUTE);
      for (let steps = 0; await world.alarmStep(); steps += 1) assert.ok(steps < 10);
    }
    await world.tick(reset - Date.now());
    assert.equal(await world.alarmStep(), action === "stop" || action === "send");
    assert.equal(await world.alarmStep(), false);
    assert.equal(host.received("TurnOffer").length, 0);
    if (action === "stop" && boxRetention === "Off") {
      const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${sessionId}/archive`);
      assert.ok(archived.ok);
      await world.tick(10 * MINUTE);
      for (let steps = 0; await world.alarmStep(); steps += 1) assert.ok(steps < 10);
      assert.equal(await world.store.head(orphan), null);
    }
  });
}

test("pack cleanup runs at its own delay while a plan-limit resend waits for its reset", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  host.quiet();
  const released = await world.startSession({ prompt: "archive this session", tags: [] });
  const done = host.takeOffer();
  await host.claims(done);
  await host.finishes(done);

  const orphan = `${TENANT_ID}/packs/${"a".repeat(64)}`;
  await world.store.put(orphan, "orphan pack");
  const waiting = await world.startSession({ prompt: "send at the reset", tags: [], boxRetention: "Warm" });
  const limited = host.takeOffer();
  await host.claims(limited);
  const reset = Date.now() + 2 * HOUR;
  await planLimit(host, limited, reset);
  await host.answersSnapshot(waiting.sessionId);

  await world.tick(HOUR);
  await host.beats();
  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${released.sessionId}/archive`);
  assert.ok(archived.ok);
  await world.tick(10 * MINUTE - 1);
  assert.equal(await world.alarmStep(), false);
  assert.notEqual(await world.store.head(orphan), null);

  await world.tick(1);
  assert.ok(await world.alarmStep());
  for (let steps = 0; await world.alarmStep(); steps += 1) assert.ok(steps < 10);
  assert.equal(await world.store.head(orphan), null);
  assert.equal(host.received("TurnOffer").length, 0);

  await world.tick(reset - Date.now() - 1);
  await host.beats();
  assert.equal(await world.alarmStep(), false);
  await world.tick(1);
  assert.ok(await world.alarmStep());
  const resent = await host.next("TurnOffer");
  assert.equal(resent.sessionId, waiting.sessionId);
  assert.equal(resent.prompt, limited.prompt);
  assert.equal((await world.turn(resent.turnId)).createdAt, reset);
});

test("a cleanup fault leaves the next resend armed", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const released = await world.startSession({ prompt: "release a snapshot", tags: [] });
  const done = host.takeOffer();
  await host.claims(done);
  await host.finishes(done);
  const waiting = await world.startSession({ prompt: "resend after the cleanup fault", tags: [] });
  const limited = host.takeOffer();
  await host.claims(limited);
  const reset = Date.now() + 20 * MINUTE;
  await planLimit(host, limited, reset);
  await host.answersSnapshot(waiting.sessionId);
  assert.ok((await world.fetch(world.owner, "POST", `/v1/sessions/${released.sessionId}/archive`)).ok);

  const list = t.mock.method(world.store, "list", async () => {
    throw new Error("pack listing failed");
  });
  await world.tick(10 * MINUTE);
  await assert.rejects(async () => {
    for (let steps = 0; await world.alarmStep(); steps += 1) assert.ok(steps < 10);
  }, /pack listing failed/);
  list.mock.restore();

  await world.tick(reset - Date.now() - 1);
  await host.beats();
  assert.equal(await world.alarmStep(), false);
  await world.tick(1);
  assert.ok(await world.alarmStep());
  assert.equal((await host.next("TurnOffer")).sessionId, waiting.sessionId);
});

test("a throwing resend records its failure and leaves the next resend and pack cleanup armed", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  host.quiet();
  const released = await world.startSession({ prompt: "release cleanup work", tags: [] });
  const done = host.takeOffer();
  await host.claims(done);
  await host.finishes(done);
  const orphan = `${TENANT_ID}/packs/${"b".repeat(64)}`;
  await world.store.put(orphan, "orphan pack");
  await world.tick(HOUR);
  await host.beats();
  assert.ok((await world.fetch(world.owner, "POST", `/v1/sessions/${released.sessionId}/archive`)).ok);

  const reset = Date.now() + MINUTE;
  const turns: TurnOffer[] = [];
  for (const prompt of ["fail during the resend", "resend after the fault"]) {
    const { sessionId } = await world.startSession({ prompt, tags: [] });
    const turn = host.takeOffer();
    await host.claims(turn);
    await planLimit(host, turn, reset);
    await host.answersSnapshot(sessionId);
    turns.push(turn);
  }
  const [first, second] = turns;
  assert.ok(first && second);
  const head = t.mock.method(world.releases, "head", async () => {
    throw new Error("release lookup failed");
  });
  await world.tick(reset - Date.now());
  await assert.rejects(world.alarmStep(), /release lookup failed/);
  head.mock.restore();

  const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=TurnFailed");
  const { events } = z.object({ events: TurnFailedEventSchema.array() }).parse(await listed.json());
  assert.deepEqual(
    events
      .filter((event) => event.turnId === first.turnId)
      .map((event) => ({ reason: event.reason, detail: event.detail })),
    [{ reason: "PlanLimitReached", detail: "The five-hour plan limit was reached" }],
  );
  const failed = await failure(world, first.turnId);
  assert.equal(failed.reason, "PlanLimitReached");
  assert.equal(failed.detail, "the resend failed: release lookup failed");
  assert.equal(failed.resendAt, undefined);

  assert.ok(await world.alarmStep());
  assert.equal((await host.next("TurnOffer")).sessionId, second.sessionId);
  assert.notEqual(await world.store.head(orphan), null);
  await world.tick(9 * MINUTE);
  assert.ok(await world.alarmStep());
  for (let steps = 0; await world.alarmStep(); steps += 1) assert.ok(steps < 10);
  assert.equal(await world.store.head(orphan), null);
});

test("refused resends record each refusal once with the caller that started or sent the turn", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  const caller = { kind: "Turn", sessionId: session.sessionId, turnId: first.turnId };
  await world.call("sendTurn", {
    tenantId: TENANT_ID,
    sessionId: session.sessionId,
    send: { prompt: "continue work" },
    caller,
    hosts: await world.hostRecords(),
    now: Date.now(),
  });
  const next = host.takeOffer();
  await host.claims(next);
  const reset = Date.now() + MINUTE;
  await planLimit(host, next, reset);
  await host.answersSnapshot(session.sessionId);

  await world.call("startSession", {
    tenantId: TENANT_ID,
    input: {
      principalId: PRINCIPAL_ID,
      startedBy: caller,
      hosts: await world.hostRecords(),
      harness: session.harness,
      harnessVersion: session.harnessVersion,
      endpoint: "https://api.scenario.test",
      start: {
        personaId: session.personaId,
        repository: session.repository,
        model: session.model,
        prompt: "start crew work",
      },
    },
    now: Date.now(),
  });
  const started = host.takeOffer();
  await host.claims(started);
  await planLimit(host, started, reset);
  await host.answersSnapshot(started.sessionId);

  const { secretSetId } = PersonaSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/personas/${session.personaId}`)).json(),
  );
  await world.call("setSecretMember", {
    tenantId: TENANT_ID,
    caller: { kind: "Person", principalId: PRINCIPAL_ID },
    secretSetId,
    member: {
      kind: "SubscriptionToken",
      name: "ANTHROPIC_API_KEY",
      provider: "Anthropic",
      expiresAt: new Date(reset).toISOString(),
      value: "expired-token",
    },
    githubUser: null,
    now: Date.now(),
  });
  await world.tick(reset - Date.now());
  assert.ok(await world.alarmStep());
  assert.equal(await world.alarmStep(), false);
  assert.equal(host.received("TurnOffer").length, 0);
  assert.equal((await failure(world, next.turnId)).resendAt, undefined);
  assert.equal((await failure(world, started.turnId)).resendAt, undefined);
  const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=StartRefused");
  const { events } = z.object({ events: StartRefusedEventSchema.array() }).parse(await listed.json());
  assert.deepEqual(
    events.map((event) => ({ operation: event.operation, code: event.refusal.code, caller: event.caller })),
    [
      { operation: "Send", code: "CredentialExpired", caller },
      { operation: "Send", code: "CredentialExpired", caller },
    ],
  );
});
