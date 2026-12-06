import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorSchema, ProblemSchema } from "@tumpel/schemas";
import { ScenarioServer } from "./harness/server.ts";
import { World } from "./harness/world.ts";

test("a different recall account cannot replace the connector credential", async (t) => {
  const provider = await ScenarioServer.listen(async (request) => {
    assert.equal(request.method, "GET");
    assert.equal(new URL(request.url).pathname, "/v2/me");
    assert.equal(request.headers.get("authorization"), "Bearer account-two-token");
    return Response.json({ accountId: "account-two" });
  });
  t.after(() => provider.close());
  const world = await World.open();
  t.after(() => world.close());
  const write = (method: string, path: string, body: unknown) =>
    world.fetch(world.owner, method, path, JSON.stringify(body));
  const created = await write("POST", "/v1/static-connectors", {
    name: "inbox",
    url: "https://recall.example.com/mcp",
  });
  assert.equal(created.status, 200);
  const { connectorId, updatedAt } = ConnectorSchema.parse(await created.json());
  const tokenPath = `/v1/static-connectors/${connectorId}/token`;
  const stored = await write("PUT", `${tokenPath}?updatedAt=${updatedAt}`, { value: "account-one-token" });
  assert.equal(stored.status, 200);
  const current = ConnectorSchema.parse(await stored.json());

  const sql = world.tenantSql();
  sql.exec("UPDATE connector_names SET name = 'recall' WHERE connector_id = ?", connectorId);
  sql.exec("UPDATE static_connectors SET url = ? WHERE connector_id = ?", `${provider.origin}/mcp`, connectorId);
  sql.exec(
    `INSERT INTO recall_webhooks (connector_id, origin, account_id, webhook_id, secret, cursor)
    VALUES (?, ?, 'account-one', 'whk_first', 'signing-secret', 0)`,
    connectorId,
    provider.origin,
  );
  const credential = () => sql.exec("SELECT * FROM static_connector_tokens WHERE connector_id = ?", connectorId).one();
  const before = credential();
  const refused = await write("PUT", `${tokenPath}?updatedAt=${current.updatedAt}`, { value: "account-two-token" });

  assert.equal(refused.status, 409);
  assert.equal(ProblemSchema.parse(await refused.json()).code, "RecallAccountConflict");
  assert.deepEqual(credential(), before);
});
