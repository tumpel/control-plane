import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BoxMemoryLimit,
  PersonaSchema,
  ProblemSchema,
  SessionSchema,
  SetSecretMemberResultSchema,
  StartedSessionSchema,
  StartRefusedEventSchema,
  StartSessionResultSchema,
  TurnSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { CURRENT_RELEASE_KEY, RELEASE_CACHE_MS } from "../../src/releases.ts";
import { flight } from "./harness/runtime.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

test("a start on a full host waits Queued in queued_starts alone and runs under its ids once a box ends", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.startSession({ prompt: "fill the host", tags: [] });
  const running = host.takeOffer();
  await host.claims(running);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await host.beats();

  const sql = world.tenantSql();
  const before = world.tenantRowsWritten();
  const answered = z
    .object({ started: z.object({ kind: z.literal("Started"), started: StartedSessionSchema }) })
    .parse(await world.tryStartSession({ prompt: "queued work", tags: [] }));
  const { session, turn } = answered.started.started;
  assert.equal(session.state, "Queued");
  assert.equal(turn.state, "Offered");
  assert.equal(session.lastTurnId, turn.turnId);
  assert.equal(world.tenantRowsWritten() - before, 3, "one queued_starts row and its two unique keys");
  assert.deepEqual(
    sql
      .exec<{ session_id: string; turn_id: string }>("SELECT session_id, turn_id FROM queued_starts")
      .toArray()
      .map((row) => ({ ...row })),
    [{ session_id: session.sessionId, turn_id: turn.turnId }],
  );
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM subscription_room_waits").one().n, 0);
  const read = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`);
  assert.equal(SessionSchema.parse(await read.json()).state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);

  await host.finishes(running);
  await host.dropsIdleBox(running);
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.sessionId, session.sessionId);
  assert.equal(offer.turnId, turn.turnId);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM queued_starts").one().n, 0);
  await host.claims(offer);
  assert.equal((await world.session(session.sessionId)).state, "Running");
});

test("a send to a queued start answers an Offered turn that every read agrees on and that runs after the first turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.startSession({ prompt: "fill the host", tags: [] });
  const running = host.takeOffer();
  await host.claims(running);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await host.beats();
  const { started } = StartSessionResultSchema.parse(await world.tryStartSession({ prompt: "first", tags: ["crew"] }));
  assert.ok(started.kind === "Started");
  const { session, turn } = started.started;

  const sent = await world.sendTurn(session.sessionId, "second");
  const read = await world.session(session.sessionId);
  assert.equal(read.state, "Queued");
  assert.equal(read.lastTurnId, sent.turnId);
  assert.equal((await world.turn(sent.turnId)).state, "Offered");
  const turns = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}/turns`);
  assert.deepEqual(
    TurnSchema.array()
      .parse(await turns.json())
      .map((each) => [each.turnId, each.state]),
    [
      [turn.turnId, "Offered"],
      [sent.turnId, "Offered"],
    ],
  );
  const listed = async (query: string) =>
    SessionSchema.array()
      .parse(await (await world.fetch(world.owner, "GET", `/v1/sessions?limit=50${query}`)).json())
      .filter((each) => each.sessionId === session.sessionId);
  assert.deepEqual(await listed(""), [read]);
  assert.deepEqual(await listed("&tags=crew&state=Queued"), [read]);
  assert.deepEqual(await listed(`&hostId=${host.hostId}`), []);

  await host.finishes(running);
  await host.dropsIdleBox(running);
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const first = host.takeOffer();
  assert.equal(first.turnId, turn.turnId);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal(world.tenantSql().exec("SELECT COUNT(*) AS n FROM queued_start_sends").one().n, 0);
  assert.equal((await world.turn(sent.turnId)).state, "Offered");
  await host.claims(first);
  await host.finishes(first);
  await world.settle();
  assert.equal(host.takeOffer().turnId, sent.turnId);
});

