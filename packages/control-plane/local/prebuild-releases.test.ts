import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { claimTurn, finishTurn, runTurn, type TurnOffer } from "../../control-plane-test/test/turns.ts";
import { CURRENT_RELEASE_KEY, diskImageKeys, RELEASE_CACHE_MS, rootfsKey } from "../src/releases.ts";
import {
  addConfiguration,
  archive,
  bootedOn,
  call,
  caller,
  configurationOf,
  connect,
  enrol,
  env,
  finishBuild,
  harness,
  host,
  NOW,
  personaIds,
  publish,
  release,
  SANDBOX,
  start,
  store,
  tenant,
  worker,
} from "./prebuild-host.ts";
import { localRelease } from "./release.ts";

after(async () => {
  host.close();
  await harness.close();
});

const builds = (): Promise<unknown[]> =>
  store(`SELECT repository, guest_image_digest AS base, json_extract(started_by, '$.kind') AS startedBy
    FROM prebuild_records JOIN prebuild_configurations USING (prebuild_configuration_id)
    ORDER BY base, repository`);

const suspend = async (offer: TurnOffer): Promise<void> => {
  await finishTurn(offer, host);
  await store(`UPDATE session_records SET details = json_set(details, '$.due.dueAt', 1)
    WHERE session_id = '${offer.sessionId}'`);
  await env.TENANT.getByName("tenant").ring();
  const { sessionId, boxId } = await host.next("BoxSuspend");
  await host.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
};

test("a release builds each configuration once per new base image, and none for the same one", async () => {
  const [first, second] = ["a".repeat(64), "b".repeat(64)];
  await publish("0.0.1", first);
  for (const repository of ["local-user/sandbox", "local-user/workshop"]) await addConfiguration(repository, false);
  await env.TENANT.getByName("tenant").ring();
  const onboarding = [
    { repository: "local-user/sandbox", base: first, startedBy: "Onboarding" },
    { repository: "local-user/workshop", base: first, startedBy: "Onboarding" },
  ];
  assert.deepEqual(await builds(), onboarding);
  await finishBuild();
  await finishBuild();

  await release("0.0.2", first);
  await release("0.0.3", first);
  assert.deepEqual(await builds(), onboarding);

  await release("0.0.4", second);
  assert.deepEqual(await builds(), [
    ...onboarding,
    { repository: "local-user/sandbox", base: second, startedBy: "BaseImageRelease" },
    { repository: "local-user/workshop", base: second, startedBy: "BaseImageRelease" },
  ]);
});

test("a release keeps the rebuild an Owner asked for while it waits", async () => {
  await finishBuild();
  await finishBuild();
  const [sandbox] = await store(
    "SELECT prebuild_configuration_id AS prebuildConfigurationId FROM prebuild_configurations WHERE repository = 'local-user/sandbox'",
  );
  await call("setPrebuildConfigurationStatus", { ...(sandbox as object), status: "Active", principalId: "principal" });
  await release("0.0.5", "b".repeat(64));
  const running = await store("SELECT started_by FROM prebuild_records WHERE state <> 'Done'");
  assert.deepEqual(running, [{ started_by: '{"kind":"Person","principalId":"principal"}' }]);
});

