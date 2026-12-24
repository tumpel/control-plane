import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { baseHoldKey } from "../src/release-prune.ts";
import { tenantApi } from "../src/tenant-api.ts";
import {
  answerSnapshot,
  complete,
  dial,
  enrol,
  env,
  failedAt,
  harness,
  pass,
  restart,
  rowsIn,
  runTurn,
  store,
  TURN_DETAILS,
} from "./clocked-host.ts";

after(() => harness.close());

const archiveAndDelete = async (sessionId: string): Promise<void> => {
  await store("CREATE TABLE queued_deletions (storage_key TEXT NOT NULL)");
  await store(`CREATE TRIGGER queued_deletion AFTER INSERT ON snapshot_deletions
    BEGIN INSERT INTO queued_deletions VALUES (NEW.storage_key); END`);
  const input = { tenantId: "tenant", sessionId, now: Date.now() };
  const { archived } = await tenantApi(env.TENANT, "tenant").call("archiveSession", input);
  assert.equal(archived.kind, "Archived");
  const { keys } = await rowsIn(
    "TENANT",
    "tenant",
    "SELECT json_group_array(storage_key) AS keys FROM queued_deletions",
  );
  await store("DROP TRIGGER queued_deletion");
  await store("DROP TABLE queued_deletions");
  for (const storageKey of JSON.parse(String(keys)))
    await env.TENANT.getByName("tenant").deleteSnapshot({ tenantId: "tenant", storageKey });
};

const runBuild = async (id: string): Promise<Channel> => {
  await enrol(id);
  await runTurn(id, id, { result: "Success" });
  await store(`UPDATE session_records SET persona_id = '${id}', model = 'prebuild' WHERE session_id = '${id}'`);
  await store(`UPDATE turn_records SET details = json_set(details, '$.model', 'prebuild') WHERE turn_id = '${id}'`);
  await store(
    `INSERT INTO prebuild_configurations (prebuild_configuration_id, repository, branch, automatic_builds,
       rebuild_on_base_image_change, state, failed_builds, principal_id, onboarded_at, created_at, updated_at)
     VALUES ('${id}', 'https://github.com/a/${id}', 'main', 1, 1, 'Active', 0, 'principal', '${failedAt}', 1, 1)`,
  );
  await store(
    `INSERT INTO prebuild_records VALUES ('${id}', '${id}', '${id}', 'main', '${"c".repeat(40)}', '${"d".repeat(64)}',
       '${"b".repeat(64)}', 'Building', '{"kind":"Person","principalId":"principal"}', '${failedAt}', 1, 1, '{}')`,
  );
  return dial(id);
};

const setStatus = async (id: string, status: "Active" | "Inactive"): Promise<unknown> =>
  tenantApi(env.TENANT, "tenant").call("setPrebuildConfigurationStatus", {
    tenantId: "tenant",
    prebuildConfigurationId: id,
    status,
    principalId: "principal",
    now: await pass(id, 0),
  });

const deleteConfiguration = (id: string): Promise<{ deleted: boolean }> =>
  tenantApi(env.TENANT, "tenant").call("deletePrebuildConfiguration", {
    tenantId: "tenant",
    prebuildConfigurationId: id,
    now: Date.now(),
  });

const prebuildState = (id: string): Promise<Record<string, unknown>> =>
  rowsIn(
    "TENANT",
    "tenant",
    `SELECT (SELECT state FROM prebuild_configurations WHERE prebuild_configuration_id = '${id}') AS configuration,
       (SELECT count(*) FROM prebuild_records WHERE session_id = '${id}') AS builds,
       (SELECT count(*) FROM prebuild_key_reads WHERE prebuild_configuration_id = '${id}') AS reads,
       (SELECT count(*) FROM event_pages JOIN json_each(event_pages.events) AS entry
          WHERE json_extract(entry.value, '$.payload.event') LIKE 'Prebuild%') AS events`,
  );

const refuseTeardown = async (id: string, channel: Channel): Promise<void> => {
  const { boxId } = await channel.next("BoxTeardown");
  await channel.send({
    type: "BoxTeardownFailed",
    sessionId: id,
    boxId,
    reason: "BoxNotStopped",
    detail: "stuck",
    failedAt,
  });
};

const confirmTeardown = async (id: string, channel: Channel): Promise<void> => {
  const { boxId } = await channel.next("BoxTeardown");
  await channel.send({ type: "BoxGone", sessionId: id, boxId });
};

