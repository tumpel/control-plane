import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ConnectorSchema, EventPageSchema, PersonaSchema, TurnSchema } from "@tumpel/schemas";
import { Webhook } from "standardwebhooks";
import { flight } from "./harness/runtime.ts";
import { request, ScenarioServer } from "./harness/server.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const recallConnector = async (
  t: TestContext,
  readEvents: (after: number) => unknown[] | Promise<unknown[]> = () => [],
) => {
  const world = await World.open();
  t.after(() => world.close());
  const secret = `whsec_${Buffer.from("scenario signing key").toString("base64")}`;
  const provider = await ScenarioServer.listen(async (request) => {
    const url = new URL(request.url);
    assert.equal(request.headers.get("authorization"), "Bearer recall-token");
    if (url.pathname === "/v2/me") return Response.json({ accountId: "account-one" });
    if (url.pathname === "/v2/webhooks") return Response.json({ id: "whk_one", secret }, { status: 201 });
    assert.equal(request.method, "GET");
    assert.equal(url.pathname, "/v2/webhooks/whk_one/events");
    return Response.json({ events: await readEvents(Number(url.searchParams.get("after"))) });
  });
  t.after(() => provider.close());
  const origin = "https://recall.example.com";
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.origin === origin
      ? outbound(new URL(url.pathname + url.search, provider.origin), init)
      : outbound(input, init);
  });
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/static-connectors",
    JSON.stringify({ name: "recall", url: `${origin}/mcp` }),
  );
  const { connectorId, updatedAt } = ConnectorSchema.parse(await created.json());
  const connected = await world.fetch(
    world.owner,
    "PUT",
    `/v1/static-connectors/${connectorId}/token?updatedAt=${updatedAt}`,
    JSON.stringify({ value: "recall-token" }),
  );
  assert.equal(connected.status, 200, await connected.clone().text());
  const path = `/v1/recall/webhook/${TENANT_ID}/${connectorId}`;
  const timestamp = new Date();
  const payload = JSON.stringify({ type: "item.noted", timestamp: timestamp.toISOString(), data: { seq: 1 } });
  const headers = {
    "webhook-id": "msg_whk_one_1",
    "webhook-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
    "webhook-signature": new Webhook(secret).sign("msg_whk_one_1", timestamp, payload),
  };
  return { world, connectorId, path, headers, payload };
};

test("the recall receiver refuses a delivery whose signature does not match the body", async (t) => {
  const { world, path, headers, payload } = await recallConnector(t);
  const bad = await world.request(path, { method: "POST", headers, body: payload.replace('"seq":1', '"seq":2') });
  assert.equal(bad.status, 401);
  const good = await world.request(path, { method: "POST", headers, body: payload });
  assert.equal(good.status, 204);
});

