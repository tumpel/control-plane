import assert from "node:assert/strict";
import { test } from "node:test";
import { SubscriptionSchema, TenantEventSchema } from "@tumpel/schemas";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

test("a failed delivery keeps its batch for the retry and a resume, and later events wait for the next batch", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  const foreman = await world.startSession({ prompt: "plan the epic", tags: ["role:foreman"] });
  const enabled = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${foreman.personaId}`,
    JSON.stringify({ tumpelMcp: true }),
  );
  assert.equal(enabled.status, 200);
  const subscription = await world.subscribe(foreman, {
    prompt: "hand out the next step of the epic",
    goal: "the epic is merged",
    events: ["StartRefused"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);

  const refuse = async (): Promise<number> => {
    assert.deepEqual(
      await world.call("recordStartRefusal", {
        tenantId: TENANT_ID,
        refusal: { code: "ModelUnsupported", detail: "The model is unavailable." },
        caller: { kind: "Person", principalId: PRINCIPAL_ID },
        personaId: foreman.personaId,
        model: "opus",
        requestedTags: ["crew:epic"],
        now: Date.now(),
      }),
      { kind: "Recorded" },
    );
    return Number(world.tenantSql().exec("SELECT MAX(event_id) AS id FROM events").one().id);
  };
  const delivered = (prompt: string): number[] =>
    TenantEventSchema.array()
      .parse(
        prompt
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line)),
      )
      .map((event) => event.eventId);
  const fails = (turnId: string) =>
    host.says({
      type: "TurnFailed",
      turnId,
      reason: "HarnessReportedError",
      detail: "the harness exited",
      failedAt: new Date(Date.now()).toISOString(),
    });
  const path = `/v1/subscriptions/${subscription.subscriptionId}`;
  const pause = async (): Promise<void> => {
    const paused = await world.fetch(world.owner, "POST", `${path}/pause`, JSON.stringify({ message: "hold on" }));
    assert.equal(paused.status, 200);
  };
  const resume = async (): Promise<void> => {
    const resumed = await world.fetch(world.owner, "POST", `${path}/resume`);
    assert.equal(resumed.status, 200);
    assert.equal(SubscriptionSchema.parse(await resumed.json()).state, "Active");
  };

  const first = await refuse();
  const failed = host.takeOffer();
  assert.equal(failed.sessionId, foreman.sessionId);
  assert.deepEqual(delivered(failed.prompt), [first]);
  await host.claims(failed);
  const later = await refuse();
  await fails(failed.turnId);

  const retried = host.takeOffer();
  assert.equal(retried.sessionId, foreman.sessionId);
  assert.equal(retried.prompt, failed.prompt);
  await host.claims(retried);
  await pause();
  await fails(retried.turnId);
  await world.until("the failed delivery's snapshot request", () => host.holds("SnapshotRequest"), Boolean);
  await host.answersSnapshot(foreman.sessionId);
  assert.equal(host.holds("TurnOffer"), false);

  await resume();
  const replayed = host.takeOffer();
  assert.equal(replayed.prompt, failed.prompt);
  await host.claims(replayed);
  await host.finishes(replayed);

  const next = host.takeOffer();
  assert.deepEqual(delivered(next.prompt), [later]);
  await host.claims(next);
  await pause();
  await resume();
  await host.finishes(next);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.subscription(subscription.subscriptionId)).cursorEventId, later);
});

test("a failed delivery replays its saved prompt after its crew session subscribes on its own", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  const foreman = await world.startSession({ prompt: "plan the epic", tags: ["role:foreman"] });
  const enabled = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${foreman.personaId}`,
    JSON.stringify({ tumpelMcp: true }),
  );
  assert.equal(enabled.status, 200);
  const subscription = await world.subscribe(foreman, {
    prompt: "hand out the next step of the epic",
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);

  const crew = await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = host.takeOffer();
  await host.claims(crewTurn);
  await host.finishes(crewTurn);
  const failed = host.takeOffer();
  assert.equal(failed.sessionId, foreman.sessionId);
  assert.match(failed.prompt, /"event":"TurnCompleted"/);
  await host.claims(failed);
  await world.subscribe(crew, {
    prompt: "run part one on your own",
    goal: "part one is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:part-one"],
  });
  const fails = (turnId: string) =>
    host.says({
      type: "TurnFailed",
      turnId,
      reason: "HarnessReportedError",
      detail: "the harness exited",
      failedAt: new Date(Date.now()).toISOString(),
    });
  await fails(failed.turnId);

  const retried = host.takeOffer();
  assert.equal(retried.prompt, failed.prompt);
  await host.claims(retried);
  const path = `/v1/subscriptions/${subscription.subscriptionId}`;
  const paused = await world.fetch(world.owner, "POST", `${path}/pause`, JSON.stringify({ message: "hold on" }));
  assert.equal(paused.status, 200);
  await fails(retried.turnId);
  assert.equal(host.holds("TurnOffer"), false);

  const resumed = await world.fetch(world.owner, "POST", `${path}/resume`);
  assert.equal(resumed.status, 200);
  const replayed = host.takeOffer();
  assert.equal(replayed.sessionId, foreman.sessionId);
  assert.equal(replayed.prompt, failed.prompt);
});
