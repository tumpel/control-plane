import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { ProblemSchema, SessionSchema, TriggerSchema, TurnSchema } from "@tumpel/schemas";
import { newId } from "../../src/id.ts";
import { transcriptPrefix } from "../../src/transcript.ts";
import { INSTALLATION_ID, installApp } from "./harness/github.ts";
import { request } from "./harness/server.ts";
import { type Host, SETTINGS, TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";
import { statusTrigger } from "./trigger-fixtures.ts";

const WEBHOOK_SECRET = "sessions-webhook-secret";
const GRACE_MS = SETTINGS.heartbeatDeadlineSeconds * 1000;
const HEAD = "9c3a210";

const deliverStatus = (world: World, state: string, deliveryId = newId()): Promise<Response> => {
  const body = JSON.stringify({
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "acme/app", html_url: "https://github.com/acme/app" },
    context: "agent-review",
    state,
    sha: HEAD,
  });
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  return world.request("/github/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "status",
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body,
  });
};

const suspendSession = async (host: Host, offer: { sessionId: string; boxId: string }): Promise<void> => {
  await host.says({ type: "BoxSuspended", sessionId: offer.sessionId, boxId: offer.boxId, diskBytes: 4_294_967_296 });
};

test("Turns_send wakes a Suspended session on the host holding its retained disk without touching object storage", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host1 = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "initial work", tags: [] });
  const first = await host1.next("TurnOffer");
  await host1.claims(first);
  await host1.finishes(first);
  assert.equal((await world.session(session.sessionId)).state, "Idle");

  const host2 = await world.hostOnline("host-2");
  await suspendSession(host1, first);
  const suspended = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`);
  assert.equal(suspended.status, 200);
  assert.equal(SessionSchema.parse(await suspended.json()).state, "Suspended");

  const getSpy = t.mock.method(world.store, "get");
  const headSpy = t.mock.method(world.store, "head");
  const listSpy = t.mock.method(world.store, "list");
  const deleteSpy = t.mock.method(world.store, "delete");

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "resume from retained disk" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const turn = TurnSchema.parse(await sent.json());
  assert.equal(turn.state, "Offered");
  assert.equal(getSpy.mock.callCount(), 0);
  assert.equal(headSpy.mock.callCount(), 0);
  assert.equal(listSpy.mock.callCount(), 0);
  assert.equal(deleteSpy.mock.callCount(), 0);

  const woken = await host1.next("TurnOffer");
  assert.equal(woken.sessionId, session.sessionId);
  assert.equal(woken.turnId, turn.turnId);
  assert.notEqual(woken.boxId, first.boxId);
  assert.equal(woken.prompt, "resume from retained disk");
  assert.equal(woken.lastLineSeq, 1);
  assert.equal(woken.snapshots.length, 1);
  assert.equal(host1.holds("BoxDiscard"), false);
  assert.equal(host2.holds("TurnOffer"), false);

  await host1.claims(woken);
  await host1.finishes(woken);
  assert.equal((await world.turn(turn.turnId)).state, "Completed");
  assert.equal((await world.session(session.sessionId)).state, "Idle");
  const transcript = await world.transcript(session.sessionId, { after: 0, limit: 10 });
  assert.deepEqual(
    transcript.lines.map((line) => [line.lineSeq, line.turnId]),
    [
      [1, first.turnId],
      [2, woken.turnId],
    ],
  );
});

test("Turns_send wakes an Archived session on another healthy host with a fresh clone and resolves a reused name", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host1 = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "before archive", tags: ["team:wake"] });
  assert.ok(session.name);
  const first = await host1.next("TurnOffer");
  await host1.claims(first);
  await host1.finishes(first);
  assert.equal((await world.session(session.sessionId)).state, "Idle");

  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.equal(SessionSchema.parse(await archived.json()).state, "Archived");

  const host2 = await world.hostOnline("host-2");
  await host1.closesSocket();
  await world.passes(GRACE_MS);

  const taker = await world.startSession({ prompt: "take the freed name", tags: [] });
  const takerOffer = await host2.next("TurnOffer");
  await host2.claims(takerOffer);
  world.tenantSql().exec("UPDATE sessions SET name = ? WHERE session_id = ?", session.name, taker.sessionId);

  const getSpy = t.mock.method(world.store, "get");
  const headSpy = t.mock.method(world.store, "head");
  const listSpy = t.mock.method(world.store, "list");
  const deleteSpy = t.mock.method(world.store, "delete");

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "wake with a fresh clone" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const turn = TurnSchema.parse(await sent.json());
  assert.equal(turn.state, "Offered");
  assert.equal(getSpy.mock.callCount(), 0);
  assert.equal(headSpy.mock.callCount(), 0);
  assert.equal(listSpy.mock.callCount(), 0);
  assert.equal(deleteSpy.mock.callCount(), 0);

  const woken = await host2.next("TurnOffer");
  assert.equal(woken.sessionId, session.sessionId);
  assert.equal(woken.turnId, turn.turnId);
  assert.notEqual(woken.boxId, first.boxId);
  assert.equal(woken.prompt, "wake with a fresh clone");
  assert.equal(woken.lastLineSeq, 1);
  assert.deepEqual(woken.snapshots, []);

  await host2.claims(woken);
  await host2.finishes(woken);
  const after = await world.session(session.sessionId);
  assert.equal(after.state, "Idle");
  assert.equal(after.hostId, host2.hostId);
  assert.deepEqual(after.tags, ["team:wake"]);
  assert.notEqual(after.name, session.name);
  assert.equal((await world.turn(turn.turnId)).state, "Completed");
  const transcript = await world.transcript(session.sessionId, { after: 0, limit: 10 });
  assert.deepEqual(
    transcript.lines.map((line) => [line.lineSeq, line.turnId]),
    [
      [1, first.turnId],
      [2, woken.turnId],
    ],
  );
});

test("a subscription wakes a Suspended session on the host holding its retained disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host1 = await world.hostOnline("host-1");
  await mcpPersona(world);

  const foreman = await world.startSession({ prompt: "lead the epic", tags: ["role:foreman"] });
  const subscription = await world.subscribe(foreman, {
    prompt: "review finished crew work",
    goal: "the epic is done",
    events: ["TurnCompleted"],
    crewTags: ["crew:suspended"],
  });
  const first = await host1.next("TurnOffer");
  await host1.claims(first);
  await host1.finishes(first);
  assert.equal((await world.session(foreman.sessionId)).state, "Idle");

  const host2 = await world.hostOnline("host-2");
  const crew = await world.startSession({ prompt: "do crew step", tags: ["crew:suspended"] });
  const crewHost = host2.holds("TurnOffer") ? host2 : host1;
  const crewOffer = await crewHost.next("TurnOffer");
  assert.equal(crewOffer.sessionId, crew.sessionId);
  await crewHost.claims(crewOffer);

  await suspendSession(host1, first);
  assert.equal((await world.session(foreman.sessionId)).state, "Suspended");
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Active");

  await crewHost.finishes(crewOffer);

  const delivery = await host1.next("TurnOffer");
  assert.equal(delivery.sessionId, foreman.sessionId);
  assert.notEqual(delivery.boxId, first.boxId);
  assert.equal(delivery.snapshots.length, 1);
  assert.match(delivery.prompt, new RegExp(`"sessionId":"${crew.sessionId}"`));
  assert.equal(host2.holds("TurnOffer"), false);

  await host1.claims(delivery);
  await host1.finishes(delivery);
  assert.equal((await world.session(foreman.sessionId)).state, "Idle");
  assert.ok((await world.subscription(subscription.subscriptionId)).cursorEventId > subscription.cursorEventId);
});

test("SessionArchived reaches a crew listener while the person's archive ends the source session's own subscription", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const listener = await startBox(world, host, personaId, "listen for archives", "Auto", ["role:listener"]);
  await host.finishes(listener.offer);
  const source = await startBox(world, host, personaId, "archive this source", "Auto", ["crew:archive-events"]);
  await host.finishes(source.offer);
  await world.subscribe(listener.session, {
    prompt: "react to the source archive",
    goal: "the archive is handled",
    events: ["SessionArchived"],
    crewTags: ["crew:archive-events"],
  });
  const sourceSubscription = await world.subscribe(source.session, {
    prompt: "source subscription",
    goal: "the source work is done",
    events: ["TurnCompleted"],
    crewTags: [],
  });

  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${source.session.sessionId}/archive`);

  assert.equal(archived.status, 200, await archived.clone().text());
  assert.equal((await world.subscription(sourceSubscription.subscriptionId)).state, "Ended");
  assert.equal(host.holds("TurnOffer"), true);
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, listener.session.sessionId);
  assert.match(delivery.prompt, /"event":"SessionArchived"/);
  assert.match(delivery.prompt, new RegExp(`"sessionId":"${source.session.sessionId}"`));
  await host.claims(delivery);
  await host.finishes(delivery);
});

