import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { HostMessage } from "../../control-plane-test/test/channel.ts";
import { goTurn } from "../../control-plane-test/test/turns.ts";
import { env, harness, openTenant, RESULT, supervisorApi } from "./hosted-tenant.ts";

after(() => harness.close());

test("a turn's end that the tenant fails to store gets a 500 and counts once when sent again, and a wrong one gets a 422", async () => {
  const { call, connect, start, store, turnOf } = await openTenant("unstored", ["unstored"]);
  const host = await connect("unstored", [], 0, { origin: supervisorApi, signed: true });
  const at = new Date().toISOString();
  const ends: ((turnId: string) => HostMessage)[] = [
    (turnId) => ({ type: "TurnComplete", turnId, lastLineSeq: 1, completedAt: at }),
    (turnId) => ({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt: at }),
  ];
  for (const endOf of ends) {
    const { turnId } = await goTurn(host, (await start({}, Date.now())).sessionId);
    const end = endOf(turnId);
    await host.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: [RESULT] });
    await store(
      "CREATE TRIGGER refuses_ends BEFORE UPDATE ON turn_records BEGIN SELECT RAISE(ABORT, 'an unknown fault'); END",
    );
    await assert.rejects(host.send(end), /messages got 500/);
    await store("DROP TRIGGER refuses_ends");
    assert.equal((await turnOf(turnId)).state, "Running");

    await assert.rejects(host.send(endOf("nothing")), /messages got 422.*which is not offered to it/);
    await assert.rejects(host.send({ type: end.type, turnId } as HostMessage), /messages got 422.*InvalidRequest/);

    await host.send(end);
    const { snapshotId, storageKey } = await host.next("SnapshotRequest");
    await env.STORE.put(storageKey, "snapshot");
    await host.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  }
  const filter = { events: ["TurnCompleted", "TurnFailed"], sessionId: null, triggerId: null, afterEventId: 0 };
  const { listed } = (await call("listEvents", filter)) as { listed: { page: { events: { event: string }[] } } };
  assert.deepEqual(
    listed.page.events.map(({ event }) => event),
    ["TurnCompleted", "TurnFailed"],
  );
});

test("a snapshot that failed ends its turn when its message is sent again after a fault between the two", async () => {
  const { connect, start, store, turnOf } = await openTenant("unsettled", ["unsettled"]);
  const host = await connect("unsettled", [], 0, { origin: supervisorApi, signed: true });
  const { turnId } = await goTurn(host, (await start({}, Date.now())).sessionId);
  const at = new Date().toISOString();
  await host.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: [RESULT] });
  await host.send({ type: "TurnComplete", turnId, lastLineSeq: 1, completedAt: at });
  const { snapshotId } = await host.next("SnapshotRequest");
  const failed = { type: "SnapshotFailed", snapshotId, reason: "BoxNotFound", detail: "gone", failedAt: at } as const;
  await store(
    "CREATE TRIGGER refuses_ends BEFORE UPDATE ON turn_records WHEN NEW.state = 'Failed' BEGIN SELECT RAISE(ABORT, 'an unknown fault'); END",
  );
  await assert.rejects(host.send(failed), /messages got 500/);
  const stored = "SELECT json_array_length(details, '$.snapshotFailures') AS failures FROM session_records";
  assert.deepEqual([(await turnOf(turnId)).state, await store(stored)], ["Running", [{ failures: 1 }]]);
  await store("DROP TRIGGER refuses_ends");

  await host.send(failed);
  const { state, reason } = await turnOf(turnId);
  assert.deepEqual([state, reason, await store(stored)], ["Failed", "SnapshotNotStored", [{ failures: 1 }]]);
});
