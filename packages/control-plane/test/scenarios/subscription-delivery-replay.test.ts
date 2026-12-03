import assert from "node:assert/strict";
import { test } from "node:test";
import { SubscriptionSchema, TenantEventSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

test("a failed delivery keeps its events for the next delivery and a resume, and a completed one does not repeat them", async (t) => {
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
  assert.equal(crewTurn.sessionId, crew.sessionId);
  await host.claims(crewTurn);
  await host.finishes(crewTurn);

  const delivered = (prompt: string): string[] =>
    TenantEventSchema.array()
      .parse(
        prompt
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line)),
      )
      .map((event) => `${event.event} ${event.eventId}`);
  const fails = (turnId: string) =>
    host.says({
      type: "TurnFailed",
      turnId,
      reason: "HarnessReportedError",
      detail: "the harness exited",
      failedAt: new Date(Date.now()).toISOString(),
    });

  const first = host.takeOffer();
  assert.equal(first.sessionId, foreman.sessionId);
  const batch = delivered(first.prompt);
  assert.equal(batch.length, 1);
  await host.claims(first);
  await fails(first.turnId);

  const retried = host.takeOffer();
  assert.equal(retried.sessionId, foreman.sessionId);
  assert.deepEqual(delivered(retried.prompt), batch);
  await host.claims(retried);
  const path = `/v1/subscriptions/${subscription.subscriptionId}`;
  const paused = await world.fetch(world.owner, "POST", `${path}/pause`, JSON.stringify({ message: "hold on" }));
  assert.equal(paused.status, 200);
  await fails(retried.turnId);
  await host.answersSnapshot(foreman.sessionId);
  assert.equal(host.holds("TurnOffer"), false);

  const resumed = await world.fetch(world.owner, "POST", `${path}/resume`);
  assert.equal(resumed.status, 200);
  assert.equal(SubscriptionSchema.parse(await resumed.json()).state, "Active");
  const replayed = host.takeOffer();
  assert.equal(replayed.sessionId, foreman.sessionId);
  assert.deepEqual(delivered(replayed.prompt), batch);
  await host.claims(replayed);
  await host.finishes(replayed);
  assert.equal(host.holds("TurnOffer"), false);

  await world.sendTurn(crew.sessionId, "build part two");
  const nextCrewTurn = host.takeOffer();
  assert.equal(nextCrewTurn.sessionId, crew.sessionId);
  await host.claims(nextCrewTurn);
  await host.finishes(nextCrewTurn);
  const next = host.takeOffer();
  assert.equal(next.sessionId, foreman.sessionId);
  const nextBatch = delivered(next.prompt);
  assert.equal(nextBatch.length, 1);
  assert.notDeepEqual(nextBatch, batch);
});
