import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { D1Database } from "@cloudflare/workers-types/index.ts";
import { GuestProtocol, TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { type Channel, dial } from "../../control-plane-test/test/channel.ts";
import {
  claimTurn,
  completeTurn,
  finishTurn,
  runTurn,
  storeSnapshot,
  type TurnOffer,
} from "../../control-plane-test/test/turns.ts";
import { linkInstallation, storeApp } from "../src/github-store.ts";
import { ANTIGRAVITY_VERSION, CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { keyStoreOf } from "../src/key-store.ts";
import {
  baseManifestKey,
  CURRENT_RELEASE_KEY,
  diskImageKeys,
  kernelKey,
  RELEASE_CACHE_MS,
  type ReleaseBaseImage,
  rootfsKey,
} from "../src/releases.ts";
import { type Bucket, listenBlockStore } from "./block-store.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { localBaseManifest, localRelease } from "./release.ts";

type LocalEnv = {
  DB: D1Database;
  STORE: Bucket;
  R2_BUCKET_NAME: string;
  RELEASES: Bucket & { delete(key: string): Promise<void> };
  HOST: { getByName(name: string): { pass(ms: number, hostId: string): Promise<number> } };
  TENANT: {
    getByName(name: string): {
      handle(request: object): Promise<object>;
      ring(): Promise<void>;
      armedAt(): Promise<number | null>;
      restart(): Promise<void>;
    };
  };
};

const SECRETS_KEK = randomBytes(32).toString("base64");
const NOW = Date.UTC(2100, 0);
const root = fileURLToPath(new URL("..", import.meta.url));
const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
const buckets = Promise.withResolvers<Record<string, Bucket>>();
const blockStore = await listenBlockStore(buckets.promise);
const { origin: gitHub, push, holdNextCommit } = await listenGitHubStub();
const config = unstable_readConfig({ config: `${root}/wrangler.jsonc` });
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...config,
        main: "local/clocked-worker.ts",
        triggers: { crons: [] },
        vars: {
          ...config.vars,
          API_ORIGIN: "http://api.localhost",
          DASHBOARD_ORIGIN: "http://dashboard.localhost",
          GITHUB_API_ORIGIN: gitHub,
          R2_STUB_ORIGIN: blockStore,
          SECRETS_KEK,
        },
      },
    },
  ],
});
const worker = harness.getWorker();
let env: LocalEnv;
let host: Channel;
let origin: string;
const personaIds = { ClaudeCode: "", Antigravity: "" };

const enrol = async (hostId: string, architecture: "Amd64" | "Arm64"): Promise<void> => {
  await env.DB.prepare(
    `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
     VALUES ('${hostId}', 'tenant', '${hostId}', 'Enrolled', '${architecture}', 8, 68719476736, '${publicKey}', '1', 1, 1)`,
  ).run();
  await (await worker.getDurableObjectStorage("HOST", { name: hostId })).exec(
    `INSERT INTO host (host_id, public_key, revoked) VALUES ('${hostId}', '${publicKey}', 0)`,
  );
};

const connect = (hostId: string, received = 0): Channel => {
  const guestProtocol = { guestProtocolOldest: GuestProtocol.Oldest, guestProtocolVersion: GuestProtocol.Version };
  return dial({ origin, hostId, key: keys.privateKey, guestProtocol, received });
};

const tenant = () => env.TENANT.getByName("tenant");

const store = async (statement: string): Promise<unknown[]> =>
  (await worker.getDurableObjectStorage("TENANT", { name: "tenant" })).exec(statement);

const builds = (): Promise<unknown[]> =>
  store(`SELECT repository, guest_image_digest AS base, json_extract(started_by, '$.kind') AS startedBy
    FROM prebuild_records JOIN prebuild_configurations USING (prebuild_configuration_id)
    ORDER BY base, repository`);

const publish = async (releaseVersion: string, imageDigest: string): Promise<ReleaseBaseImage | undefined> => {
  const put = (key: string, value: object) => env.RELEASES.put(key, new TextEncoder().encode(JSON.stringify(value)));
  const release = localRelease();
  const bases = release.bases.map((base) => ({ ...base, imageDigest }));
  for (const base of bases) {
    await put(baseManifestKey(base), { ...localBaseManifest(), imageDigest });
    await put(rootfsKey(base), {});
    await put(kernelKey(base), {});
  }
  await put(CURRENT_RELEASE_KEY, { ...release, releaseVersion, bases });
  return bases[0];
};

