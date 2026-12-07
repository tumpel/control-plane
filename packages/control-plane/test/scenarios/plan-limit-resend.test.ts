import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelProtocol, PersonaSchema, StartRefusedEventSchema, TurnFailureSchema } from "@tumpel/schemas";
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

test("a plan limit resends the same prompt and model at the reset after a Tenant restart", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", {
    protocolVersion: ChannelProtocol.Version,
    channelProtocolOldest: ChannelProtocol.Version,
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

for (const action of ["stop", "archive", "delete", "send"] as const) {
  test(`${action} cancels the pending plan-limit resend`, async (t) => {
    const world = await World.open({ limits: UNMETERED });
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });
    host.quiet();
    const { sessionId } = await world.startSession({ prompt: "waiting for a reset", tags: [] });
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
    assert.equal(await world.alarmStep(), false);
    assert.equal(host.received("TurnOffer").length, 0);
  });
}

test("pack cleanup runs at its own delay while a plan-limit resend waits for its reset", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });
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

test("refused resends record each refusal once with the caller that started or sent the turn", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });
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
  await world.call("removeSecretMember", {
    tenantId: TENANT_ID,
    secretSetId,
    name: "ANTHROPIC_API_KEY",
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
      { operation: "Send", code: "NoCredential", caller },
      { operation: "Send", code: "NoCredential", caller },
    ],
  );
});
