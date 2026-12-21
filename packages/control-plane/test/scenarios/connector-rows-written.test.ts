import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConnectorAuthorizationSchema,
  ConnectorSchema,
  PersonaSummarySchema,
  StartedSessionSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { CALLBACK_PATH } from "../../src/connector-oauth.ts";
import { listItems } from "../listed.ts";
import { ConnectorProvider } from "./harness/connector-provider.ts";
import { World } from "./harness/world.ts";

const TokenSchema = z.object({ accessToken: z.string() });

test("connector authorize, token refresh, disconnect and delete write main's tenant rows", async (t) => {
  const provider = await ConnectorProvider.listen();
  const world = await World.open();
  t.after(async () => {
    await world.close();
    await provider.close();
  });
  const host = await world.hostOnline("host-1");
  const owner = (method: string, path: string, body?: unknown) =>
    world.fetch(world.owner, method, path, body === undefined ? undefined : JSON.stringify(body));
  const read = async (connectorId: string) => {
    const response = await owner("GET", `/v1/connectors/${connectorId}`);
    assert.equal(response.status, 200, await response.clone().text());
    return ConnectorSchema.parse(await response.json());
  };

  let before = world.tenantRowsWritten();
  const created = await owner("POST", "/v1/oauth-connectors", { name: "drive", url: provider.url });
  assert.equal(created.status, 200, await created.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 5, "create an OAuth connector");
  const drive = ConnectorSchema.parse(await created.json());

  before = world.tenantRowsWritten();
  const started = await owner(
    "POST",
    `/v1/oauth-connectors/${drive.connectorId}/authorize?updatedAt=${drive.updatedAt}`,
  );
  assert.equal(started.status, 200, await started.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 5, "start an authorization");
  const state = new URL(ConnectorAuthorizationSchema.parse(await started.json()).authorizeUrl).searchParams.get(
    "state",
  );
  assert.ok(state);

  provider.token = () => ({
    status: 200,
    body: { access_token: "issued-access", refresh_token: "issued-refresh", expires_in: 61 },
  });
  before = world.tenantRowsWritten();
  const connected = await world.request(
    `${CALLBACK_PATH}?code=drive-code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(provider.origin)}`,
  );
  assert.equal(connected.status, 200, await connected.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 7, "settle the consent callback");
  assert.equal((await read(drive.connectorId)).status.state, "Connected");

  const listed = await owner("GET", "/v1/personas");
  const [persona] = listItems(PersonaSummarySchema).parse(await listed.json());
  assert.ok(persona);
  const attached = await owner("PATCH", `/v1/personas/${persona.personaId}`, { connectorIds: [drive.connectorId] });
  assert.equal(attached.status, 200, await attached.clone().text());
  const session = await owner("POST", "/v1/sessions", {
    personaId: persona.personaId,
    repository: "https://github.com/acme/app",
    model: "opus",
    prompt: "read the drive",
  });
  assert.equal(session.status, 200, await session.clone().text());
  const { turn } = StartedSessionSchema.parse(await session.json());
  const offer = host.take("TurnOffer");
  assert.ok(offer.type === "TurnOffer");
  assert.equal(offer.turnId, turn.turnId);
  await host.claims(offer);
  const use = offer.credential.connectors.find(({ connectorId }) => connectorId === drive.connectorId);
  assert.ok(use);
  const fetchToken = () =>
    world.request(new URL(use.tokenUrl).pathname, {
      method: "POST",
      headers: { authorization: `Bearer ${use.tokenCredential}` },
    });

  before = world.tenantRowsWritten();
  const fresh = await fetchToken();
  assert.equal(fresh.status, 200, await fresh.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 0, "serve the issued token before it expires");
  assert.equal(TokenSchema.parse(await fresh.json()).accessToken, "issued-access");
  assert.equal(provider.tokenRequests.length, 1);

  provider.token = () => ({ status: 200, body: { access_token: "refreshed-access", expires_in: 61 } });
  await world.passes(61_000);
  before = world.tenantRowsWritten();
  const refreshed = await fetchToken();
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 1, "refresh the token once it expired");
  assert.equal(TokenSchema.parse(await refreshed.json()).accessToken, "refreshed-access");
  assert.equal(provider.tokenRequests.at(-1)?.get("refresh_token"), "issued-refresh");

  provider.token = () => ({ status: 400, body: { error: "invalid_grant" } });
  await world.passes(61_000);
  before = world.tenantRowsWritten();
  const refused = await fetchToken();
  assert.equal(refused.status, 503, await refused.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 4, "drop the refused grant and record RefreshRefused");
  const { status } = await read(drive.connectorId);
  assert.ok(status.state === "AuthorizationFailed", JSON.stringify(status));
  assert.equal(status.reason, "RefreshRefused");

  before = world.tenantRowsWritten();
  const notes = await owner("POST", "/v1/static-connectors", { name: "notes", url: "https://notes.example.com/mcp" });
  assert.equal(notes.status, 200, await notes.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 5, "create a static connector");
  const fresher = ConnectorSchema.parse(await notes.json());

  before = world.tenantRowsWritten();
  const stored = await owner(
    "PUT",
    `/v1/static-connectors/${fresher.connectorId}/token?updatedAt=${fresher.updatedAt}`,
    { value: "notes-token" },
  );
  assert.equal(stored.status, 200, await stored.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 3, "store a static token");
  const holding = ConnectorSchema.parse(await stored.json());
  assert.equal(holding.status.state, "Connected");

  before = world.tenantRowsWritten();
  const cleared = await owner(
    "DELETE",
    `/v1/connectors/${holding.connectorId}/credential?updatedAt=${holding.updatedAt}`,
  );
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 5, "disconnect the static connector");
  const disconnected = ConnectorSchema.parse(await cleared.json());
  assert.equal(disconnected.status.state, "Disconnected");

  before = world.tenantRowsWritten();
  const deleted = await owner("DELETE", `/v1/connectors/${holding.connectorId}?updatedAt=${disconnected.updatedAt}`);
  assert.equal(deleted.status, 204, await deleted.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 6, "delete the static connector");
});
