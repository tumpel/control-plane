import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorSchema } from "@tumpel/schemas";
import { Webhook } from "standardwebhooks";
import { TENANT_ID, World } from "./harness/world.ts";

test("the recall receiver refuses a delivery whose signature does not match the body", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const origin = "https://recall.example.com";
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/static-connectors",
    JSON.stringify({ name: "recall", url: `${origin}/mcp` }),
  );
  const { connectorId } = ConnectorSchema.parse(await created.json());
  const secret = `whsec_${Buffer.from("scenario signing key").toString("base64")}`;
  world.tenantSql().exec(
    `INSERT INTO recall_webhooks (connector_id, origin, account_id, webhook_id, secret, cursor)
    VALUES (?, ?, 'account-one', 'whk_one', ?, 0)`,
    connectorId,
    origin,
    secret,
  );
  const path = `/v1/recall/webhook/${TENANT_ID}/${connectorId}`;
  const timestamp = new Date();
  const payload = JSON.stringify({ type: "item.noted", timestamp: timestamp.toISOString(), data: { seq: 1 } });
  const headers = {
    "webhook-id": "msg_whk_one_1",
    "webhook-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
    "webhook-signature": new Webhook(secret).sign("msg_whk_one_1", timestamp, payload),
  };
  const bad = await world.request(path, { method: "POST", headers, body: payload.replace('"seq":1', '"seq":2') });
  assert.equal(bad.status, 401);
  const good = await world.request(path, { method: "POST", headers, body: payload });
  assert.equal(good.status, 204);
});