test("a person's archive ends the session's Active and Paused subscriptions and deletes its targeted trigger, so a crew turn wakes nothing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  await installApp(world.db, TENANT_ID, "acme");

  const foreman = await world.startSession({ prompt: "lead across archive", tags: ["role:foreman"] });
  const active = await world.subscribe(foreman, {
    prompt: "react to crew completion",
    goal: "every task is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:archived"],
  });
  const paused = await world.subscribe(foreman, {
    prompt: "review paused crew completion",
    goal: "every paused task is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:archived"],
  });
  const pause = await world.fetch(
    world.owner,
    "POST",
    `/v1/subscriptions/${paused.subscriptionId}/pause`,
    JSON.stringify({ message: "Hold this subscription before archive" }),
  );
  assert.equal(pause.status, 200, await pause.clone().text());
  const first = await host.next("TurnOffer");
  await host.claims(first);
  await host.finishes(first);
  assert.equal((await world.session(foreman.sessionId)).state, "Idle");
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify(statusTrigger("wake-archived-foreman", personaId, foreman.sessionId)),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const trigger = TriggerSchema.parse(await created.json());

  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${foreman.sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.equal(SessionSchema.parse(await archived.json()).state, "Archived");
  for (const subscriptionId of [active.subscriptionId, paused.subscriptionId]) {
    const ended = await world.subscription(subscriptionId);
    assert.deepEqual([ended.state, ended.state === "Ended" ? ended.reason : null], ["Ended", "SessionArchived"]);
  }
  assert.equal(
    Number(
      world.tenantSql().exec("SELECT COUNT(*) AS held FROM triggers WHERE trigger_id = ?", trigger.triggerId).one()
        .held,
    ),
    0,
  );
  await host.says({ type: "BoxGone", sessionId: foreman.sessionId, boxId: first.boxId });

  const crew = await world.startSession({ prompt: "finish task one", tags: ["crew:archived"] });
  const crewOffer = await host.next("TurnOffer");
  assert.equal(crewOffer.sessionId, crew.sessionId);
  await host.claims(crewOffer);
  await host.finishes(crewOffer);
  assert.equal((await deliverStatus(world, "success")).status, 204);
  await world.settle();

  assert.equal((await world.session(foreman.sessionId)).state, "Archived");
  assert.equal(host.holds("TurnOffer"), false);
});