const stopHarness = async (id: string, channel: Channel): Promise<void> => {
  assert.equal((await channel.next("TurnCancel")).turnId, id);
  await channel.send({ type: "TurnFailed", turnId: id, reason: "Cancelled", detail: "cancelled", failedAt });
  const request = await channel.next("SnapshotRequest");
  assert.equal(request.capture, "Work");
  await answerSnapshot(request, channel);
};

for (const [failing, refuse] of Object.entries<(id: string) => Promise<void>>({
  question: (id) => env.HOST.getByName(id).refuseAsk(),
  transcript: () => env.TENANT.getByName("tenant").refuseBucket("STORE", "list"),
  cancel: (id) => env.HOST.getByName(id).refuseCancel(),
})) {
  for (const [action, act, configuration, reads] of [
    ["pause", (id: string) => setStatus(id, "Inactive"), "Inactive", 0],
    ["activate", (id: string) => setStatus(id, "Active"), "Active", 1],
    ["delete", deleteConfiguration, null, 0],
  ] as const) {
    test(`the next ${action} stops a build whose stop failed at the ${failing}, and the build never counts as failed`, {
      timeout: 10_000,
    }, async (t) => {
      const id = `${failing}-${action}`;
      const channel = await runBuild(id);
      t.after(channel.close);
      await refuse(id);
      await assert.rejects(action === "delete" ? deleteConfiguration(id) : setStatus(id, "Inactive"));
      assert.deepEqual(await prebuildState(id), { configuration: "Inactive", builds: 0, reads: 0, events: 0 });

      await act(id);
      assert.deepEqual(await prebuildState(id), { configuration, builds: 0, reads, events: 0 });
      await stopHarness(id, channel);
      await confirmTeardown(id, channel);
      await deleteConfiguration(id);
    });
  }
}

test("a build that finishes after a failed pause publishes nothing, and the next pause tears its box down", async (t) => {
  const id = "finished-build";
  const channel = await runBuild(id);
  t.after(channel.close);
  await env.HOST.getByName(id).refuseAsk();
  await assert.rejects(setStatus(id, "Inactive"));
  await channel.send(complete(id));
  await answerSnapshot(await channel.next("SnapshotRequest"), channel);
  assert.deepEqual(await prebuildState(id), { configuration: "Inactive", builds: 0, reads: 0, events: 0 });

  await setStatus(id, "Inactive");
  assert.equal((await channel.next("BoxTeardown")).sessionId, id);
  assert.deepEqual(await prebuildState(id), { configuration: "Inactive", builds: 0, reads: 0, events: 0 });
  await deleteConfiguration(id);
});

test("a host that reconnects with the box of a stored layer tears it down after its configuration was deleted", async (t) => {
  const id = "stored-layer";
  const first = await runBuild(id);
  await first.send(complete(id));
  await answerSnapshot(await first.next("SnapshotRequest"), first);
  await first.next("BoxTeardown");
  await first.beat({ sessionIds: [id], turnIds: [] });
  first.close();
  assert.deepEqual(await deleteConfiguration(id), { deleted: true });

  const second = await dial(id, first.received());
  t.after(second.close);
  await second.beat({ sessionIds: [id], turnIds: [] });
  await confirmTeardown(id, second);
});

test("a setup session that an older release asked for its layer twice stops when its host reconnects, and keeps the layer", {
  timeout: 10_000,
}, async (t) => {
  const id = "asked-twice";
  const first = await runBuild(id);
  await first.send(complete(id));
  const { type: _type, sessionId: _session, turnId: _turn, ...order } = await first.next("SnapshotRequest");
  await answerSnapshot(order, first);
  await first.next("BoxTeardown");
  await first.beat({ sessionIds: [id], turnIds: [] });
  first.close();
  const { snapshotId, boxId, snapshotSeq, storageKey } = order;
  const repeated = JSON.stringify([{ snapshotId, boxId, snapshotSeq, storageKey, createdAt: 1 }]);
  await store(
    `UPDATE turn_records SET is_open = 1, details = json_set(details, '$.snapshotRequests', json('${repeated}')) WHERE turn_id = '${id}'`,
  );
  await store(
    `UPDATE session_records SET details = json_set(details, '$.openTurnIds', json_array('${id}')) WHERE session_id = '${id}'`,
  );
  await restart("TENANT", "tenant");

  const second = await dial(id, first.received());
  t.after(second.close);
  await confirmTeardown(id, second);
  const { state } = await rowsIn("TENANT", "tenant", `SELECT state FROM session_records WHERE session_id = '${id}'`);
  assert.equal(state, "Stopped");
  await archiveAndDelete(id);
  assert.ok(await env.STORE.head(storageKey));
  await deleteConfiguration(id);
});

