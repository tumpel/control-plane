import assert from "node:assert/strict";
import { test } from "node:test";
import { signIn } from "@tumpel/control-plane-seed/client";

test("a device code approved with the proof's service token signs the device in to the proof tenant", async () => {
  const device = await signIn("device sign-in test");
  const { data, response } = await device.GET("/v1/whoami");
  assert.equal(response.status, 200);
  assert.equal(data?.tenant.name, "Tumpel proof");
});