test("a recall wake claim commits with the turn", async (t) => {
  const events: unknown[] = [];
  const { world, connectorId, path, headers, payload } = await recallConnector(t, () => events);
  await world.hostOnline("recall-host");
  const { sessionId } = await world.startSession({ prompt: "initial turn", tags: [] });
  const unattached = await world.startSession({ prompt: "unattached turn", tags: [] });
  const sql = world.tenantSql();
  sql.exec("INSERT INTO session_connectors (session_id, connector_id) VALUES (?, ?)", sessionId, connectorId);
  events.push({
    seq: 1,
    type: "item.noted",
    actor: { kind: "you", id: "account-one" },
    items: ["itm_00000000000000000000000000000000"],
    threads: [],
    sessions: [
      { sessionId: "recall-session", providerSessionId: sessionId },
      { sessionId: "unattached-recall-session", providerSessionId: unattached.sessionId },
    ],
  });

  sql.exec(`CREATE TRIGGER reject_recall_turn BEFORE INSERT ON turns
    WHEN NEW.prompt LIKE 'recall:%'
    BEGIN SELECT RAISE(ABORT, 'recall turn insert refused'); END`);
  const failed = await world.request(path, { method: "POST", headers, body: payload });
  assert.equal(failed.status, 500);
  assert.deepEqual(flight.faults.splice(0).map(String), ["Error: recall turn insert refused"]);
  assert.deepEqual(sql.exec("SELECT seq FROM recall_wakes").toArray(), []);
  sql.exec("DROP TRIGGER reject_recall_turn");

  const response = await world.request(path, { method: "POST", headers, body: payload });
  assert.equal(response.status, 204);
  assert.equal(sql.exec("SELECT cursor FROM recall_webhooks WHERE connector_id = ?", connectorId).one().cursor, 1);
  assert.deepEqual(
    sql
      .exec("SELECT prompt FROM turns WHERE session_id = ?", unattached.sessionId)
      .toArray()
      .map(({ prompt }) => prompt),
    ["unattached turn"],
  );
  assert.deepEqual(
    sql
      .exec(
        `SELECT w.refusal, t.prompt FROM recall_wakes w JOIN turns t ON t.session_id = w.session_id
      WHERE w.connector_id = ? AND w.seq = 1 AND w.session_id = ? AND t.prompt LIKE 'recall:%'`,
        connectorId,
        sessionId,
      )
      .toArray()
      .map(({ refusal, prompt }) => [refusal, prompt]),
    [
      [
        null,
        'recall: item.noted on itm_00000000000000000000000000000000 by you "account-one" (event 1). Read it with recall_work_item / recall_inbox_thread and act if it concerns you.',
      ],
    ],
  );
});

test("a duplicate recall claim adds neither a turn nor a refusal event", async (t) => {
  const events: unknown[] = [];
  const { world, connectorId, path, headers, payload } = await recallConnector(t, () => events);
  await world.hostOnline("recall-host");
  const { sessionId } = await world.startSession({ prompt: "initial turn", tags: [] });
  const sql = world.tenantSql();
  sql.exec("INSERT INTO session_connectors (session_id, connector_id) VALUES (?, ?)", sessionId, connectorId);
  events.push({
    seq: 1,
    type: "item.noted",
    actor: { kind: "you", id: "account-one" },
    items: [],
    threads: [],
    sessions: [{ sessionId: "recall-session", providerSessionId: sessionId }],
  });

  const preflight = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const head = world.releases.head.bind(world.releases);
  t.mock.method(world.releases, "head", async (key: string) => {
    if (key === "deploy-drain.json") {
      preflight.resolve();
      await resume.promise;
    }
    return head(key);
  });
  const delivery = world.request(path, { method: "POST", headers, body: payload });
  await preflight.promise;
  try {
    sql.exec("INSERT INTO recall_wakes (connector_id, seq, session_id) VALUES (?, 1, ?)", connectorId, sessionId);
    sql.exec("UPDATE recall_webhooks SET cursor = 2 WHERE connector_id = ?", connectorId);
  } finally {
    resume.resolve();
  }
  assert.equal((await delivery).status, 204);
  assert.equal(sql.exec("SELECT cursor FROM recall_webhooks WHERE connector_id = ?", connectorId).one().cursor, 2);
  assert.deepEqual(
    sql
      .exec("SELECT refusal FROM recall_wakes WHERE seq = 1")
      .toArray()
      .map(({ refusal }) => refusal),
    [null],
  );
  assert.deepEqual(
    sql
      .exec("SELECT prompt FROM turns WHERE session_id = ?", sessionId)
      .toArray()
      .map(({ prompt }) => prompt),
    ["initial turn"],
  );
  assert.deepEqual(
    sql.exec("SELECT event_id FROM events WHERE json_extract(payload, '$.event') = 'RecallWakeRefused'").toArray(),
    [],
  );
});