test("a layer that an older stop recorded as a failed snapshot outlives the snapshot of a later turn and the archive", async (t) => {
  const id = "given-up";
  const channel = await runBuild(id);
  t.after(channel.close);
  await channel.send(complete(id));
  const { snapshotId, boxId, snapshotSeq, storageKey } = await channel.next("SnapshotRequest");
  await answerSnapshot({ snapshotId, storageKey }, channel);
  await confirmTeardown(id, channel);
  const failure = { snapshotId, turnId: id, boxId, snapshotSeq, storageKey, reason: "NotAnswered", detail: "gave up" };
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('later', '${id}', 1, 'Running', 'Working', 1, '${id}', 'box', 2, 2, 'prompt',
       json_set('${TURN_DETAILS}', '$.previousTurnId', '${id}', '$.result', 'Success'))`,
  );
  await store(
    `UPDATE session_records SET state = 'Running', last_turn_id = 'later', last_turn_state = 'Open',
       details = json_set(details, '$.newestTurnId', 'later', '$.openTurnIds', json_array('later'),
         '$.snapshotFailures', json('${JSON.stringify([{ ...failure, failedAt, createdAt: 1 }])}'))
     WHERE session_id = '${id}'`,
  );
  await restart("TENANT", "tenant");

  await channel.send(complete("later"));
  const next = await channel.next("SnapshotRequest");
  assert.equal(next.snapshotSeq, 2);
  await answerSnapshot(next, channel);
  assert.ok(await env.STORE.head(storageKey));
  await archiveAndDelete(id);
  assert.ok(await env.STORE.head(storageKey));
  assert.equal(await env.STORE.head(next.storageKey), null);
  await deleteConfiguration(id);
});

test("a setup session with a stored layer reads Stopped when its host is revoked before the box is gone", async (t) => {
  const id = "revoked-build";
  const channel = await runBuild(id);
  t.after(channel.close);
  await channel.send(complete(id));
  await answerSnapshot(await channel.next("SnapshotRequest"), channel);
  await channel.next("BoxTeardown");
  await tenantApi(env.TENANT, "tenant").call("revokeHost", {
    tenantId: "tenant",
    hostId: id,
    hostName: id,
    drainUntil: await pass(id, 0),
    alreadyRevoked: false,
  });
  const { state } = await rowsIn("TENANT", "tenant", `SELECT state FROM session_records WHERE session_id = '${id}'`);
  assert.equal(state, "Stopped");
  await deleteConfiguration(id);
});

test("a pause, an activation and a delete after the host failed the teardown each tear the box down again", async (t) => {
  const id = "stuck-box";
  const channel = await runBuild(id);
  t.after(channel.close);
  await setStatus(id, "Inactive");
  await stopHarness(id, channel);
  await refuseTeardown(id, channel);
  for (const status of ["Inactive", "Active", "Active"] as const) {
    await setStatus(id, status);
    await refuseTeardown(id, channel);
  }
  assert.deepEqual(await deleteConfiguration(id), { deleted: true });
  await refuseTeardown(id, channel);
  assert.deepEqual(await deleteConfiguration(id), { deleted: true });
  await confirmTeardown(id, channel);
  assert.deepEqual(await deleteConfiguration(id), { deleted: false });
});

test("a delete that could not drop its base image hold keeps the configuration, and the next delete drops both", async (t) => {
  const id = "held-base";
  const channel = await runBuild(id);
  t.after(channel.close);
  const base = "b".repeat(64);
  await store(`INSERT INTO prebuild_base_images VALUES ('${base}', '${"e".repeat(64)}', '${"f".repeat(64)}', 1)`);
  await env.RELEASES.put(baseHoldKey(base, "tenant"), "{}");
  await env.TENANT.getByName("tenant").refuseBucket("RELEASES", "delete");
  await assert.rejects(deleteConfiguration(id));
  assert.equal((await prebuildState(id)).configuration, "Inactive");

  assert.deepEqual(await deleteConfiguration(id), { deleted: true });
  assert.equal(await env.RELEASES.head(baseHoldKey(base, "tenant")), null);
  assert.equal((await rowsIn("TENANT", "tenant", "SELECT count(*) AS bases FROM prebuild_base_images")).bases, 0);
});
