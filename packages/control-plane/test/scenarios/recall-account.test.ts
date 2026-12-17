import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorSchema, ProblemSchema } from "@tumpel/schemas";
import { request, ScenarioServer } from "./harness/server.ts";
import { TENANT_ID, World } from "./harness/world.ts";

test("a different recall account cannot replace the connector credential", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const origin = "https://recall.example.com";
  const provider = await ScenarioServer.listen(async (request) => {
    const url = new URL(request.url);
    const token = request.headers.get("authorization");
    if (url.pathname === "/v2/me") {
      assert.equal(request.method, "GET");
      if (token === "Bearer account-two-token") return Response.json({ accountId: "account-two" });
      assert.equal(token, "Bearer account-one-token");
      return Response.json({ accountId: "account-one" });
    }
    assert.equal(token, "Bearer account-one-token");
    if (request.method === "POST") {
      assert.equal(url.pathname, "/v2/webhooks");
      return Response.json({ id: "whk_first", secret: "whsec_dGVzdC1zaWduaW5nLWtleQ==" }, { status: 201 });
    }
    assert.equal(request.method, "GET");
    assert.equal(url.pathname, "/v2/webhooks/whk_first/events");
    return Response.json({ events: [] });
  });
  t.after(() => provider.close());
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === origin) assert.equal(init?.redirect, "manual");
    return url.origin === origin
      ? outbound(new URL(url.pathname + url.search, provider.origin), init)
      : outbound(input, init);
  });
  const write = (method: string, path: string, body: unknown) =>
    world.fetch(world.owner, method, path, JSON.stringify(body));
  const created = await write("POST", "/v1/static-connectors", {
    name: "recall",
    url: `${origin}/mcp`,
  });
  assert.equal(created.status, 200);
  const { connectorId, updatedAt } = ConnectorSchema.parse(await created.json());
  const tokenPath = `/v1/static-connectors/${connectorId}/token`;
  const stored = await write("PUT", `${tokenPath}?updatedAt=${updatedAt}`, { value: "account-one-token" });
  assert.equal(stored.status, 200);
  const current = ConnectorSchema.parse(await stored.json());

  const sql = world.tenantSql();
  assert.equal(
    sql.exec("SELECT webhook_id FROM recall_webhooks WHERE connector_id = ?", connectorId).one().webhook_id,
    "whk_first",
  );
  const credential = () => sql.exec("SELECT * FROM static_connector_tokens WHERE connector_id = ?", connectorId).one();
  const before = credential();
  const refused = await write("PUT", `${tokenPath}?updatedAt=${current.updatedAt}`, { value: "account-two-token" });

  assert.equal(refused.status, 409);
  assert.equal(ProblemSchema.parse(await refused.json()).code, "RecallAccountConflict");
  assert.deepEqual(credential(), before);
});

test("overlapping recall credential writes leave the newer registration, then catch up from its cursor", async (t) => {
  const firstRegistered = Promise.withResolvers<void>();
  const finishFirst = Promise.withResolvers<void>();
  const active = new Set<string>();
  const deleted: { id: string; token: string | null }[] = [];
  const reads: { path: string; after: string | null }[] = [];
  const secret = "whsec_dGVzdC1zaWduaW5nLWtleQ==";
  let connectorId = "";
  const provider = await ScenarioServer.listen(async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    const token = request.headers.get("authorization");
    if (path === "/v2/me") return Response.json({ accountId: "account-one" });
    if (request.method === "GET") {
      const after = url.searchParams.get("after");
      reads.push({ path, after });
      const previous = path === "/v2/webhooks/whk_previous/events";
      assert.equal(token, previous ? "Bearer previous-token" : "Bearer later-token");
      return Response.json({
        events: (previous ? [7] : [7, 8, 11])
          .filter((seq) => seq > Number(after))
          .map((seq) => ({
            seq,
            type: "item.noted",
            actor: { kind: "you", id: "account-one" },
            items: [],
            threads: [],
            sessions: [],
          })),
      });
    }
    if (request.method === "DELETE") {
      const id = path.slice("/v2/webhooks/".length);
      assert.equal(active.delete(id), true);
      deleted.push({ id, token });
      return new Response(null, { status: 204 });
    }
    assert.equal(request.method, "POST");
    assert.equal(path, "/v2/webhooks");
    const { url: callback, events } = await request.json();
    assert.equal(callback, `https://api.scenario.test/v1/recall/webhook/${TENANT_ID}/${connectorId}`);
    assert.ok(events.includes("item.noted"));
    assert.ok(events.includes("answer.posted"));
    assert.ok(!events.includes("reply.posted"));
    assert.ok(!events.includes("thread.archived"));
    assert.ok(!events.includes("thread.deleted"));
    if (token === "Bearer previous-token") {
      active.add("whk_previous");
      return Response.json({ id: "whk_previous", secret }, { status: 201 });
    }
    assert.ok(token === "Bearer earlier-token" || token === "Bearer later-token");
    const id = token === "Bearer earlier-token" ? "whk_earlier" : "whk_later";
    active.add(id);
    if (id === "whk_earlier") {
      firstRegistered.resolve();
      await finishFirst.promise;
    }
    return Response.json({ id, secret }, { status: 201 });
  });
  t.after(() => finishFirst.resolve());
  t.after(() => provider.close());
  const world = await World.open();
  t.after(() => world.close());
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
  const initial = ConnectorSchema.parse(await created.json());
  connectorId = initial.connectorId;
  const sql = world.tenantSql();
  const write = (updatedAt: number, value: string) =>
    request(`${world.origin}/v1/static-connectors/${connectorId}/token?updatedAt=${updatedAt}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" },
      body: JSON.stringify({ value }),
    });
  const previous = await write(initial.updatedAt, "previous-token");
  assert.equal(previous.status, 200, await previous.clone().text());
  const { updatedAt } = ConnectorSchema.parse(await previous.json());
  const earlier = write(updatedAt, "earlier-token");
  await firstRegistered.promise;
  const between = await request(`${world.origin}/v1/connectors/${connectorId}`, {
    headers: { authorization: `Bearer ${world.owner.token}` },
  });
  const current = ConnectorSchema.parse(await between.json());
  assert.equal(current.status.state, "Connected");
  const later = await write(current.updatedAt, "later-token");
  assert.equal(later.status, 200, await later.clone().text());
  finishFirst.resolve();
  const first = await earlier;
  assert.equal(first.status, 200, await first.clone().text());

  assert.deepEqual([...active], ["whk_later"]);
  assert.deepEqual(deleted, [
    { id: "whk_previous", token: "Bearer later-token" },
    { id: "whk_earlier", token: "Bearer earlier-token" },
  ]);
  assert.deepEqual(reads, [
    { path: "/v2/webhooks/whk_previous/events", after: "0" },
    { path: "/v2/webhooks/whk_later/events", after: "7" },
  ]);
  assert.deepEqual(
    sql
      .exec("SELECT webhook_id, cursor FROM recall_webhooks")
      .toArray()
      .map(({ webhook_id, cursor }) => [webhook_id, cursor]),
    [["whk_later", 11]],
  );
});