test("a layer keeps its bytes when its setup session is stopped and archived, and goes when the next build replaces it", async () => {
  const build = await claimTurn(host);
  const layerKey = await finishBuild(build, "the layer");

  await store("CREATE TABLE queued_deletions (storage_key TEXT NOT NULL)");
  await store(`CREATE TRIGGER queued_deletion AFTER INSERT ON snapshot_deletions
    BEGIN INSERT INTO queued_deletions VALUES (NEW.storage_key); END`);
  const { archived } = (await call("archiveSession", { sessionId: build.sessionId })) as { archived: { kind: string } };
  assert.equal(archived.kind, "Archived");
  assert.deepEqual(await store("SELECT storage_key FROM queued_deletions"), []);

  await start(false);
  const booted = await claimTurn(host);
  const [layer] = booted.prebuildLayers;
  assert.ok(layer);
  assert.equal(await (await fetch(layer.downloadUrl)).text(), "the layer");
  await finishTurn(booted, host);
  await archive(booted);

  const configuration = await configurationOf(SANDBOX.repository);
  await call("setPrebuildConfigurationStatus", { ...configuration, status: "Active", principalId: "principal" });
  await tenant().ring();
  await finishBuild();
  const queued = await store("SELECT storage_key FROM queued_deletions WHERE storage_key LIKE '%/layer/%'");
  assert.deepEqual(queued, [{ storage_key: layerKey }]);
});

const wake = async (offer: TurnOffer): Promise<TurnOffer> => {
  await call("sendTurn", { sessionId: offer.sessionId, send: { prompt: "Next" }, hosts: [], caller });
  const woken = await host.next("TurnOffer");
  assert.equal(woken.sessionId, offer.sessionId);
  await host.send({ type: "TurnClaim", turnId: woken.turnId, boxId: woken.boxId, retainedDisk: true });
  await host.next("TurnClaimed");
  await host.send({ type: "TurnRepositoryReady", turnId: woken.turnId });
  await finishTurn(woken, host);
  return woken;
};

test("a suspended session wakes on the base image its disk was booted on after a newer release, also when the last release stored that image", async () => {
  await store("UPDATE prebuild_configurations SET rebuild_on_base_image_change = 0");
  const [booted, newer] = ["b".repeat(64), "c".repeat(64)];
  const suspended: TurnOffer[] = [];
  for (const _ of ["this release", "last release"]) {
    await start(true);
    const first = await claimTurn(host);
    assert.equal(bootedOn(first), booted);
    await suspend(first);
    suspended.push(first);
  }
  const storedBefore = suspended.at(-1)?.sessionId;
  await store(`INSERT INTO session_disk_images SELECT session_id, json_extract(boot, '$.disk') FROM session_records
    WHERE session_id = '${storedBefore}'`);
  await store(`UPDATE session_records SET boot = '{}' WHERE session_id = '${storedBefore}'`);

  await release("0.0.6", newer);
  for (const first of suspended) {
    const woken = await wake(first);
    await archive(woken);
    assert.equal(bootedOn(woken), booted);
  }
});

test("a suspended session wakes on its prebuild's base image after the tenant dropped it", async () => {
  await start(false);
  const first = await claimTurn(host);
  assert.deepEqual([bootedOn(first), first.prebuildLayers.length], ["b".repeat(64), 1]);
  await suspend(first);

  await call("updatePrebuildSettings", { patch: { keptBaseImages: 1 } });
  await release("0.0.7", "d".repeat(64));
  const woken = await wake(first);
  await archive(woken);
  assert.equal(bootedOn(woken), "b".repeat(64));
});

for (const [index, harness] of (["ClaudeCode", "Antigravity"] as const).entries()) {
  test(`a suspended ${harness} session whose base image left the release bucket restores its snapshot on the current one`, async () => {
    const pruned = await release(`0.0.8${index}`, `${index}`.repeat(64));
    await start(true, harness);
    const first = await claimTurn(host);
    assert.equal(bootedOn(first), pruned.imageDigest);
    await suspend(first);

    await release(`0.0.9${index}`, "f".repeat(64));
    await env.RELEASES.delete(rootfsKey(pruned));
    await call("sendTurn", { sessionId: first.sessionId, send: { prompt: "Next" }, hosts: [], caller });
    const { sessionId, boxId } = await host.next("BoxDiscard");
    assert.deepEqual({ sessionId, boxId }, { sessionId: first.sessionId, boxId: first.boxId });
    const withdrawn = await host.next("TurnWithdrawn");
    await host.send({ type: "BoxGone", sessionId, boxId });

    const restored = await runTurn(host);
    await archive(restored);
    assert.deepEqual(
      { on: bootedOn(restored), turnId: restored.turnId, snapshots: restored.snapshots.length },
      { on: "f".repeat(64), turnId: withdrawn.turnId, snapshots: 1 },
    );
  });
}

