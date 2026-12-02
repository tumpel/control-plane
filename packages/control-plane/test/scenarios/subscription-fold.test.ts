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
