import assert from "node:assert/strict";
import { after, test } from "node:test";
import { dialSigned } from "../../control-plane-test/test/signed-host.ts";
import { claimTurn, finishTurn, type TurnOffer } from "../../control-plane-test/test/turns.ts";
import { baseHoldKey } from "../src/release-prune.ts";
import {
  addConfiguration,
  archive,
  bootedOn,
  buildEach,
  call,
  caller,
  configurationOf,
  enrol,
  env,
  finishBuild,
  harness,
  holdNextCommit,
  host,
  keys,
  merge,
  NOW,
  pass,
  publish,
  push,
  SANDBOX,
  start,
  store,
  supervisorApi,
  tenant,
  unfinished,
} from "./prebuild-host.ts";
import { localRelease } from "./release.ts";

await buildEach(["local-user/sandbox", "local-user/workshop"], false);

after(async () => {
  host.close();
  await harness.close();
});

const assertWaits = async (headSha: string): Promise<void> =>
  assert.deepEqual(await unfinished(), [{ state: "Dispatched", headSha, session: "Stopped" }]);

const prebuildEvents = async (): Promise<unknown[]> =>
  (
    await store(`SELECT json_extract(entry.value, '$.payload.event') AS event
      FROM event_pages JOIN json_each(event_pages.events) AS entry`)
  )
    .map((row) => (row as { event: string }).event)
    .filter((event) => event === "PrebuildStartRefused" || event === "PrebuildFailed");

const fillHost = async (): Promise<[TurnOffer, TurnOffer]> => {
  await start(true);
  await start(true);
  return [await claimTurn(host), await claimTurn(host)];
};

const giveUpBox = async (offer: TurnOffer, other: TurnOffer): Promise<void> => {
  await finishTurn(offer, host);
  await host.beat({ sessionIds: [offer.sessionId, other.sessionId], turnIds: [other.turnId] });
  const { sessionId, boxId } = await host.next("BoxSuspend");
  await host.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
};

test("a build waits its turn for a host that builds prebuilds, and a newer merge moves it to the newest commit", async () => {
  await call("updatePrebuildConfiguration", {
    ...(await configurationOf(SANDBOX.repository)),
    patch: { automaticBuilds: true },
  });
  const [first, second] = await fillHost();
  await assertWaits(await merge("one"));

  await enrol("plain-host", "Amd64");
  const guestProtocol = { guestProtocolOldest: 1, guestProtocolVersion: 1 };
  const plain = dialSigned({ origin: supervisorApi, hostId: "plain-host", key: keys.privateKey, guestProtocol });
  await plain.welcome;
  const newest = await merge("two");
  await assertWaits(newest);
  plain.close();
  await env.DB.prepare("UPDATE hosts SET placement = 'Paused' WHERE host_id = 'plain-host'").run();

  await giveUpBox(first, second);
  const build = await claimTurn(host);
  assert.equal(build.prebuildCommitSha, newest);
  await finishBuild(build);
  assert.deepEqual([await unfinished(), await prebuildEvents()], [[], []]);

  await finishTurn(second, host);
  await archive(second);
  await archive(first);
});

test("a waiting build goes when its branch returns to the built key, and on a pause and a delete", async () => {
  const running = await fillHost();
  await assertWaits(await merge("three"));
  await merge("two");
  assert.deepEqual(await unfinished(), []);

  await assertWaits(await merge("three"));
  const sandbox = await configurationOf(SANDBOX.repository);
  await call("setPrebuildConfigurationStatus", { ...sandbox, status: "Inactive", principalId: "principal" });
  assert.deepEqual(await unfinished(), []);

  const workshop = await configurationOf("local-user/workshop");
  await call("updatePrebuildConfiguration", { ...workshop, patch: { automaticBuilds: true } });
  await assertWaits(await merge("three", "local-user/workshop"));
  await call("deletePrebuildConfiguration", workshop);
  assert.deepEqual(await unfinished(), []);

  assert.deepEqual(
    await store(`SELECT json_extract(t.details, '$.failure.reason') AS reason, json_extract(s.details, '$.due.step') AS next
      FROM turn_records t JOIN session_records s USING (session_id) WHERE s.model = 'prebuild' AND s.state = 'Stopped' AND t.state = 'Failed'`),
    Array(3).fill({ reason: "Cancelled", next: "Archive" }),
  );
  assert.deepEqual(await prebuildEvents(), []);
  for (const offer of running) {
    await finishTurn(offer, host);
    await archive(offer);
  }
});

const newerBase = { ...localRelease().bases[0], imageDigest: "9".repeat(64) };

test("a waiting build keeps its base image after a newer release that rebuilds nothing", async () => {
  const sandbox = await configurationOf(SANDBOX.repository);
  const [first, second] = await fillHost();
  const pushed = push("three");
  await call("updatePrebuildConfiguration", { ...sandbox, patch: { rebuildOnBaseImageChange: false } });
  await call("setPrebuildConfigurationStatus", { ...sandbox, status: "Active", principalId: "principal" });
  await tenant().ring();
  await assertWaits(pushed);

  await call("updatePrebuildSettings", { patch: { keptBaseImages: 1 } });
  await call("baseImageReleased", { releaseVersion: "0.0.51", baseImage: newerBase });
  await giveUpBox(first, second);
  const build = await claimTurn(host);
  assert.equal(bootedOn(build), "b".repeat(64));

  await finishBuild(build);
  await finishTurn(second, host);
  await archive(second);
  await archive(first);
  await store("DELETE FROM prebuild_settings");
  await call("updatePrebuildConfiguration", { ...sandbox, patch: { rebuildOnBaseImageChange: true } });
});