test("a repeat archive changes no ended subscription, and a new subscription to the archived session is refused", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "archive an existing row", tags: [] });
  const active = await world.subscribe(session, {
    prompt: "react to completion",
    goal: "the work is done",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const offer = await host.next("TurnOffer");
  await host.claims(offer);
  await host.finishes(offer);
  const firstArchive = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/archive`);
  assert.equal(firstArchive.status, 200, await firstArchive.clone().text());
  assert.equal(SessionSchema.parse(await firstArchive.json()).state, "Archived");
  const ended = await world.subscription(active.subscriptionId);
  assert.equal(ended.state, "Ended");

  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/archive`);

  assert.equal(archived.status, 200, await archived.clone().text());
  assert.deepEqual(await world.subscription(active.subscriptionId), ended);

  const written = world.tenantRowsWritten();
  const refused = await world.fetch(
    world.owner,
    "POST",
    "/v1/subscriptions",
    JSON.stringify({
      sessionId: session.sessionId,
      prompt: "wake an archived session",
      goal: "this subscription must not be created",
      events: ["TurnCompleted"],
      crewTags: [],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  );
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(ProblemSchema.parse(await refused.json()).code, "SessionArchived");
  assert.equal(world.tenantRowsWritten() - written, 0);
});

test("a person's stop of a session with no open subscription deletes the trigger that targets it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  await installApp(world.db, TENANT_ID, "acme");
  const session = await world.startSession({ prompt: "arm and stop", tags: [] });
  const offer = await host.next("TurnOffer");
  await host.claims(offer);
  await host.finishes(offer);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify(statusTrigger("wake-stopped-session", personaId, session.sessionId)),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const trigger = TriggerSchema.parse(await created.json());

  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/stop`);

  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal(
    Number(
      world.tenantSql().exec("SELECT COUNT(*) AS held FROM triggers WHERE trigger_id = ?", trigger.triggerId).one()
        .held,
    ),
    0,
  );
});

test("a person's stop keeps the trigger while a subscription is open and deletes it when that subscription ends", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  await installApp(world.db, TENANT_ID, "acme");
  const session = await world.startSession({ prompt: "arm, stop and end", tags: [] });
  const subscription = await world.subscribe(session, {
    prompt: "react to crew completion",
    goal: "every task is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:stopped"],
  });
  const offer = await host.next("TurnOffer");
  await host.claims(offer);
  await host.finishes(offer);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify(statusTrigger("wake-stopped-foreman", personaId, session.sessionId)),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const trigger = TriggerSchema.parse(await created.json());

  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/stop`);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal(
    Number(
      world.tenantSql().exec("SELECT COUNT(*) AS held FROM triggers WHERE trigger_id = ?", trigger.triggerId).one()
        .held,
    ),
    1,
  );

  const completed = await world.fetch(world.owner, "POST", `/v1/subscriptions/${subscription.subscriptionId}/complete`);
  assert.equal(completed.status, 200, await completed.clone().text());
  assert.equal(
    Number(
      world.tenantSql().exec("SELECT COUNT(*) AS held FROM triggers WHERE trigger_id = ?", trigger.triggerId).one()
        .held,
    ),
    0,
  );
});

