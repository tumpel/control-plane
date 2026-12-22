import assert from "node:assert/strict";
import { test } from "node:test";
import { stepDue } from "./session-lifecycle.ts";

test("a Stopped session with an Active subscription is not archived when its stopped timeout fires", () => {
  assert.equal(stepDue("Archive", { state: "Stopped", turnInFlight: false, subscribed: true }), false);
});

test("a Stopped session is archived once it holds no Active subscription", () => {
  assert.equal(stepDue("Archive", { state: "Stopped", turnInFlight: false, subscribed: false }), true);
});

test("an Active subscription holds only the archive step", () => {
  assert.equal(stepDue("Suspend", { state: "Idle", turnInFlight: false, subscribed: true }), true);
  assert.equal(stepDue("Stop", { state: "Suspended", turnInFlight: false, subscribed: true }), true);
});