const call = async (operation: string, input: object): Promise<unknown> => {
  const request = {
    tenantApiVersion: TenantApiProtocol.Version,
    operation,
    input: { tenantId: "tenant", now: NOW, ...input },
  };
  const answer = await env.TENANT.getByName("tenant").handle(request);
  assert.ok("result" in answer, JSON.stringify(answer));
  return answer.result;
};

const release = async (releaseVersion: string, imageDigest: string): Promise<ReleaseBaseImage> => {
  const baseImage = await publish(releaseVersion, imageDigest);
  await env.HOST.getByName("host").pass(RELEASE_CACHE_MS, "host");
  await host.beat({ sessionIds: [], turnIds: [] });
  await call("baseImageReleased", { releaseVersion, baseImage });
  await env.TENANT.getByName("tenant").ring();
  assert.ok(baseImage);
  return baseImage;
};

const finishBuild = async (claimed?: TurnOffer, layer?: string): Promise<string> => {
  await completeTurn(claimed ?? (await claimTurn(host)), host);
  const storageKey = await storeSnapshot(host, layer);
  const { sessionId, boxId } = await host.next("BoxTeardown");
  await host.send({ type: "BoxGone", sessionId, boxId });
  return storageKey;
};

const caller = { kind: "Person", principalId: "principal" };

const askStart = async (
  noPrebuild: boolean,
  harness: "ClaudeCode" | "Antigravity" = "ClaudeCode",
  now = NOW,
): Promise<{ kind: string; started: { session: { sessionId: string } } }> => {
  const { started } = (await call("startSession", {
    now,
    input: {
      principalId: "principal",
      startedBy: caller,
      hosts: [],
      harness,
      harnessVersion: harness === "ClaudeCode" ? CLAUDE_CODE_VERSION : ANTIGRAVITY_VERSION,
      endpoint: "http://api.localhost",
      start: {
        personaId: personaIds[harness],
        repository: "local-user/sandbox",
        model: "haiku",
        prompt: "First",
        noPrebuild,
      },
    },
  })) as { started: { kind: string; started: { session: { sessionId: string } } } };
  return started;
};

const start = async (...input: Parameters<typeof askStart>): Promise<string> =>
  (await askStart(...input)).started.session.sessionId;

const suspend = async (offer: TurnOffer): Promise<void> => {
  await finishTurn(offer, host);
  await store(`UPDATE session_records SET details = json_set(details, '$.due.dueAt', 1)
    WHERE session_id = '${offer.sessionId}'`);
  await env.TENANT.getByName("tenant").ring();
  const { sessionId, boxId } = await host.next("BoxSuspend");
  await host.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
};

const bootedOn = ({ image }: TurnOffer): string =>
  image.kind === "Layered" ? image.base.imageDigest : image.imageDigest;

before(async () => {
  const { url } = await harness.listen();
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
  buckets.resolve({ [env.R2_BUCKET_NAME]: env.STORE });
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)"),
  ]);
  await enrol("host", "Amd64");
  const app = await (await fetch(`${gitHub}/app-manifests/code/conversions`, { method: "POST" })).json();
  await storeApp(env.DB, keyStoreOf({ SECRETS_KEK }), app, null, 1);
  await linkInstallation(env.DB, "tenant", { id: 2001, account: { id: 1001, login: "local-user", type: "User" } }, 1);
  origin = url.href;
  host = connect("host");
  await host.welcome;
  const { written: secretSet } = (await call("createSecretSet", {
    caller,
    secretSet: {
      name: "agent",
      secrets: [
        { kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-local" },
        { kind: "ApiKey", name: "GEMINI_API_KEY", provider: "Google", value: "AIza-local" },
      ],
    },
    githubUser: null,
  })) as { written: { value: { secretSetId: string } } };
  for (const harness of ["ClaudeCode", "Antigravity"] as const) {
    const { written: persona } = (await call("createPersona", {
      caller,
      persona: {
        name: harness,
        harness,
        secretSetIds: [secretSet.value.secretSetId],
        connectorIds: [],
        boxMemoryMib: 2048,
        boxDiskMib: 1024,
        boxRetention: "Auto",
        tumpelMcp: false,
        files: [],
      },
    })) as { written: { value: { personaId: string } } };
    personaIds[harness] = persona.value.personaId;
  }
});

after(async () => {
  host.close();
  await harness.close();
});