test("a cancel deletes a queued send and a stop deletes the queued start, each ending on the event stream, so later reads answer NotFound", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const { started } = StartSessionResultSchema.parse(await world.tryStartSession({ prompt: "queued", tags: [] }));
  assert.ok(started.kind === "Started");
  const { session, turn } = started.started;
  const sent = await world.sendTurn(session.sessionId, "second");

  const cancelled = await world.fetch(world.owner, "POST", `/v1/turns/${sent.turnId}/cancel`);
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  assert.equal((await world.fetch(world.owner, "GET", `/v1/turns/${sent.turnId}`)).status, 404);
  assert.equal((await world.session(session.sessionId)).lastTurnId, turn.turnId);
  assert.deepEqual(turnFailedEvents(world, sent.turnId), ["Cancelled"]);

  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/stop`);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal((await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`)).status, 404);
  assert.equal((await world.fetch(world.owner, "GET", `/v1/turns/${turn.turnId}`)).status, 404);
  assert.deepEqual(turnFailedEvents(world, turn.turnId), ["Cancelled"]);
  assert.equal(
    world
      .tenantSql()
      .exec("SELECT COUNT(*) AS n FROM events WHERE json_extract(payload, '$.event') = 'SessionStopped'")
      .one().n,
    1,
  );
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
});

test("a send to a queued start under an expired credential is refused as a send to a placed session is", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const { started } = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "queued", tags: ["crew:x"] }),
  );
  assert.ok(started.kind === "Started");
  const { session } = started.started;
  assert.equal(session.state, "Queued");

  const found = await world.fetch(world.owner, "GET", `/v1/personas/${session.personaId}`);
  const { secretSetId } = PersonaSchema.parse(await found.json());
  const now = Date.now();
  const caller = { kind: "Person", principalId: PRINCIPAL_ID };
  await world.call("removeSecretMember", { tenantId: TENANT_ID, caller, secretSetId, name: "ANTHROPIC_API_KEY", now });
  const { set } = SetSecretMemberResultSchema.parse(
    await world.call("setSecretMember", {
      tenantId: TENANT_ID,
      caller,
      secretSetId,
      member: {
        kind: "SubscriptionToken",
        name: "CLAUDE_TOKEN",
        provider: "Anthropic",
        expiresAt: new Date(now + 1_000).toISOString(),
        value: "test-subscription-token",
      },
      githubUser: null,
      now,
    }),
  );
  assert.equal(set.kind, "Set");
  await world.passes(2_000);

  const refused = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(refused.status, 422);
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(problem.code, "CredentialExpired");
  assert.equal(world.tenantSql().exec("SELECT COUNT(*) AS n FROM queued_start_sends").one().n, 0);
  const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=StartRefused");
  const { events } = z.object({ events: StartRefusedEventSchema.array() }).parse(await listed.json());
  assert.deepEqual(
    events.map(({ operation, refusal, crewTags }) => ({ operation, refusal, crewTags })),
    [{ operation: "Send", refusal: { code: "CredentialExpired", detail: problem.detail }, crewTags: ["crew:x"] }],
  );
});

test("a queued start whose dispatch answers Offline is requeued under its ids, not failed, and runs on another host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const closing = await world.hostOnline("host-1");
  const taking = await world.hostOnline("host-2");
  taking.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  closing.close();
  await world.settle();

  const { started } = StartSessionResultSchema.parse(await world.tryStartSession({ prompt: "start work", tags: [] }));
  assert.ok(started.kind === "Started");
  const { session, turn } = started.started;
  assert.equal(closing.holds("TurnOffer"), false);
  assert.equal((await world.turn(turn.turnId)).state, "Offered");
  assert.equal((await world.session(session.sessionId)).state, "Stopped");

  taking.report({ memoryHeldMib: 0 });
  await world.settle();
  const offer = taking.takeOffer();
  assert.deepEqual([offer.sessionId, offer.turnId], [session.sessionId, turn.turnId]);
});

