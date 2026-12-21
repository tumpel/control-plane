import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, StartRefusedEventSchema, TurnFailedEventSchema, TurnFailureSchema } from "@tumpel/schemas";
import { z } from "zod";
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

test("a resend restores the session after the host drops its box", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  const { sessionId } = await world.startSession({ prompt: "finish after the reset", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  const reset = Date.now() + MINUTE;
  await planLimit(host, first, reset);
  await host.answersSnapshot(sessionId);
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
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  const { sessionId } = await world.startSession({ prompt: "restore with a release", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  const reset = Date.now() + MINUTE;
  await planLimit(host, first, reset);
  await host.answersSnapshot(sessionId);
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
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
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

for (const [action, boxRetention] of [
  ["stop", "Auto"],
  ["archive", "Auto"],
  ["delete", "Auto"],
  ["send", "Auto"],
] as const) {
  test(`${action} cancels the pending plan-limit resend with box retention ${boxRetention}`, async (t) => {
    const world = await World.open({ limits: UNMETERED });
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { oversubscribed: true });
    host.quiet();
    const { sessionId } = await world.startSession({ prompt: "waiting for a reset", tags: [], boxRetention });
    const first = host.takeOffer();
    await host.claims(first);
    const reset = Date.now() + HOUR;
    await planLimit(host, first, reset);
    await host.answersSnapshot(sessionId);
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
  });
}

test("a throwing resend records its failure and leaves the next resend armed", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();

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
});

test("refused resends record each refusal once with the caller that started or sent the turn", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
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
