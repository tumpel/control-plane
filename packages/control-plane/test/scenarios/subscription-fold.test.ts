import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { TENANT_ID, World } from "./harness/world.ts";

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

for (const action of ["pauseSubscription", "deleteSubscription"] as const) {
  test(`${action} while a delivery is folded into an unclaimed offer cancels the delivery when a handover releases it, before the replacement goes out`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const updating = await world.hostOnline("host-1");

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
    const foremanTurn = updating.takeOffer();
    await updating.claims(foremanTurn);
    const person = await world.sendTurn(foreman.sessionId, "also bump the version");
    await world.passes(1);
    await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
    const crewTurn = updating.takeOffer();
    await updating.claims(crewTurn);
    await updating.finishes(crewTurn);
    await updating.finishes(foremanTurn);

    const folded = updating.takeOffer();
    assert.equal(folded.turnId, person.turnId);
    const delivery = new RegExp(
      `Prompt from the events of subscription ${subscription.subscriptionId}, turn ([^:]+):`,
    ).exec(folded.prompt)?.[1];
    if (delivery === undefined) throw new Error("the offer folds the delivery");

    await world.call(action, {
      tenantId: TENANT_ID,
      subscriptionId: subscription.subscriptionId,
      ...(action === "pauseSubscription" ? { message: "hold the epic" } : {}),
      now: Date.now(),
    });
    assert.equal((await world.turn(delivery)).state, "Offered", "the delivery still rides the unclaimed offer");

    const replacement = await world.online(world.owner, "replacement");
    await updating.says({
      type: "TurnFailed",
      turnId: person.turnId,
      reason: "HostUpdating",
      detail: "the supervisor is updating",
      failedAt: new Date().toISOString(),
    });
    const moved = replacement.takeOffer();
    assert.deepEqual([moved.turnId, moved.prompt], [person.turnId, "also bump the version"]);
    const cancelled = await world.turn(delivery);
    assert.deepEqual(
      [cancelled.state, cancelled.state === "Failed" ? cancelled.reason : null],
      ["Failed", "Cancelled"],
    );
  });
}

test("a delivery claimed in a fold, then paused and cancelled when the host reports the claim unanswered, is delivered again on resume", async (t) => {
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
  await host.finishes(foremanTurn);
  const folded = host.takeOffer();
  assert.equal(folded.turnId, person.turnId);
  assert.match(folded.prompt, new RegExp(`"turnId":"${crewTurn.turnId}"`));

  await host.claims(folded);
  await world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "hold the epic",
    now: Date.now(),
  });
  await host.says({
    type: "TurnFailed",
    turnId: person.turnId,
    reason: "NotClaimed",
    detail: "the claim reply never arrived",
    failedAt: new Date().toISOString(),
  });
  const again = host.takeOffer();
  assert.deepEqual([again.turnId, again.prompt], [person.turnId, "also bump the version"]);

  await world.call("resumeSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    now: Date.now(),
  });
  await host.claims(again);
  await host.finishes(again);
  const redelivered = host.takeOffer();
  assert.equal(redelivered.sessionId, foreman.sessionId);
  assert.match(redelivered.prompt, new RegExp(`"turnId":"${crewTurn.turnId}"`));
});

test("a paused delivery cancelled when the replacement host is revoked before its claim leaves the unused box unborn, so the surviving prompt runs on a healthy host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const full = await world.online(world.owner, "full", {
    usage: { ...DEFAULT_USAGE, memoryBudgetMib: BoxMemoryLimit.DefaultMib },
  });
  await world.startSession({ prompt: "idle box", tags: [] });
  const idle = full.takeOffer();
  await full.claims(idle);
  await full.finishes(idle);

  const updating = await world.online(world.owner, "updating");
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
  const foremanTurn = updating.takeOffer();
  await updating.claims(foremanTurn);
  const person = await world.sendTurn(foreman.sessionId, "also bump the version");
  await world.passes(1);
  await updating.finishes(foremanTurn);
  assert.equal(updating.takeOffer().turnId, person.turnId);

  await updating.says({
    type: "TurnFailed",
    turnId: person.turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });
  assert.deepEqual(full.take("BoxTeardown"), { type: "BoxTeardown", sessionId: idle.sessionId, boxId: idle.boxId });
  await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = updating.takeOffer();
  await updating.claims(crewTurn);
  await updating.finishes(crewTurn);
  await world.passes(1);
  const survivor = await world.sendTurn(foreman.sessionId, "and tag the release");

  await full.dropsIdleBox(idle);
  const folded = full.takeOffer();
  assert.equal(folded.turnId, person.turnId);
  const delivery = new RegExp(
    `Prompt from the events of subscription ${subscription.subscriptionId}, turn ([^:]+):`,
  ).exec(folded.prompt)?.[1];
  if (delivery === undefined) throw new Error("the offer folds the delivery");
  assert.match(folded.prompt, new RegExp(`turn ${survivor.turnId}:\\nand tag the release$`));

  await world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "hold the epic",
    now: Date.now(),
  });
  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${full.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200);

  const cancelled = await world.turn(delivery);
  assert.deepEqual([cancelled.state, cancelled.state === "Failed" ? cancelled.reason : null], ["Failed", "Cancelled"]);
  const rerun = updating.takeOffer();
  assert.deepEqual([rerun.turnId, rerun.prompt], [survivor.turnId, "and tag the release"]);
});

test("a delivery paused while its claimed fold runs ends with the fold, and resume does not deliver its event again", async (t) => {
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
  await host.finishes(foremanTurn);
  const folded = host.takeOffer();
  const delivery = new RegExp(
    `Prompt from the events of subscription ${subscription.subscriptionId}, turn ([^:]+):`,
  ).exec(folded.prompt)?.[1];
  if (delivery === undefined) throw new Error("the offer folds the delivery");

  await host.claims(folded);
  await world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "hold the epic",
    now: Date.now(),
  });
  await host.finishes(folded);
  assert.equal((await world.turn(person.turnId)).state, "Completed");
  assert.equal((await world.turn(delivery)).state, "Completed");

  await world.call("resumeSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    now: Date.now(),
  });
  assert.equal(host.holds("TurnOffer"), false, "the event already ran in the fold");
});