test("overlapping and replayed recall deliveries send one turn and record one archived refusal", async (t) => {
  const firstRead = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const cursors: number[] = [];
  const events: { seq: number; providerSessionId: string }[] = [];
  const { world, connectorId, path, headers, payload } = await recallConnector(t, async (after) => {
    cursors.push(after);
    if (cursors.length === 2) {
      firstRead.resolve();
      await releaseFirst.promise;
    }
    return events
      .filter(({ seq }) => seq > after)
      .map(({ seq, providerSessionId }) => ({
        seq,
        type: "item.noted",
        actor: { kind: "you", id: "account-one" },
        items: ["itm_00000000000000000000000000000000"],
        threads: [],
        sessions: [{ sessionId: `recall-session-${seq}`, providerSessionId }],
      }));
  });
  const personas = await world.fetch(world.owner, "GET", "/v1/personas");
  const [persona] = PersonaSchema.array().parse(await personas.json());
  assert.ok(persona);
  const attached = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ connectorIds: [connectorId] }),
  );
  assert.equal(attached.status, 200, await attached.clone().text());

  const host = await world.hostOnline("recall-host");
  const archived = await world.startSession({ prompt: "archive this session", tags: [] });
  const archivedOffer = host.takeOffer();
  await host.claims(archivedOffer);
  await host.finishes(archivedOffer);
  const archive = await world.fetch(world.owner, "POST", `/v1/sessions/${archived.sessionId}/archive`);
  assert.equal(archive.status, 200, await archive.clone().text());
  const active = await world.startSession({ prompt: "keep this session", tags: [], boxRetention: "Warm" });
  const initialOffer = host.takeOffer();
  await host.claims(initialOffer);
  await host.finishes(initialOffer);
  events.push({ seq: 1, providerSessionId: active.sessionId }, { seq: 2, providerSessionId: archived.sessionId });

  const invalid = await world.request(path, { method: "POST", headers, body: payload.replace('"seq":1', '"seq":2') });
  assert.equal(invalid.status, 401);
  assert.deepEqual(cursors, [0]);

  const deliver = () => request(`${world.origin}${path}`, { method: "POST", headers, body: payload });
  const first = deliver();
  try {
    await Promise.race([firstRead.promise, first]);
    assert.deepEqual(cursors, [0, 0]);
    assert.equal((await deliver()).status, 204);
    assert.deepEqual(cursors, [0, 0, 0]);
  } finally {
    releaseFirst.resolve();
  }
  assert.equal((await first).status, 204);
  assert.equal((await world.request(path, { method: "POST", headers, body: payload })).status, 204);
  assert.deepEqual(cursors, [0, 0, 0, 2]);

  const wakeOffer = host.takeOffer();
  assert.equal(wakeOffer.sessionId, active.sessionId);
  assert.match(wakeOffer.prompt, /^recall: item\.noted /);
  const turns = await world.fetch(world.owner, "GET", `/v1/sessions/${active.sessionId}/turns`);
  assert.deepEqual(
    TurnSchema.array()
      .parse(await turns.json())
      .map(({ turnId }) => turnId)
      .sort(),
    [initialOffer.turnId, wakeOffer.turnId].sort(),
  );
  const archivedTurns = await world.fetch(world.owner, "GET", `/v1/sessions/${archived.sessionId}/turns`);
  assert.deepEqual(
    TurnSchema.array()
      .parse(await archivedTurns.json())
      .map(({ turnId }) => turnId),
    [archivedOffer.turnId],
  );
  const refused = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=RecallWakeRefused");
  const { events: refusals } = EventPageSchema.parse(await refused.json());
  assert.deepEqual(
    refusals.map((event) => {
      assert.equal(event.event, "RecallWakeRefused");
      return [event.sessionId, event.seq, event.type, event.refusal.code];
    }),
    [[archived.sessionId, 2, "item.noted", "SessionArchived"]],
  );
  const cursor = world.tenantSql().exec("SELECT cursor FROM recall_webhooks WHERE connector_id = ?", connectorId).one();
  assert.equal(cursor.cursor, 2);
});
