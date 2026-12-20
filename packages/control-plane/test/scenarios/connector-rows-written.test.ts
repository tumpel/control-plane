import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorAuthorizationSchema, ConnectorSchema } from "@tumpel/schemas";
import { CALLBACK_BUDGET_MS, CALLBACK_PATH } from "../../src/connector-oauth.ts";
import { RESOURCE, SERVER, served } from "../oauth-provider.ts";
import { World } from "./harness/world.ts";

const PROVIDER = served({
  "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": RESOURCE,
  "https://auth.example.com/.well-known/oauth-authorization-server": { status: 200, body: SERVER },
  "https://auth.example.com/register": { status: 201, body: { client_id: "tumpel-client" } },
  "https://auth.example.com/token": {
    status: 200,
    body: { access_token: "drive-access", refresh_token: "drive-refresh", expires_in: 3600 },
  },
});

test("connector authorize, expiry, disconnect and delete preserve tenant rows written", async (t) => {
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.startsWith("https://mcp.example.com/") || url.startsWith("https://auth.example.com/")
      ? PROVIDER(url, init ?? {})
      : outbound(input, init);
  });
  const world = await World.open();
  t.after(() => world.close());
  const written: Record<string, number> = {};
  const measure = async <Result>(step: string, run: () => Promise<Result>): Promise<Result> => {
    const before = world.tenantRowsWritten();
    const result = await run();
    written[step] = world.tenantRowsWritten() - before;
    return result;
  };
  const owner = async (method: string, path: string, status: number, body?: unknown) => {
    const response = await world.fetch(
      world.owner,
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body),
    );
    assert.equal(response.status, status, await response.clone().text());
    return response;
  };
  const connector = async (connectorId: string) =>
    ConnectorSchema.parse(await (await owner("GET", `/v1/connectors/${connectorId}`, 200)).json());
  const authorize = async (connectorId: string) => {
    const { updatedAt } = await connector(connectorId);
    const started = await owner("POST", `/v1/oauth-connectors/${connectorId}/authorize?updatedAt=${updatedAt}`, 200);
    const state = new URL(ConnectorAuthorizationSchema.parse(await started.json()).authorizeUrl).searchParams.get(
      "state",
    );
    assert.ok(state);
    return state;
  };
  const callback = (state: string) =>
    world.request(`${CALLBACK_PATH}?code=drive-code&state=${encodeURIComponent(state)}&iss=https://auth.example.com`);

  const drive = await measure("createOAuth", () =>
    owner("POST", "/v1/oauth-connectors", 200, { name: "drive", url: "https://mcp.example.com/mcp" }),
  );
  const { connectorId } = ConnectorSchema.parse(await drive.json());
  const state = await measure("authorize", () => authorize(connectorId));
  const connected = await measure("callback", () => callback(state));
  assert.equal(connected.status, 200, await connected.clone().text());
  assert.equal((await connector(connectorId)).status.state, "Connected");

  const { updatedAt } = await connector(connectorId);
  await measure("disconnect", () =>
    owner("DELETE", `/v1/connectors/${connectorId}/credential?updatedAt=${updatedAt}`, 200),
  );
  assert.equal((await connector(connectorId)).status.state, "Disconnected");

  const lapsing = await authorize(connectorId);
  await world.tick(CALLBACK_BUDGET_MS + 1);
  const lapsed = await measure("readLapsed", () => connector(connectorId));
  assert.equal(lapsed.status.state, "Disconnected");
  const expired = await measure("expiredCallback", () => callback(lapsing));
  assert.equal(expired.status, 400, await expired.clone().text());
  assert.match(await expired.text(), /after the 10 minutes an authorization lasts/);

  const notes = await measure("createStatic", () =>
    owner("POST", "/v1/static-connectors", 200, { name: "notes", url: "https://notes.example.com/mcp" }),
  );
  const created = ConnectorSchema.parse(await notes.json());
  const stored = await measure("setToken", () =>
    owner("PUT", `/v1/static-connectors/${created.connectorId}/token?updatedAt=${created.updatedAt}`, 200, {
      value: "notes-token",
    }),
  );
  const current = ConnectorSchema.parse(await stored.json());
  assert.equal(current.status.state, "Connected");
  await measure("delete", () =>
    owner("DELETE", `/v1/connectors/${created.connectorId}?updatedAt=${current.updatedAt}`, 204),
  );

  assert.deepEqual(written, {
    createOAuth: 4,
    authorize: 4,
    callback: 6,
    disconnect: 4,
    readLapsed: 0,
    expiredCallback: 4,
    createStatic: 4,
    setToken: 3,
    delete: 6,
  });
});
