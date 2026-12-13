import assert from "node:assert/strict";
import { test } from "node:test";
import { ProblemSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

const DASHBOARD = "https://app.scenario.test";

test("a dashboard request that meets an unexpected fault answers a problem naming it with CORS", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  t.mock.method(world.db, "prepare", () => {
    throw new Error("D1_ERROR: database is locked");
  });

  const response = await world.request("/v1/personas", {
    headers: { authorization: `Bearer ${world.owner.token}`, origin: DASHBOARD },
  });

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("access-control-allow-origin"), DASHBOARD);
  assert.equal(response.headers.get("retry-after"), null);
  const body = ProblemSchema.parse(await response.json());
  assert.equal(body.title, "Unexpected fault");
  assert.match(body.detail, /Error: D1_ERROR: database is locked/);
});
