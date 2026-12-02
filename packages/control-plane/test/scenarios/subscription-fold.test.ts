import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./harness/world.ts";

test("a person send and a crew event queued behind a running foreman turn run as one turn in queue order, and the subscription moves past the event", async (t) => {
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
    prompt: "hand out the next step",
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);

  const person = await world.sendTurn(foreman.sessionId, "also bump the version");
  await world.passes(1);
  await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = host.takeOffer();
  await host.claims(crewTurn);
  await host.finishes(crewTurn);
  assert.equal(host.holds("TurnOffer"), false);

  await host.finishes(foremanTurn);
  const folded = host.takeOffer();
  assert.deepEqual([folded.sessionId, folded.turnId], [foreman.sessionId, person.turnId]);
  assert.match(
    folded.prompt,
    new RegExp(
      `^Prompt from a send, turn ${person.turnId}:\\nalso bump the version\\n\\n---\\n\\nPrompt from the events of subscription ${subscription.subscriptionId}, turn [^:]+:\\nhand out the next step\\n`,
    ),
  );
  assert.match(folded.prompt, /"event":"TurnCompleted"/);
  assert.equal(host.holds("TurnOffer"), false);

  await host.claims(folded);
  await host.finishes(folded);
  assert.equal((await world.turn(person.turnId)).state, "Completed");
  assert.equal((await world.session(foreman.sessionId)).state, "Idle");
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Active");
  assert.equal(host.holds("TurnOffer"), false, "the delivered event is not delivered again");
});

test("a delivery that does not fit beside a long goal turn stays uncomposed, and its backlog goes out in two batches with no event twice", async (t) => {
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
  await world.subscribe(foreman, {
    prompt: "hand out the next step",
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  const person = await world.sendTurn(foreman.sessionId, "x".repeat(3_850), "the release is out");
  await world.passes(1);

  const crew = await world.startSession({ prompt: "build part 0", tags: ["crew:epic"] });
  for (let part = 1; part <= 30; part += 1) {
    const offer = host.takeOffer();
    await host.claims(offer);
    await host.finishes(offer);
    if (part < 30) await world.sendTurn(crew.sessionId, `build part ${part}`);
  }

  await host.finishes(foremanTurn);
  const goalTurn = host.takeOffer();
  assert.equal(goalTurn.turnId, person.turnId);
  assert.doesNotMatch(goalTurn.prompt, /Prompt from/);
  await host.claims(goalTurn);
  await host.finishes(goalTurn);

  const eventIds = (prompt: string): number[] =>
    [...prompt.matchAll(/"eventId":(\d+)/g)].map((match) => Number(match[1]));
  const firstBatch = host.takeOffer();
  assert.doesNotMatch(firstBatch.prompt, /Prompt from/);
  const first = eventIds(firstBatch.prompt);
  assert.equal(new Set(first).size, first.length, "no event twice in one turn");
  await host.claims(firstBatch);
  await host.finishes(firstBatch);

  const secondBatch = host.takeOffer();
  const second = eventIds(secondBatch.prompt);
  assert.ok(second.length > 0);
  assert.ok(Math.min(...second) > Math.max(...first), "the second batch starts after the first");
  assert.equal(first.length + second.length, 30);
});
