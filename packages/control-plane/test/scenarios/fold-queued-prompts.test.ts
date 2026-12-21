import assert from "node:assert/strict";
import { test } from "node:test";
import { EventPageSchema, ProblemSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const foldedDetail = (head: string): string =>
  `This prompt was folded into turn ${head}, which runs it with the prompts queued beside it. Read turn ${head} for the outcome.`;

test("a person send and two deliveries queued behind a running turn run as one turn, and the head settles both deliveries", async (t) => {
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
  const review = await world.subscribe(foreman, {
    prompt: "review the step",
    goal: "the epic is reviewed",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await world.passes(1);
  const person = await world.sendTurn(foreman.sessionId, "also bump the version");
  await world.passes(1);
  await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = host.takeOffer();
  await host.claims(crewTurn);
  await host.finishes(crewTurn);
  assert.equal(host.holds("TurnOffer"), false);

  await host.finishes(foremanTurn);
  const head = host.takeOffer();
  assert.deepEqual([head.sessionId, head.turnId], [foreman.sessionId, person.turnId]);
  assert.match(
    head.prompt,
    new RegExp(`^Prompt from a send, turn ${person.turnId}:\\nalso bump the version\\n\\n---\\n\\n`),
  );
  const deliveries = [subscription, review].map(({ subscriptionId, prompt }) => {
    const turnId = new RegExp(
      `Prompt from the events of subscription ${subscriptionId}, turn ([^:]+):\\n${prompt}\\n`,
    ).exec(head.prompt)?.[1];
    if (turnId === undefined) throw new Error(`the offer folds the delivery of ${subscriptionId}: ${head.prompt}`);
    const lastEventId = Number(
      world.tenantSql().exec("SELECT last_event_id FROM subscription_turns WHERE turn_id = ?", turnId).one()
        .last_event_id,
    );
    return { subscriptionId, turnId, lastEventId };
  });
  assert.equal([...head.prompt.matchAll(new RegExp(`"turnId":"${crewTurn.turnId}"`, "g"))].length, 2);
  assert.equal(host.holds("TurnOffer"), false);
  for (const { turnId } of deliveries) {
    const folded = await world.turn(turnId);
    assert.deepEqual(folded.state === "Failed" ? [folded.reason, folded.detail] : [folded.state], [
      "Cancelled",
      foldedDetail(person.turnId),
    ]);
  }

  const start = EventPageSchema.parse(await (await world.fetch(world.owner, "GET", "/v1/events")).json()).lastEventId;
  await host.claims(head);
  await host.finishes(head);
  const ended = [];
  for (let after = start; ; ) {
    const listed = await world.fetch(
      world.owner,
      "GET",
      `/v1/events?afterEventId=${after}&event=TurnCompleted&event=TurnFailed&event=SessionIdle`,
    );
    assert.equal(listed.status, 200);
    const page = EventPageSchema.parse(await listed.json());
    if (page.events.length === 0) break;
    ended.push(...page.events.map((event) => [event.event, "turnId" in event ? event.turnId : null]));
    after = page.lastEventId;
  }
  assert.deepEqual(ended, [
    ["TurnCompleted", person.turnId],
    ["SessionIdle", person.turnId],
  ]);
  for (const { subscriptionId, lastEventId } of deliveries) {
    const cursor = world
      .tenantSql()
      .exec("SELECT cursor_event_id FROM subscriptions WHERE subscription_id = ?", subscriptionId)
      .one().cursor_event_id;
    assert.equal(Number(cursor), lastEventId);
  }
  const session = await world.session(foreman.sessionId);
  assert.deepEqual([session.state, session.lastTurn.turnId], ["Idle", person.turnId]);
  assert.equal(host.holds("TurnOffer"), false, "the delivered event is not delivered again");
});

test("a folded head re-offered after NotClaimed and a handover carries the identical prompt, and a revoke before its claim requeues it with the same prompt onto another host, where it runs", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const updating = await world.hostOnline("updating");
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
  const head = updating.takeOffer();
  assert.equal(head.turnId, person.turnId);
  const delivery = new RegExp(
    `Prompt from the events of subscription ${subscription.subscriptionId}, turn ([^:]+):`,
  ).exec(head.prompt)?.[1];
  if (delivery === undefined) throw new Error(`the offer folds the delivery: ${head.prompt}`);

  await updating.says({
    type: "TurnFailed",
    turnId: person.turnId,
    reason: "NotClaimed",
    detail: "the claim reply never arrived",
    failedAt: new Date().toISOString(),
  });
  const again = updating.takeOffer();
  assert.deepEqual([again.turnId, again.prompt], [person.turnId, head.prompt]);

  const replacement = await world.hostOnline("replacement");
  await updating.says({
    type: "TurnFailed",
    turnId: person.turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });
  const handedOver = replacement.takeOffer();
  assert.deepEqual([handedOver.turnId, handedOver.prompt], [person.turnId, head.prompt]);

  const before = world.events(world.owner).length;
  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${replacement.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200);
  await world.settle();
  const ended = world.events(world.owner).slice(before);
  assert.ok(ended.includes("SessionStopped"));
  assert.ok(!ended.includes("SessionIdle"));

  const requeued = updating.takeOffer();
  assert.deepEqual([requeued.turnId, requeued.prompt], [person.turnId, head.prompt]);
  assert.notEqual(requeued.boxId, handedOver.boxId);
  await updating.claims(requeued);
  assert.equal((await world.turn(person.turnId)).state, "Running");
  assert.equal(updating.holds("TurnOffer"), false);
  assert.equal([...requeued.prompt.matchAll(/"event":"TurnCompleted"/g)].length, 1);
});

test("a person's archive ends the subscription but keeps a requeued person turn carrying a folded delivery, and room runs it once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the epic", "Auto");
  const subscription = await world.subscribe(foreman.session, {
    prompt: "hand out the next step",
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  const person = await world.sendTurn(foreman.session.sessionId, "also bump the version");
  await world.passes(1);
  const crew = await startBox(world, host, personaId, "build part one", "Auto", ["crew:epic"]);
  await host.finishes(crew.offer);
  await host.finishes(foreman.offer);
  const head = host.takeOffer();
  assert.equal(head.turnId, person.turnId);
  const delivery = new RegExp(
    `Prompt from the events of subscription ${subscription.subscriptionId}, turn ([^:]+):`,
  ).exec(head.prompt)?.[1];
  if (delivery === undefined) throw new Error(`the offer folds the delivery: ${head.prompt}`);
  assert.equal([...head.prompt.matchAll(new RegExp(`"turnId":"${crew.offer.turnId}"`, "g"))].length, 1);

  const other = await world.hostOnline("host-2");
  await other.reports({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await host.reports({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await host.says({
    type: "TurnFailed",
    turnId: person.turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });
  assert.equal((await world.session(foreman.session.sessionId)).state, "Stopped");
  assert.equal((await world.turn(person.turnId)).state, "Offered");
  assert.equal(other.holds("TurnOffer"), false);

  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${foreman.session.sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.equal((await world.session(foreman.session.sessionId)).state, "Archived");
  assert.equal((await world.turn(person.turnId)).state, "Offered");
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Ended");

  await other.reports({ memoryHeldMib: 0 });
  const restored = other.takeOffer();
  assert.equal(restored.turnId, person.turnId);
  assert.equal(restored.prompt, head.prompt);
  await other.claims(restored);
  await other.finishes(restored);
  assert.equal((await world.turn(person.turnId)).state, "Completed");
  assert.ok((await world.subscription(subscription.subscriptionId)).cursorEventId > subscription.cursorEventId);
  await other.beats();
  assert.equal(other.holds("TurnOffer"), false);
  assert.equal([...restored.prompt.matchAll(new RegExp(`"turnId":"${crew.offer.turnId}"`, "g"))].length, 1);
});

test("a waiting send is cancelled before the fold, and refused TurnNotWaiting after it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "busy", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  const cancelled = await world.sendTurn(session.sessionId, "never mind");
  const head = await world.sendTurn(session.sessionId, "next");
  const folded = await world.sendTurn(session.sessionId, "and this");

  const cancel = await world.fetch(world.owner, "POST", `/v1/turns/${cancelled.turnId}/cancel`);
  assert.equal(cancel.status, 200, await cancel.clone().text());
  await host.finishes(first);
  const offer = host.takeOffer();
  assert.equal(offer.turnId, head.turnId);
  assert.equal(
    offer.prompt,
    `Prompt from a send, turn ${head.turnId}:\nnext\n\n---\n\nPrompt from a send, turn ${folded.turnId}:\nand this`,
  );

  const refused = await world.fetch(world.owner, "POST", `/v1/turns/${folded.turnId}/cancel`);
  assert.equal(refused.status, 409);
  assert.equal(ProblemSchema.parse(await refused.json()).code, "TurnNotWaiting");
});

test("a goal head near the limit folds the short send before an oversized delivery and stops there, and the backlog goes out in two batches with no event twice", async (t) => {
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
    prompt: `${"p".repeat(96_000)}\nhand out the next step`,
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  const person = await world.sendTurn(foreman.sessionId, "x".repeat(3_700), "the release is out");
  await world.passes(1);
  const before = await world.sendTurn(foreman.sessionId, "short before");
  await world.passes(1);
  const crew = await world.startSession({ prompt: "build part 0", tags: ["crew:epic"] });
  for (let part = 1; part <= 30; part += 1) {
    const offer = host.takeOffer();
    await host.claims(offer);
    await host.finishes(offer);
    if (part < 30) await world.sendTurn(crew.sessionId, `build part ${part}`);
  }
  await world.passes(1);
  const after = await world.sendTurn(foreman.sessionId, "short after");

  await host.finishes(foremanTurn);
  const goalTurn = host.takeOffer();
  assert.equal(goalTurn.turnId, person.turnId);
  assert.match(goalTurn.prompt, new RegExp(`Prompt from a send, turn ${before.turnId}:\\nshort before\\n`));
  assert.doesNotMatch(goalTurn.prompt, /Prompt from the events|short after/);
  assert.equal((await world.turn(after.turnId)).state, "Offered");
  await host.claims(goalTurn);
  await host.finishes(goalTurn);

  const eventIds = (prompt: string): number[] =>
    [...prompt.matchAll(/"eventId":(\d+)/g)].map((match) => Number(match[1]));
  const firstBatch = host.takeOffer();
  assert.doesNotMatch(firstBatch.prompt, /short after/);
  const first = eventIds(firstBatch.prompt);
  assert.equal(new Set(first).size, first.length, "no event twice in one turn");
  await host.claims(firstBatch);
  await host.finishes(firstBatch);
  const secondBatch = host.takeOffer();
  assert.equal(secondBatch.turnId, after.turnId);
  assert.match(secondBatch.prompt, new RegExp(`Prompt from a send, turn ${after.turnId}:\\nshort after\\n`));
  const second = eventIds(secondBatch.prompt);
  assert.ok(second.length > 0);
  assert.ok(Math.min(...second) > Math.max(...first), "the second batch starts after the first");
  assert.equal(first.length + second.length, 30);
});

test("a subscription deleted while its delivery rides an unclaimed head leaves the batch in the handed-over prompt, and the head completes", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const updating = await world.hostOnline("updating");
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
  await world.passes(1);
  const person = await world.sendTurn(foreman.sessionId, "also bump the version");
  await world.passes(1);
  await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = updating.takeOffer();
  await updating.claims(crewTurn);
  await updating.finishes(crewTurn);
  await updating.finishes(foremanTurn);
  const head = updating.takeOffer();
  assert.equal(head.turnId, person.turnId);
  const delivery = new RegExp(
    `Prompt from the events of subscription ${subscription.subscriptionId}, turn ([^:]+):`,
  ).exec(head.prompt)?.[1];
  if (delivery === undefined) throw new Error(`the offer folds the delivery: ${head.prompt}`);
  const batch = (await world.turn(delivery)).prompt;

  const deleted = await world.fetch(world.owner, "DELETE", `/v1/subscriptions/${subscription.subscriptionId}`);
  assert.equal(deleted.status, 204, await deleted.clone().text());
  const replacement = await world.hostOnline("replacement");
  await updating.says({
    type: "TurnFailed",
    turnId: person.turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });
  const handedOver = replacement.takeOffer();
  assert.equal(handedOver.turnId, person.turnId);
  assert.ok(handedOver.prompt.includes(`, turn ${delivery}:\n${batch}`), handedOver.prompt);
  await replacement.claims(handedOver);
  const lineSeq =
    Number(
      world.tenantSql().exec("SELECT last_line_seq FROM sessions WHERE session_id = ?", handedOver.sessionId).one()
        .last_line_seq,
    ) + 1;
  await replacement.writes(handedOver.turnId, lineSeq, ['{"type":"result","subtype":"success","is_error":false}']);
  await replacement.says({
    type: "TurnComplete",
    turnId: handedOver.turnId,
    lastLineSeq: lineSeq,
    completedAt: new Date().toISOString(),
  });
  await replacement.answersSnapshot(handedOver.sessionId);
  assert.equal((await world.turn(person.turnId)).state, "Completed");
});