test("a release builds each configuration once per new base image, and none for the same one", async () => {
  const [first, second] = ["a".repeat(64), "b".repeat(64)];
  await publish("0.0.1", first);
  for (const repository of ["local-user/sandbox", "local-user/workshop"]) {
    await call("createPrebuildConfiguration", {
      principalId: "principal",
      repository,
      branch: "main",
      secretSetIds: [],
      automaticBuilds: false,
      rebuildOnBaseImageChange: true,
    });
  }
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

const SANDBOX = { repository: "local-user/sandbox", branch: "main" };

const configurationOf = async (repository: string): Promise<object> => {
  const [configuration] = await store(
    `SELECT prebuild_configuration_id AS prebuildConfigurationId FROM prebuild_configurations WHERE repository = '${repository}'`,
  );
  return configuration as object;
};

const merge = async (lockfile: string, repository = SANDBOX.repository): Promise<string> => {
  const headSha = push(lockfile);
  await call("prebuildPushed", { ...SANDBOX, repository, deliveryId: lockfile });
  await env.TENANT.getByName("tenant").ring();
  return headSha;
};

const unfinished = (): Promise<unknown[]> =>
  store(`SELECT b.state, b.head_sha AS headSha, s.state AS session
    FROM prebuild_records b JOIN session_records s USING (session_id) WHERE b.state NOT IN ('Done', 'Failed')`);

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

test("a build waits its turn for a host that builds prebuilds, and a newer merge moves it to the newest commit", async () => {
  await call("updatePrebuildConfiguration", {
    ...(await configurationOf(SANDBOX.repository)),
    patch: { automaticBuilds: true },
  });
  const [first, second] = await fillHost();
  await assertWaits(await merge("one"));

  const later = (await env.HOST.getByName("host").pass(1000, "host")) + 1;
  const elsewhere = await start(true, "ClaudeCode", later);
  await enrol("plain-host", "Amd64");
  const plain = dial({ origin, hostId: "plain-host", key: keys.privateKey, boxCapacity: 1 });
  const taken = await claimTurn(plain);
  assert.equal(taken.sessionId, elsewhere);

  const behind = await start(true, "ClaudeCode", later + 1);
  const newest = await merge("two");
  await assertWaits(newest);

  await giveUpBox(first, second);
  const build = await claimTurn(host);
  assert.equal(build.prebuildCommitSha, newest);
  await finishBuild(build);
  const last = await claimTurn(host);
  assert.equal(last.sessionId, behind);
  assert.deepEqual([await unfinished(), await prebuildEvents()], [[], []]);

  for (const offer of [second, last]) {
    await finishTurn(offer, host);
    await archive(offer);
  }
  await archive(first);
  plain.close();
  await env.DB.prepare("UPDATE hosts SET placement = 'Paused' WHERE host_id = 'plain-host'").run();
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
  await call("prebuildPushed", { ...SANDBOX, deliveryId: "newer", now: NOW + 1 });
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
  await call("baseImageReleased", { releaseVersion: "0.0.52", baseImage: newerBase, now: NOW + 1 });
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

test("a merge that lands while a host refuses the build moves it to the newest commit", async () => {
  const refuse = async (reason: "HostUpdating" | "PoolExhausted", lockfile: string): Promise<[TurnOffer, string]> => {
    const offer = await host.next("TurnOffer");
    const newest = await merge(lockfile);
    const failedAt = new Date(NOW).toISOString();
    await host.send({ type: "TurnFailed", turnId: offer.turnId, reason, detail: reason, failedAt });
    assert.equal(await tenant().armedAt(), NOW);
    await tenant().ring();
    return [offer, newest];
  };
  await merge("seven");
  const [offered, eighth] = await refuse("HostUpdating", "eight");
  const [offeredAgain, ninth] = await refuse("PoolExhausted", "nine");
  assert.deepEqual([offeredAgain.turnId, offeredAgain.prebuildCommitSha], [offered.turnId, eighth]);
  await assertWaits(ninth);

  const sandbox = await configurationOf(SANDBOX.repository);
  for (const status of ["Inactive", "Active"])
    await call("setPrebuildConfigurationStatus", { ...sandbox, status, principalId: "principal" });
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
  host = connect("host", host.received());
  await host.welcome;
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

const archive = async ({ sessionId, boxId }: TurnOffer): Promise<void> => {
  await call("archiveSession", { sessionId });
  await host.next("BoxDiscard");
  await host.send({ type: "BoxGone", sessionId, boxId });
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
  host = connect("second");
  await host.welcome;
  await passToRebuild(2 * MINUTE_MS);
  await finishBuild();
  assert.deepEqual(await stateOf(SANDBOX.repository), { state: "Active", hostFaults: 0 });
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
