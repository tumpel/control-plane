import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ConnectorSchema, PersonaSchema } from "@tumpel/schemas";
import { request, ScenarioServer } from "./harness/server.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const ORIGIN = "https://builds.example.com";
const SECRET = "whsec_dGVzdC1zaWduaW5nLWtleQ==";
const DOCUMENT = {
  openapi: "3.1.0",
  webhooks: { "run.finished": {}, "run.failed": {} },
  paths: {
    "/webhooks": { post: { operationId: "createWebhook" } },
    "/webhooks/{id}": { delete: { operationId: "deleteWebhook" } },
  },
  "x-webhook-subscription": { create: "createWebhook", delete: "deleteWebhook" },
};

type Call = { method: string; path: string; token: string | null; body: unknown };

const webhookSender = async (
  t: TestContext,
  metadata: boolean,
  register: (token: string | null) => Promise<Response> | Response,
) => {
  const calls: Call[] = [];
  // The world closes first: closing the provider waits for every open socket, the host's included.
  const world = await World.open();
  t.after(() => world.close());
  const provider = await ScenarioServer.listen(async (request) => {
    const path = new URL(request.url).pathname;
    const token = request.headers.get("authorization");
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      return metadata
        ? Response.json({ resource: `${ORIGIN}/mcp`, webhooks_document: "/openapi.json" })
        : new Response(null, { status: 404 });
    }
    if (path === "/openapi.json") return Response.json(DOCUMENT);
    const body = request.method === "POST" ? await request.json() : null;
    calls.push({ method: request.method, path, token, body });
    if (request.method === "POST") return register(token);
    return new Response(null, { status: 204 });
  });
  t.after(() => provider.close());
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === ORIGIN) assert.equal(init?.redirect, "manual");
    return url.origin === ORIGIN
      ? outbound(new URL(url.pathname + url.search, provider.origin), init)
      : outbound(input, init);
  });
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/static-connectors",
    JSON.stringify({ name: "builds", url: `${ORIGIN}/mcp` }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const connector = ConnectorSchema.parse(await created.json());
  // send does not wait for the scenario to go quiet, so a test can call it while a sender request is held.
  const send = (method: string, path: string, body?: string) =>
    request(`${world.origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body }),
    });
  const setToken = (updatedAt: number, value: string) =>
    send(
      "PUT",
      `/v1/static-connectors/${connector.connectorId}/token?updatedAt=${updatedAt}`,
      JSON.stringify({ value }),
    );
  const parse = async (response: Response) => {
    assert.equal(response.status, 200);
    return ConnectorSchema.parse(await response.json());
  };
  const peek = async () => parse(await send("GET", `/v1/connectors/${connector.connectorId}`));
  const read = async () => parse(await world.fetch(world.owner, "GET", `/v1/connectors/${connector.connectorId}`));
  return { world, calls, connector, send, setToken, peek, read };
};

test("a connector that names a webhooks document registers its catalog, and a clear deletes it at the sender", async (t) => {
  const { world, calls, connector, setToken, read } = await webhookSender(t, true, () =>
    Response.json({ id: "wh_1", secret: SECRET }, { status: 201 }),
  );
  const { connectorId } = connector;
  const connected = await setToken(connector.updatedAt, "builds-token");
  assert.equal(connected.status, 200, await connected.clone().text());

  assert.deepEqual(calls, [
    {
      method: "POST",
      path: "/webhooks",
      token: "Bearer builds-token",
      body: {
        url: `https://api.scenario.test/v1/connector-webhooks/${TENANT_ID}/${connectorId}`,
        events: ["run.finished", "run.failed"],
      },
    },
  ]);
  const registered = await read();
  assert.equal(registered.status.state, "Connected");
  assert.deepEqual(registered.webhook && { ...registered.webhook, updatedAt: 0 }, {
    state: "Registered",
    events: ["run.failed", "run.finished"],
    updatedAt: 0,
  });
  const sealed = world
    .tenantSql()
    .exec("SELECT registration_id, secret_sealed FROM connector_webhook_registrations")
    .one();
  assert.equal(sealed.registration_id, "wh_1");
  assert.doesNotMatch(String(sealed.secret_sealed), /whsec_|dGVzdC1zaWduaW5nLWtleQ/);

  const cleared = await world.fetch(
    world.owner,
    "DELETE",
    `/v1/connectors/${connectorId}/credential?updatedAt=${registered.updatedAt}`,
  );
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.deepEqual(calls.slice(1), [
    { method: "DELETE", path: "/webhooks/wh_1", token: "Bearer builds-token", body: null },
  ]);
  assert.equal((await read()).webhook, undefined);
  assert.deepEqual(world.tenantSql().exec("SELECT connector_id FROM connector_webhook_events").toArray(), []);
});

test("a static connector without webhook metadata sets its token as today", async (t) => {
  const { calls, connector, setToken, read } = await webhookSender(t, false, () => {
    throw new Error("a connector without metadata registers nothing");
  });
  const connected = await setToken(connector.updatedAt, "builds-token");
  assert.equal(connected.status, 200, await connected.clone().text());
  const current = await read();
  assert.equal(current.status.state, "Connected");
  assert.equal(current.webhook, undefined);
  assert.deepEqual(calls, []);
});