test("a drain resuming on stale reads after another drain placed the queued start evicts no Idle box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 3 * BoxMemoryLimit.DefaultMib - 100 };
  const roomy = await world.online(world.owner, "host-1", { usage });
  const idle = await world.startSession({ prompt: "idle soon", tags: [], boxRetention: "Auto" });
  const idleOffer = roomy.takeOffer();
  await roomy.claims(idleOffer);
  await world.startSession({ prompt: "keep the room", tags: [], boxRetention: "Warm" });
  const busy = roomy.takeOffer();
  await roomy.claims(busy);
  const other = await world.online(world.owner, "host-2", {
    usage: { ...DEFAULT_USAGE, memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib },
  });
  const { started } = StartSessionResultSchema.parse(await world.tryStartSession({ prompt: "queued", tags: [] }));
  assert.ok(started.kind === "Started");
  assert.equal(started.started.session.state, "Queued");
  await roomy.finishes(idleOffer);
  assert.equal((await world.session(idle.sessionId)).state, "Idle");
  await roomy.finishes(busy);

  const tenant = world.tenantRpc() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const drainReads = tenant.drainReads as (...args: unknown[]) => Promise<unknown>;
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let gated = false;
  t.mock.method(tenant, "drainReads", function (this: unknown, ...args: unknown[]) {
    const reads = drainReads.apply(this, args);
    if (gated) return reads;
    gated = true;
    reached.resolve();
    return gate.promise.then(() => reads);
  });
  other.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib - 1 });
  await reached.promise;
  const offered = Promise.withResolvers<void>();
  const inbox: { push: (...messages: { type: string }[]) => number } = Reflect.get(roomy, "inbox");
  const push = inbox.push.bind(inbox);
  inbox.push = (...messages) => {
    if (messages.some((message) => message.type === "TurnOffer")) offered.resolve();
    return push(...messages);
  };
  roomy.send({ type: "BoxGone", sessionId: busy.sessionId, boxId: busy.boxId });
  await offered.promise;
  gate.resolve();
  await world.settle();
  assert.equal(roomy.takeOffer().turnId, started.started.turn.turnId);

  assert.equal((await world.session(idle.sessionId)).state, "Idle");
  assert.equal(roomy.holds("SnapshotRequest"), false);
  assert.equal(roomy.holds("BoxTeardown"), false);
  assert.equal(roomy.holds("TurnOffer"), false);
});

test("a queued start committed before a tenant restart whose offer never reached the host is placed after only unchanged idle heartbeats", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1");
  host.quiet();
  await host.beats();
  await host.beats();
  const held = world.holdTenantCall("prepareOffer");
  const lost = held.reached.then(() => held.fail(new Error("the tenant restarted before it prepared the offer")));
  const answered = world.tryStartSession({ prompt: "start work", tags: [] }).catch((error: unknown) => error);
  await lost;
  assert.match(String(await answered), /the tenant restarted before it prepared the offer/);
  flight.faults.splice(0);
  await world.restartTenant();
  const sql = world.tenantSql();
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM queued_starts").one().n, 0);
  const { turn_id: turnId } = sql.exec<{ turn_id: string }>("SELECT turn_id FROM turns").one();
  assert.equal((await world.turn(turnId)).state, "Offered");
  assert.equal(host.holds("TurnOffer"), false);

  await host.beats();
  await host.beats();
  const again = host.takeOffer();
  assert.equal(again.turnId, turnId);
  await host.claims(again);
  assert.equal((await world.turn(turnId)).state, "Running");
});

const turnFailedEvents = (world: World, turnId: string): unknown[] =>
  world
    .tenantSql()
    .exec(
      "SELECT json_extract(payload, '$.reason') AS reason FROM events WHERE json_extract(payload, '$.event') = 'TurnFailed' AND json_extract(payload, '$.turnId') = ?",
      turnId,
    )
    .toArray()
    .map((row) => row.reason);