test("a merge that is being read outlives a restart, and the waiting build starts at its commit when room comes first", async () => {
  const [first, second] = await fillHost();
  await assertWaits(await merge("four"));

  const lost = holdNextCommit();
  const interrupted = assert.rejects(merge("five"));
  await lost.asked;
  await assert.rejects(tenant().restart());
  await interrupted;
  lost.answer();
  await tenant().ring();
  const fifth = push("five");
  await assertWaits(fifth);

  const older = holdNextCommit();
  const returned = merge("three");
  await older.asked;
  await call("prebuildPushed", { ...SANDBOX, deliveryId: "newer", now: await pass(1) });
  older.answer();
  await returned;
  await assertWaits(fifth);
  push("five");
  await tenant().ring();
  await assertWaits(fifth);

  const { asked, answer } = holdNextCommit();
  const merged = merge("six");
  await asked;
  await finishTurn(first, host);
  await host.beat({ sessionIds: [first.sessionId, second.sessionId], turnIds: [second.turnId] });
  assert.deepEqual(await store(`SELECT state FROM session_records WHERE session_id = '${first.sessionId}'`), [
    { state: "Idle" },
  ]);
  await archive(first);
  await assertWaits(fifth);

  const sandbox = await configurationOf(SANDBOX.repository);
  await call("updatePrebuildConfiguration", { ...sandbox, patch: { automaticBuilds: false } });
  await publish("0.0.52", newerBase.imageDigest);
  await call("baseImageReleased", { releaseVersion: "0.0.52", baseImage: newerBase, now: await pass(1) });
  answer();
  const newest = await merged;
  await tenant().ring();
  const build = await claimTurn(host);
  assert.deepEqual([build.prebuildCommitSha, bootedOn(build)], [newest, newerBase.imageDigest]);

  await finishBuild(build);
  await finishTurn(second, host);
  await archive(second);
  await publish("0.0.53", "b".repeat(64));
  await call("updatePrebuildConfiguration", { ...sandbox, patch: { automaticBuilds: true } });
});

test("a merge that lands while a host refuses the build is built next", async () => {
  await merge("seven");
  const { turnId } = await claimTurn(host);
  const newest = await merge("eight");
  const failedAt = new Date(NOW).toISOString();
  await host.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  await tenant().ring();
  const build = await claimTurn(host);
  assert.equal(build.prebuildCommitSha, newest);
  await finishBuild(build);

  await call("setPrebuildConfigurationStatus", {
    ...(await configurationOf(SANDBOX.repository)),
    status: "Active",
    principalId: "principal",
  });
  await tenant().ring();
});

test("a later turn that is cancelled while the build runs leaves the build to finish", async () => {
  const build = await claimTurn(host);
  const { sessionId } = build;
  const { sent } = (await call("sendTurn", { sessionId, send: { prompt: "Later" }, hosts: [], caller })) as {
    sent: { turn: { turnId: string } };
  };
  await call("cancelTurn", { turnId: sent.turn.turnId, cancelledBy: "an Owner" });
  await finishBuild(build);
  assert.deepEqual(await store(`SELECT state FROM prebuild_records WHERE session_id = '${sessionId}'`), [
    { state: "Done" },
  ]);
});

test("no base image stays held when the last configuration goes while its branch is read, or while a release lands during its delete", async () => {
  const [current, recorded, next] = ["b".repeat(64), newerBase.imageDigest, "7".repeat(64)];
  const held = async (): Promise<unknown> => ({
    rows: await store("SELECT image_digest FROM prebuild_base_images"),
    current: await env.RELEASES.head(baseHoldKey(current, "tenant")),
    recorded: await env.RELEASES.head(baseHoldKey(recorded, "tenant")),
    next: await env.RELEASES.head(baseHoldKey(next, "tenant")),
  });
  const sandbox = await configurationOf(SANDBOX.repository);
  const { asked, answer } = holdNextCommit();
  const merged = merge("eleven");
  await asked;
  await call("deletePrebuildConfiguration", sandbox);
  answer();
  await merged;
  assert.deepEqual(await held(), { rows: [], current: null, recorded: null, next: null });

  await addConfiguration(SANDBOX.repository, true);
  await call("baseImageReleased", { releaseVersion: "0.0.53", baseImage: newerBase });
  await tenant().holdDrop();
  const deleted = call("deletePrebuildConfiguration", sandbox);
  await tenant().dropLanded();
  await call("baseImageReleased", { releaseVersion: "0.0.54", baseImage: newerBase });
  await call("baseImageReleased", { releaseVersion: "0.0.55", baseImage: { ...newerBase, imageDigest: next } });
  await tenant().finishDrop();
  await deleted;
  assert.deepEqual(await held(), { rows: [], current: null, recorded: null, next: null });
});
