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

const MINUTE_MS = 60_000;
const LOW_MEMORY_MIB = 4018;
const DEPLOY_DRAIN_KEY = "deploy-drain.json";

const stateOf = async (repository: string): Promise<unknown> =>
  (
    await store(
      `SELECT state, host_faults AS hostFaults FROM prebuild_configurations WHERE repository = '${repository}'`,
    )
  )[0];

const dueRead = async (): Promise<unknown> =>
  (await store("SELECT json_extract(started_by, '$.kind') AS startedBy, due_at AS dueAt FROM prebuild_key_reads"))[0];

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

const passToRebuild = async (ms: number): Promise<void> => {
  await env.HOST.getByName("host").pass(ms, "host");
  await host.beat({ sessionIds: [], turnIds: [] });
  await tenant().ring();
};

test("an evicted build leaves its repository open and is built again by itself, later after each eviction", async () => {
  const headSha = await merge("evicted");
  const now = await env.HOST.getByName("host").pass(0, "host");
  const first = await claimTurn(host);
  await evict(first);
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 1 });
  assert.deepEqual(await dueRead(), { startedBy: "Merge", dueAt: now + MINUTE_MS });
  assert.deepEqual(await unfinished(), []);
  const { detail, fix } = await failureOf(first);
  assert.match(detail, /failed Evicted: .* evicted the session's box while the turn ran$/);
  assert.match(fix, new RegExp(`Tumpel builds it again after ${new Date(now + MINUTE_MS).toISOString()}`));

  const sessionId = await start(false);
  const started = await claimTurn(host);
  assert.deepEqual([started.sessionId, started.prebuildLayers.length], [sessionId, 1]);
  await finishTurn(started, host);
  await archive(started);

  await passToRebuild(MINUTE_MS);
  const second = await claimTurn(host);
  assert.equal(second.prebuildCommitSha, headSha);
  await evict(second);
  assert.deepEqual(await dueRead(), { startedBy: "Merge", dueAt: now + 3 * MINUTE_MS });

  await passToRebuild(2 * MINUTE_MS);
  await finishBuild();
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 0 });
});

test("a build that keeps losing its host stops for a person to see, and its repository stays open", async () => {
  await merge("unlucky");
  await store("UPDATE prebuild_configurations SET host_faults = 10 WHERE repository = 'local-user/sandbox'");
  const build = await claimTurn(host);
  await evict(build);
  assert.deepEqual([await dueRead(), await unfinished()], [undefined, []]);
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 0 });
  assert.match((await failureOf(build)).fix, /used up its 10 tries .* Repair the host/);
});

test("a rebuild that a draining deploy refuses is tried again later, and an ordinary merge is not", async () => {
  await env.RELEASES.put(DEPLOY_DRAIN_KEY, new Uint8Array());
  await merge("ordinary");
  assert.deepEqual([await dueRead(), await unfinished()], [undefined, []]);
  await env.RELEASES.delete(DEPLOY_DRAIN_KEY);
  await env.HOST.getByName("host").pass(1, "host");
  await merge("drained");
  const build = await claimTurn(host);
  await evict(build);

  await env.RELEASES.put(DEPLOY_DRAIN_KEY, new Uint8Array());
  const headSha = await merge("newer");
  const now = await env.HOST.getByName("host").pass(0, "host");
  assert.deepEqual(await dueRead(), { startedBy: "Merge", dueAt: now + 2 * MINUTE_MS });
  await passToRebuild(2 * MINUTE_MS);
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 3 });
  assert.deepEqual(await dueRead(), { startedBy: "Merge", dueAt: now + 6 * MINUTE_MS });
  const dueAt = new Date(now + 6 * MINUTE_MS).toISOString();
  assert.match(
    (await failureOf(build)).fix,
    new RegExp(`build it again after ${dueAt}\\. .* did not start: .*Draining`),
  );
  await env.RELEASES.delete(DEPLOY_DRAIN_KEY);

  const sandbox = await configurationOf(SANDBOX.repository);
  await call("updatePrebuildConfiguration", { ...sandbox, patch: { automaticBuilds: false } });
  await passToRebuild(4 * MINUTE_MS);
  await call("updatePrebuildConfiguration", { ...sandbox, patch: { automaticBuilds: true } });
  const rebuilt = await claimTurn(host);
  assert.equal(rebuilt.prebuildCommitSha, headSha);
  await finishBuild(rebuilt);
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 0 });
});

