import assert from "node:assert/strict";
import { test } from "node:test";
import { ProblemSchema } from "@tumpel/schemas";
import { LIMITS, World } from "./harness/world.ts";

const DASHBOARD = "https://app.scenario.test";

test("a dashboard write the database rejects answers 500 UnexpectedFault with CORS and logs the error", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  world.tenantSql().exec(`CREATE TRIGGER reject_secret_set BEFORE INSERT ON secret_sets
    BEGIN SELECT RAISE(ABORT, 'secret set insert refused'); END`);
  const logged = t.mock.method(console, "error");

  const response = await world.request("/v1/secret-sets", {
    method: "POST",
    headers: {
      authorization: `Bearer ${world.owner.token}`,
      origin: DASHBOARD,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "rejected", secrets: [] }),
  });

  assert.equal(response.status, 500);
  assert.equal(response.headers.get("access-control-allow-origin"), DASHBOARD);
  const body = ProblemSchema.parse(await response.json());
  assert.equal(body.code, "UnexpectedFault");
  assert.equal(
    body.detail,
    "the control plane met an unexpected Error while it served this request; the operator's logs hold the error",
  );
  const fault = logged.mock.calls.find((call) => call.arguments[0] === "UnexpectedFault")?.arguments[1];
  assert.match(String(fault), /secret set insert refused/);
});

test("a dashboard request under limits the deployed config rejects answers 500 UnexpectedFault with CORS", async (t) => {
  const limits = { ...LIMITS, ceiling: { ...LIMITS.ceiling } };
  const world = await World.open({ limits });
  t.after(() => world.close());
  limits.ceiling.writesPerMinute = LIMITS.writesPerMinute + 1;
  const logged = t.mock.method(console, "error");

  const response = await world.request("/v1/personas", {
    headers: { authorization: `Bearer ${world.owner.token}`, origin: DASHBOARD },
  });

  assert.equal(response.status, 500);
  assert.equal(response.headers.get("access-control-allow-origin"), DASHBOARD);
  assert.equal(ProblemSchema.parse(await response.json()).code, "UnexpectedFault");
  const fault = logged.mock.calls.find((call) => call.arguments[0] === "UnexpectedFault")?.arguments[1];
  assert.match(String(fault), /TUMPEL_LIMITS has a ceiling the edge rate limiters never let a tenant reach/);
});
