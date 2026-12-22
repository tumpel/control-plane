import assert from "node:assert/strict";
import { test } from "node:test";
import { stepDue } from "./session-lifecycle.ts";

test("a Stopped session that awaits a turn is not archived when its stopped timeout fires", () => {
  assert.equal(stepDue("Archive", { state: "Stopped", turnInFlight: false, awaitsTurn: true }), false);
});

test("a Stopped session is archived once it awaits no turn", () => {
  assert.equal(stepDue("Archive", { state: "Stopped", turnInFlight: false, awaitsTurn: false }), true);
});

test("an awaited turn holds only the archive step", () => {
  assert.equal(stepDue("Suspend", { state: "Idle", turnInFlight: false, awaitsTurn: true }), true);
  assert.equal(stepDue("Stop", { state: "Suspended", turnInFlight: false, awaitsTurn: true }), true);
});