test("a registration that succeeds after a newer connect writes nothing and is deleted at the sender", async (t) => {
  const earlierHeld = Promise.withResolvers<void>();
  const finishEarlier = Promise.withResolvers<void>();
  t.after(() => finishEarlier.resolve());
  const { world, calls, connector, setToken, peek, read } = await webhookSender(t, true, async (token) => {
    if (token === "Bearer later-token") return Response.json({ id: "wh_later", secret: SECRET }, { status: 201 });
    earlierHeld.resolve();
    await finishEarlier.promise;
    return Response.json({ id: "wh_earlier", secret: SECRET }, { status: 201 });
  });

  const earlier = setToken(connector.updatedAt, "earlier-token");
  await earlierHeld.promise;
  const later = await setToken((await peek()).updatedAt, "later-token");
  assert.equal(later.status, 200, await later.clone().text());
  finishEarlier.resolve();
  assert.equal((await earlier).status, 200);

  assert.deepEqual(
    calls.map(({ method, path, token }) => [method, path, token]),
    [
      ["POST", "/webhooks", "Bearer earlier-token"],
      ["POST", "/webhooks", "Bearer later-token"],
      ["DELETE", "/webhooks/wh_earlier", "Bearer earlier-token"],
    ],
  );
  assert.equal((await read()).webhook?.state, "Registered");
  assert.equal(
    world.tenantSql().exec("SELECT registration_id FROM connector_webhook_registrations").one().registration_id,
    "wh_later",
  );
});

test("a registration that fails after a newer connect writes nothing", async (t) => {
  const earlierHeld = Promise.withResolvers<void>();
  const finishEarlier = Promise.withResolvers<void>();
  t.after(() => finishEarlier.resolve());
  const { world, calls, connector, setToken, peek, read } = await webhookSender(t, true, async (token) => {
    if (token === "Bearer later-token") return Response.json({ id: "wh_later", secret: SECRET }, { status: 201 });
    earlierHeld.resolve();
    await finishEarlier.promise;
    return new Response("down", { status: 500 });
  });

  const earlier = setToken(connector.updatedAt, "earlier-token");
  await earlierHeld.promise;
  const later = await setToken((await peek()).updatedAt, "later-token");
  assert.equal(later.status, 200, await later.clone().text());
  finishEarlier.resolve();
  assert.equal((await earlier).status, 200);

  assert.deepEqual(
    calls.map(({ method, token }) => [method, token]),
    [
      ["POST", "Bearer earlier-token"],
      ["POST", "Bearer later-token"],
    ],
  );
  assert.equal((await read()).webhook?.state, "Registered");
  assert.deepEqual(world.tenantSql().exec("SELECT detail FROM connector_webhook_failures").toArray(), []);
});

test("a registration still in flight when the credential is cleared during a running turn writes nothing", async (t) => {
  const laterHeld = Promise.withResolvers<void>();
  const finishLater = Promise.withResolvers<void>();
  t.after(() => finishLater.resolve());
  const { world, calls, connector, send, setToken, peek, read } = await webhookSender(t, true, async (token) => {
    if (token === "Bearer first-token") return Response.json({ id: "wh_first", secret: SECRET }, { status: 201 });
    laterHeld.resolve();
    await finishLater.promise;
    return Response.json({ id: "wh_later", secret: SECRET }, { status: 201 });
  });
  const { connectorId } = connector;
  const first = await setToken(connector.updatedAt, "first-token");
  assert.equal(first.status, 200, await first.clone().text());
  const [persona] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.ok(persona);
  const listed = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ connectorIds: [connectorId] }),
  );
  assert.equal(listed.status, 200, await listed.clone().text());
  const host = await world.hostOnline("host-1");
  await world.startSession({ prompt: "work with the connector", tags: [] });
  await host.claims(host.takeOffer());

  const later = setToken((await read()).updatedAt, "later-token");
  await laterHeld.promise;
  const cleared = await send(
    "DELETE",
    `/v1/connectors/${connectorId}/credential?updatedAt=${(await peek()).updatedAt}`,
  );
  assert.equal(cleared.status, 200, await cleared.clone().text());
  finishLater.resolve();
  assert.equal((await later).status, 200);

  assert.deepEqual(
    calls.map(({ method, path, token }) => [method, path, token]),
    [
      ["POST", "/webhooks", "Bearer first-token"],
      ["POST", "/webhooks", "Bearer later-token"],
      ["DELETE", "/webhooks/wh_first", "Bearer later-token"],
      ["DELETE", "/webhooks/wh_later", "Bearer later-token"],
    ],
  );
  const current = await read();
  assert.equal(current.status.state, "Disconnected");
  assert.equal(current.webhook, undefined);
  assert.deepEqual(world.tenantSql().exec("SELECT connector_id FROM connector_webhooks").toArray(), []);
});