test("a suspended session whose stored image belongs to an earlier box restores its snapshot on the current image", async () => {
  await start(true);
  const first = await claimTurn(host);
  await suspend(first);
  await store(`UPDATE session_records SET boot = json_set(boot, '$.boxId', 'earlier-box')
    WHERE session_id = '${first.sessionId}'`);

  await release("0.0.92", "e".repeat(64));
  await call("sendTurn", { sessionId: first.sessionId, send: { prompt: "Next" }, hosts: [], caller });
  const { sessionId, boxId } = await host.next("BoxDiscard");
  assert.deepEqual({ sessionId, boxId }, { sessionId: first.sessionId, boxId: first.boxId });
  await host.next("TurnWithdrawn");
  await host.send({ type: "BoxGone", sessionId, boxId });
  const restored = await runTurn(host);
  await archive(restored);
  assert.deepEqual([bootedOn(restored), restored.snapshots.length], ["e".repeat(64), 1]);
});

test("a session that comes back from a host of another architecture boots an image of its own host", async () => {
  await start(true);
  const first = await claimTurn(host);
  await suspend(first);

  const release = localRelease();
  const armImages = release.images.map((image) => ({ ...image, architecture: "Arm64" as const }));
  const bases = release.bases.map((base) => ({ ...base, imageDigest: "f".repeat(64) }));
  const manifest = { ...release, bases, images: [...release.images, ...armImages], releaseVersion: "0.0.10" };
  await env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(JSON.stringify(manifest)));
  const [armImage] = armImages.filter(({ harness }) => harness === "ClaudeCode");
  assert.ok(armImage);
  for (const key of diskImageKeys({ kind: "Full", image: armImage })) await env.RELEASES.put(key, new Uint8Array());
  await env.HOST.getByName("host").pass(RELEASE_CACHE_MS, "host");
  await host.beat({ sessionIds: [], turnIds: [] });
  await enrol("arm-host", "Arm64");
  const arm = connect("arm-host");
  await arm.welcome;

  const refuse = async (on: Channel, reason: "HostUpdating" | "PoolExhausted"): Promise<TurnOffer> => {
    const offer = await on.next("TurnOffer");
    const failedAt = new Date(NOW).toISOString();
    await on.send({ type: "TurnFailed", turnId: offer.turnId, reason, detail: reason, failedAt });
    return offer;
  };
  await call("sendTurn", { sessionId: first.sessionId, send: { prompt: "Next" }, hosts: [], caller });
  await refuse(host, "HostUpdating");
  assert.equal(bootedOn(await refuse(arm, "PoolExhausted")), armImage.imageDigest);
  for (const _ of ["kept", "refused"]) {
    const { sessionId, boxId } = await host.next("BoxDiscard");
    await host.send({ type: "BoxGone", sessionId, boxId });
  }
  const returned = await runTurn(host);
  arm.close();
  await env.DB.prepare("UPDATE hosts SET placement = 'Paused' WHERE host_id = 'arm-host'").run();
  await archive(returned);
  assert.equal(bootedOn(returned), "f".repeat(64));
});

test("a dropped base image fails a fresh boot and sets the configuration Failing", async () => {
  const sessionId = await start(false);
  const { turnId } = await host.next("TurnWithdrawn");
  assert.deepEqual(
    await store(`SELECT turn_id AS turnId, json_extract(details, '$.failure.reason') AS reason FROM turn_records
      WHERE session_id = '${sessionId}'`),
    [{ turnId, reason: "BaseImageGone" }],
  );
  assert.deepEqual(
    await store(`SELECT state, reason FROM prebuild_configurations
      JOIN prebuild_configuration_failures USING (prebuild_configuration_id) WHERE repository = 'local-user/sandbox'`),
    [{ state: "Failing", reason: "BaseImageGone" }],
  );
});

