import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "@tumpel/control-plane-seed/client";

test("GET /healthz answers 200 through the generated client", async () => {
  const { data, response } = await api.GET("/healthz");
  assert.equal(response.status, 200);
  assert.deepEqual(data, { status: "Ok" });
});