test("a targeted trigger wakes a Suspended session on the host holding its retained disk and deletes itself once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host1 = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  await installApp(world.db, TENANT_ID, "acme");

  const foreman = await world.startSession({ prompt: "arm and suspend", tags: [] });
  const first = await host1.next("TurnOffer");
  await host1.claims(first);
  await host1.finishes(first);
  assert.equal((await world.session(foreman.sessionId)).state, "Idle");

  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify(statusTrigger("wake-suspended-foreman", personaId, foreman.sessionId)),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const trigger = TriggerSchema.parse(await created.json());

  const host2 = await world.hostOnline("host-2");
  await suspendSession(host1, first);
  assert.equal((await world.session(foreman.sessionId)).state, "Suspended");

  assert.equal((await deliverStatus(world, "success")).status, 204);
  await world.settle();

  const woken = await host1.next("TurnOffer");
  assert.equal(woken.sessionId, foreman.sessionId);
  assert.notEqual(woken.boxId, first.boxId);
  assert.equal(woken.snapshots.length, 1);
  assert.equal(woken.prompt, `agent-review on ${HEAD} reads success`);
  assert.equal(host2.holds("TurnOffer"), false);

  await host1.claims(woken);
  await host1.finishes(woken);
  assert.equal((await world.session(foreman.sessionId)).state, "Idle");
  assert.equal(
    Number(
      world.tenantSql().exec("SELECT COUNT(*) AS held FROM triggers WHERE trigger_id = ?", trigger.triggerId).one()
        .held,
    ),
    0,
  );
  assert.equal(
    (await world.db.prepare("SELECT 1 FROM trigger_routes WHERE trigger_id = ?").bind(trigger.triggerId).first()) ??
      null,
    null,
  );
});

test("a send while a delete removes the transcript is refused, and an overlapping delete shares the first", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "work before delete", tags: [] });
  const first = await host.next("TurnOffer");
  await host.claims(first);
  await host.finishes(first);
  const prefix = transcriptPrefix(TENANT_ID, session.sessionId);
  const list = world.store.list.bind(world.store);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let removals = 0;
  t.mock.method(world.store, "list", async (options: Parameters<typeof list>[0]) => {
    if (options?.prefix === prefix) {
      removals += 1;
      reached.resolve();
      await release.promise;
    }
    return list(options);
  });

  const headers = { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" };
  const deleting = request(`${world.origin}/v1/sessions/${session.sessionId}`, { method: "DELETE", headers });
  await reached.promise;
  const again = request(`${world.origin}/v1/sessions/${session.sessionId}`, { method: "DELETE", headers });
  const sent = await request(`${world.origin}/v1/sessions/${session.sessionId}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "send during delete" }),
  });
  assert.equal(sent.status, 404, await sent.clone().text());
  assert.equal(ProblemSchema.parse(await sent.json()).code, "NotFound");

  release.resolve();
  assert.equal((await deleting).status, 204);
  assert.equal((await again).status, 204);
  await world.settle();
  assert.equal(removals, 1);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`)).status, 404);
});

test("a cold send paused at its host lookup while a delete finishes is refused with NotFound", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "work before a cold delete", tags: [] });
  const first = await host.next("TurnOffer");
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  host.quiet();
  const prepare = world.db.prepare.bind(world.db);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let lookups = 0;
  t.mock.method(world.db, "prepare", (query: string) => {
    const statement = prepare(query);
    const listsHosts = query.includes('from "hosts" left join "host_guest_protocols"');
    if (listsHosts) lookups += 1;
    if (!listsHosts || lookups !== 2) return statement;
    const raw = statement.raw.bind(statement);
    t.mock.method(statement, "raw", async () => {
      reached.resolve();
      await release.promise;
      return raw();
    });
    return statement;
  });

  const headers = { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" };
  const sending = request(`${world.origin}/v1/sessions/${session.sessionId}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "send racing a delete" }),
  });
  await reached.promise;
  const deleted = await request(`${world.origin}/v1/sessions/${session.sessionId}`, { method: "DELETE", headers });
  assert.equal(deleted.status, 204, await deleted.clone().text());

  release.resolve();
  const sent = await sending;
  assert.equal(sent.status, 404, await sent.clone().text());
  assert.equal(ProblemSchema.parse(await sent.json()).code, "NotFound");
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
});