test("a queued start whose only host is revoked fails in place with PoolExhausted, once, is no longer drained, refuses sends and is deleted by stop", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const { started } = StartSessionResultSchema.parse(await world.tryStartSession({ prompt: "queued", tags: [] }));
  assert.ok(started.kind === "Started");
  const { session, turn } = started.started;
  assert.equal(session.state, "Queued");
  const queuedSend = await world.sendTurn(session.sessionId, "second");

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`);
  assert.equal(revoked.status, 200, await revoked.clone().text());
  await world.settle();
  const failed = await world.session(session.sessionId);
  assert.equal(failed.state, "Queued");
  assert.ok(failed.lastTurn.state === "Failed");
  assert.equal(failed.lastTurn.reason, "PoolExhausted");
  assert.match(failed.lastTurn.detail ?? "", /no host of your tenant can ever take this box/);
  assert.equal(failed.lastTurnId, queuedSend.turnId);
  assert.deepEqual(turnFailedEvents(world, turn.turnId), ["PoolExhausted"]);
  assert.deepEqual(turnFailedEvents(world, queuedSend.turnId), ["PoolExhausted"]);
  assert.equal((await world.turn(turn.turnId)).state, "Failed");
  const listed = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50&state=Queued");
  assert.deepEqual(SessionSchema.array().parse(await listed.json()), [failed]);

  const other = await world.hostOnline("host-2");
  await other.beats();
  assert.equal(other.holds("TurnOffer"), false);
  assert.deepEqual(turnFailedEvents(world, turn.turnId), ["PoolExhausted"]);

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "try again" }),
  );
  assert.equal(sent.status, 409, await sent.clone().text());
  assert.equal(ProblemSchema.parse(await sent.json()).code, "SessionFailed");

  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/stop`);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal(world.tenantSql().exec("SELECT COUNT(*) AS n FROM queued_starts").one().n, 0);
  const gone = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`);
  assert.equal(gone.status, 404);
});

test("a queued start whose release becomes unreadable fails in place with ImageNotReleased and archive deletes it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const { started } = StartSessionResultSchema.parse(await world.tryStartSession({ prompt: "queued", tags: [] }));
  assert.ok(started.kind === "Started");
  const { session, turn } = started.started;

  await world.releases.put(CURRENT_RELEASE_KEY, "unreadable release");
  await world.passes(RELEASE_CACHE_MS + 1);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib - 1 });
  await world.settle();
  const failed = await world.session(session.sessionId);
  assert.equal(failed.state, "Queued");
  assert.ok(failed.lastTurn.state === "Failed");
  assert.equal(failed.lastTurn.reason, "ImageNotReleased");
  assert.deepEqual(turnFailedEvents(world, turn.turnId), ["ImageNotReleased"]);
  assert.equal(host.holds("TurnOffer"), false);

  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.equal(world.tenantSql().exec("SELECT COUNT(*) AS n FROM queued_starts").one().n, 0);
});

test("no start arms a room wait: a queued start, a never-placeable start and a recorded start refusal for room", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  await host.finishes(foreman.offer);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused", "CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const waits = (): unknown => world.tenantSql().exec("SELECT COUNT(*) AS n FROM subscription_room_waits").one().n;
  const start = (body: Record<string, unknown>): Promise<Response> =>
    world.fetch(
      world.owner,
      "POST",
      "/v1/sessions",
      JSON.stringify({
        personaId,
        repository: "https://github.com/acme/app",
        model: "opus",
        tags: ["crew:x"],
        ...body,
      }),
    );

  const queued = await start({ prompt: "build part one" });
  assert.equal(queued.status, 200, await queued.clone().text());
  assert.equal(StartedSessionSchema.parse(await queued.json()).session.state, "Queued");
  assert.equal(waits(), 0);

  const patched = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${personaId}`,
    JSON.stringify({ boxMemoryMib: 65536 }),
  );
  assert.equal(patched.status, 200, await patched.clone().text());
  const never = await start({ prompt: "build part two" });
  assert.equal(never.status, 409, await never.clone().text());
  assert.equal(ProblemSchema.parse(await never.json()).code, "NoHostAvailable");
  assert.equal(waits(), 0);

  await world.call("recordStartRefusal", {
    tenantId: TENANT_ID,
    refusal: { code: "PoolExhausted", detail: "no host of your tenant has room for another box" },
    personaId,
    model: "opus",
    caller: { kind: "Person", principalId: PRINCIPAL_ID },
    requestedTags: ["crew:x"],
    now: Date.now(),
  });
  assert.equal(
    world
      .tenantSql()
      .exec("SELECT COUNT(*) AS n FROM events WHERE json_extract(payload, '$.event') = 'StartRefused'")
      .one().n,
    1,
  );
  assert.equal(waits(), 0);
});