test("under Failing a trigger that starts a session is refused, and one that targets a session runs on the plain base image", async () => {
  const [failed] = await store(
    "SELECT session_id AS sessionId FROM turn_records WHERE json_extract(details, '$.failure.reason') = 'BaseImageGone'",
  );
  const fire = async (name: string, target: object): Promise<{ kind: string; refusal?: { code: string } }> => {
    const { created } = (await call("createTrigger", {
      caller,
      principalId: "principal",
      trigger: {
        name,
        source: { kind: "GitHub", event: "push", conditions: [] },
        personaId: personaIds.ClaudeCode,
        model: "haiku",
        prompt: name,
        ...target,
      },
    })) as { created: { trigger: { triggerId: string } } };
    const { fired } = (await call("triggerFired", {
      triggerId: created.trigger.triggerId,
      deliveryId: name,
      fired: { kind: "Matched", repository: "local-user/sandbox", prompt: name },
    })) as { fired: { kind: string; refusal?: { code: string } } };
    return fired;
  };
  const starting = await fire("starting", {});
  assert.deepEqual([starting.kind, starting.refusal?.code], ["Refused", "PrebuildFailing"]);

  assert.equal((await fire("targeting", failed as object)).kind, "Sent");
  const offer = await runTurn(host);
  assert.deepEqual(
    { on: bootedOn(offer), prompt: offer.prompt, layers: offer.prebuildLayers },
    { on: "f".repeat(64), prompt: "targeting", layers: [] },
  );
});

test("a release published right after another is the one its host and its supervisor download get", async () => {
  const release = localRelease();
  const [supervisor] = release.supervisors;
  for (const [releaseVersion, downloadUrl] of [
    ["0.1.0", "https://releases.example/supervisor-1"],
    ["0.2.0", "https://releases.example/supervisor-2"],
  ]) {
    const manifest = JSON.stringify({ ...release, releaseVersion, supervisors: [{ ...supervisor, downloadUrl }] });
    await env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(manifest));
    const current = await worker.fetch("http://api.localhost/v1/releases/current");
    assert.equal(await current.text(), manifest);
    const download = await worker.fetch("http://api.localhost/v1/releases/supervisor/Amd64", { redirect: "manual" });
    assert.equal(download.headers.get("location"), downloadUrl);
  }
});

test("an install script installs the CLI of the release it was served from after a newer one comes out", async (t) => {
  const downloads = createServer((request, response) => response.end(`binary of ${request.url}`));
  await once(downloads.listen(0, "127.0.0.1"), "listening");
  t.after(() => downloads.close());
  const directory = await mkdtemp(join(tmpdir(), "tumpel-install-"));
  t.after(() => rm(directory, { recursive: true }));
  const origin = `http://127.0.0.1:${(downloads.address() as AddressInfo).port}`;
  const release = localRelease();
  const [cli] = release.clis;
  const sha256 = (binary: string): string => createHash("sha256").update(binary).digest("hex");
  const first = {
    ...cli,
    downloadUrl: `${origin}/first?'$(false)$&`,
    sha256: sha256("binary of /first?'$(false)$&"),
  };
  await env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(JSON.stringify({ ...release, clis: [first] })));
  const script = await (await worker.fetch("http://api.localhost/v1/releases/install.sh")).text();
  const second = { ...cli, downloadUrl: `${origin}/second`, sha256: sha256("binary of /second") };
  await env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(JSON.stringify({ ...release, clis: [second] })));
  await promisify(execFile)("sh", ["-c", script], {
    env: { PATH: process.env.PATH, TUMPEL_INSTALL_DIR: directory },
  });
  assert.equal(await readFile(join(directory, "tumpel"), "utf8"), "binary of /first?'$(false)$&");
});