test("a rebuild that keeps being refused stops at the same limit and says why", async () => {
  await merge("refused");
  const build = await claimTurn(host);
  await evict(build);
  await store("UPDATE prebuild_configurations SET host_faults = 10 WHERE repository = 'local-user/sandbox'");
  await env.RELEASES.put(DEPLOY_DRAIN_KEY, new Uint8Array());
  await merge("refused again");
  await env.RELEASES.delete(DEPLOY_DRAIN_KEY);
  assert.equal(await dueRead(), undefined);
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 0 });
  assert.match((await failureOf(build)).fix, /used up its 10 tries .* set the configuration Active: .*Draining/);
});

test("an Owner's rebuild that loses its host stays asked for when a merge with the same inputs landed meanwhile", async () => {
  const sandbox = await configurationOf(SANDBOX.repository);
  await call("setPrebuildConfigurationStatus", { ...sandbox, status: "Active", principalId: "principal" });
  await tenant().ring();
  await finishBuild();
  await call("setPrebuildConfigurationStatus", { ...sandbox, status: "Active", principalId: "principal" });
  await tenant().ring();
  const build = await claimTurn(host);
  await merge("unlucky");
  await evict(build);
  assert.deepEqual(await dueRead(), { startedBy: "Person", dueAt: NOW });
  await passToRebuild(0);
  await finishBuild();
});

test("a build whose host was away, whose box never answered or whose layer was not stored is built again too", async () => {
  await merge("away");
  const lost = await claimTurn(host);
  host.close();
  await reconnect("host", host.received());
  await host.beat({ sessionIds: [], turnIds: [] });
  assert.match((await failureOf(lost)).detail, /failed BoxLost/);
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 1 });

  await passToRebuild(MINUTE_MS);
  const silent = await claimTurn(host);
  await failBuild(silent, "NoFirstOutput");
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 2 });
  await archive(silent);

  await passToRebuild(2 * MINUTE_MS);
  const unstored = await claimTurn(host);
  await completeTurn(unstored, host);
  const { snapshotId } = await host.next("SnapshotRequest");
  const failedAt = new Date(NOW).toISOString();
  const detail = "the upload URLs expired";
  await host.send({ type: "SnapshotFailed", snapshotId, reason: "UploadExpired", detail, failedAt });
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 3 });
  await storeSnapshot(host, "half a layer");
  await archive(unstored);

  await passToRebuild(4 * MINUTE_MS);
  await finishBuild();
});

test("a build that fails by itself still closes its repository until an Owner sets it Active", async () => {
  await merge("broken");
  const build = await claimTurn(host);
  await failBuild(build, "HarnessExited");
  assert.deepEqual(
    [await stateOf(SANDBOX.repository), await dueRead()],
    [{ state: "Failing", hostFaults: 0 }, undefined],
  );
  assert.match((await failureOf(build)).fix, /Read the build log/);
  assert.equal((await askStart(false)).kind, "PrebuildFailing");
  await archive(build);

  const sandbox = await configurationOf(SANDBOX.repository);
  await call("setPrebuildConfigurationStatus", { ...sandbox, status: "Active", principalId: "principal" });
  await tenant().ring();
  await finishBuild();
});

test("a build whose only host is revoked is tried again until another host builds it", async () => {
  const sandbox = await configurationOf(SANDBOX.repository);
  await call("setPrebuildConfigurationStatus", { ...sandbox, status: "Active", principalId: "principal" });
  await tenant().ring();
  const build = await claimTurn(host);
  const now = await env.HOST.getByName("host").pass(0, "host");
  await env.DB.prepare("UPDATE hosts SET state = 'Revoked' WHERE host_id = 'host'").run();
  await call("revokeHost", { hostId: "host", hostName: "host", drainUntil: now, alreadyRevoked: false });
  host.close();
  assert.match((await failureOf(build)).detail, /failed HostRevoked/);
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 1 });

  await env.HOST.getByName("host").pass(MINUTE_MS, "host");
  await tenant().ring();
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 2 });
  assert.match((await failureOf(build)).fix, /did not start: no Amd64 host/);

  await enrol("second", "Amd64");
  await reconnect("second");
  await passToRebuild(2 * MINUTE_MS);
  await finishBuild();
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 0 });
});
