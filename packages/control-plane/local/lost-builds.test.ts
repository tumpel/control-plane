import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  claimTurn,
  completeTurn,
  finishTurn,
  storeSnapshot,
  type TurnOffer,
} from "../../control-plane-test/test/turns.ts";
import {
  archive,
  askStart,
  buildEach,
  call,
  configurationOf,
  enrol,
  env,
  finishBuild,
  harness,
  host,
  merge,
  NOW,
  reconnect,
  SANDBOX,
  start,
  store,
  tenant,
  unfinished,
} from "./prebuild-host.ts";

await buildEach(["local-user/sandbox"], true);

after(async () => {
  host.close();
  await harness.close();
});

const HOUR_MS = 3_600_000;
const LOW_MEMORY_MIB = 4018;
const DEPLOY_DRAIN_KEY = "deploy-drain.json";

const stateOf = async (repository: string): Promise<unknown> =>
  (await store(`SELECT state FROM prebuild_configurations WHERE repository = '${repository}'`))[0];

const reads = (): Promise<unknown[]> => store("SELECT * FROM prebuild_key_reads");

const failureOf = async ({ sessionId }: TurnOffer): Promise<{ detail: string; fix: string }> => {
  const [build] = await store(
    `SELECT prebuild_id AS prebuildId FROM prebuild_records WHERE session_id = '${sessionId}'`,
  );
  const { failure } = (await call("getPrebuildFailure", build as object)) as {
    failure: { detail: string; fix: string };
  };
  return failure;
};

const failBuild = async ({ turnId }: TurnOffer, reason: "HarnessExited" | "NoFirstOutput"): Promise<void> => {
  await host.send({ type: "TurnFailed", turnId, reason, detail: reason, failedAt: new Date(NOW).toISOString() });
  await storeSnapshot(host, "half a layer");
};

const evict = async (offer: TurnOffer): Promise<void> => {
  const { sessionId, boxId, turnId } = offer;
  await host.beat({ sessionIds: [sessionId], turnIds: [turnId] }, LOW_MEMORY_MIB);
  assert.equal((await host.next("TurnCancel")).turnId, turnId);
  const failedAt = new Date(NOW).toISOString();
  await host.send({ type: "TurnFailed", turnId, reason: "Cancelled", detail: "cancelled", failedAt });
  await storeSnapshot(host, "half a layer");
  await host.next("BoxSuspend");
  await host.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
  await archive(offer);
  await host.beat({ sessionIds: [], turnIds: [] });
};

const activate = async (): Promise<void> => {
  const sandbox = await configurationOf(SANDBOX.repository);
  await call("setPrebuildConfigurationStatus", { ...sandbox, status: "Active", principalId: "principal" });
  await tenant().ring();
};

const passAnHour = async (): Promise<void> => {
  await env.HOST.getByName("host").pass(HOUR_MS, "host");
  await host.beat({ sessionIds: [], turnIds: [] });
  await tenant().ring();
};

test("an evicted build leaves its repository open and waits for the next merge", async () => {
  await merge("evicted");
  const lost = await claimTurn(host);
  await evict(lost);
  const { detail, fix } = await failureOf(lost);
  assert.match(detail, /failed Evicted: .* evicted the session's box while the turn ran$/);
  assert.match(fix, /The next merge builds it, or an Owner sets the configuration Active/);

  await passAnHour();
  assert.deepEqual(
    [await stateOf(SANDBOX.repository), await reads(), await unfinished()],
    [{ state: "Active" }, [], []],
  );
  const sessionId = await start(false);
  const started = await claimTurn(host);
  assert.deepEqual([started.sessionId, started.prebuildLayers.length], [sessionId, 1]);
  await finishTurn(started, host);
  await archive(started);

  const headSha = await merge("evicted");
  const build = await claimTurn(host);
  assert.equal(build.prebuildCommitSha, headSha);
  await finishBuild(build);
});

test("a merge that landed while a build lost its host is built", async () => {
  await merge("lost");
  const lost = await claimTurn(host);
  const headSha = await merge("landed");
  await evict(lost);
  await tenant().ring();
  const build = await claimTurn(host);
  assert.equal(build.prebuildCommitSha, headSha);
  await finishBuild(build);
});

test("a rebuild that the previous release left waiting runs once at its time, and a refusal ends it", async () => {
  await merge("waiting");
  await evict(await claimTurn(host));
  const leave = async (): Promise<void> => {
    const dueAt = (await env.HOST.getByName("host").pass(0, "host")) + HOUR_MS;
    await store(`INSERT INTO prebuild_key_reads (prebuild_configuration_id, started_by, due_at, rebuild)
      SELECT prebuild_configuration_id, '{"kind":"Merge","deliveryId":"waiting"}', ${dueAt}, 1
      FROM prebuild_configurations WHERE repository = 'local-user/sandbox'`);
    await assert.rejects(tenant().restart());
  };
  await leave();
  await env.RELEASES.put(DEPLOY_DRAIN_KEY, new Uint8Array());
  await passAnHour();
  await env.RELEASES.delete(DEPLOY_DRAIN_KEY);
  assert.deepEqual([await reads(), await unfinished()], [[], []]);

  await leave();
  await passAnHour();
  await finishBuild();
  assert.deepEqual(await reads(), []);
});

test("a build that fails by itself still closes its repository until an Owner sets it Active", async () => {
  await merge("broken");
  const build = await claimTurn(host);
  await failBuild(build, "HarnessExited");
  assert.deepEqual([await stateOf(SANDBOX.repository), await reads()], [{ state: "Failing" }, []]);
  assert.match((await failureOf(build)).fix, /Read the build log/);
  assert.equal((await askStart(false)).kind, "PrebuildFailing");
  await archive(build);

  await activate();
  await finishBuild();
});

test("a build whose host was away, whose box never answered, whose layer was not stored or whose host was revoked leaves its repository open", async () => {
  const waits = async (build: TurnOffer, reason: RegExp): Promise<void> => {
    assert.match((await failureOf(build)).detail, reason);
    assert.deepEqual([await stateOf(SANDBOX.repository), await reads()], [{ state: "Active" }, []]);
  };
  await merge("away");
  const lost = await claimTurn(host);
  host.close();
  await reconnect("host", host.received());
  await host.beat({ sessionIds: [], turnIds: [] });
  await waits(lost, /failed BoxLost/);

  await activate();
  const silent = await claimTurn(host);
  await failBuild(silent, "NoFirstOutput");
  await waits(silent, /failed NoFirstOutput/);
  await archive(silent);

  await activate();
  const unstored = await claimTurn(host);
  await completeTurn(unstored, host);
  const { snapshotId } = await host.next("SnapshotRequest");
  const failedAt = new Date(NOW).toISOString();
  const detail = "the upload URLs expired";
  await host.send({ type: "SnapshotFailed", snapshotId, reason: "UploadExpired", detail, failedAt });
  await waits(unstored, /failed UploadExpired/);
  await storeSnapshot(host, "half a layer");
  await archive(unstored);

  await activate();
  const revoked = await claimTurn(host);
  const now = await env.HOST.getByName("host").pass(0, "host");
  await env.DB.prepare("UPDATE hosts SET state = 'Revoked' WHERE host_id = 'host'").run();
  await call("revokeHost", { hostId: "host", hostName: "host", drainUntil: now, alreadyRevoked: false });
  host.close();
  await waits(revoked, /failed HostRevoked/);

  await enrol("second", "Amd64");
  await reconnect("second");
  await activate();
  await finishBuild();
});
