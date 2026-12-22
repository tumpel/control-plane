import assert from "node:assert/strict";
import { test } from "node:test";
import { api, apiUrl } from "@tumpel/control-plane-seed/client";
import { scopePrefix } from "@tumpel/control-plane-seed/run";

test("POST /v1/device/code advertises verification links on the API origin", async () => {
  const { data, response } = await api.POST("/v1/device/code", {
    body: { device_name: `${scopePrefix(import.meta.filename)}device` },
  });
  assert.equal(response.status, 200);
  assert.equal(new URL(data?.verification_uri ?? "").origin, new URL(apiUrl).origin);
  assert.equal(new URL(data?.verification_uri_complete ?? "").origin, new URL(apiUrl).origin);
});
