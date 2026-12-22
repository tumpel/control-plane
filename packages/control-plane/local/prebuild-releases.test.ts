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
import { runTurn, storeSnapshot } from "../../control-plane-test/test/turns.ts";
import { linkInstallation, storeApp } from "../src/github-store.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { baseManifestKey, CURRENT_RELEASE_KEY } from "../src/releases.ts";
import { type Bucket, listenBlockStore } from "./block-store.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { localBaseManifest, localRelease } from "./release.ts";

type LocalEnv = {
  DB: D1Database;
  STORE: Bucket;
  R2_BUCKET_NAME: string;
  RELEASES: Bucket;
  TENANT: { getByName(name: string): { handle(request: object): Promise<object>; ring(): Promise<void> } };
};

const SECRETS_KEK = randomBytes(32).toString("base64");
const NOW = Date.UTC(2100, 0);
const root = fileURLToPath(new URL("..", import.meta.url));
const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
const buckets = Promise.withResolvers<Record<string, Bucket>>();
const blockStore = await listenBlockStore(buckets.promise);
const { origin: gitHub } = await listenGitHubStub();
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

const store = async (statement: string): Promise<unknown[]> =>
  (await worker.getDurableObjectStorage("TENANT", { name: "tenant" })).exec(statement);

const builds = (): Promise<unknown[]> =>
  store(`SELECT repository, guest_image_digest AS base, json_extract(started_by, '$.kind') AS startedBy
    FROM prebuild_records JOIN prebuild_configurations USING (prebuild_configuration_id)
    ORDER BY base, repository`);

const publish = async (releaseVersion: string, imageDigest: string): Promise<object | undefined> => {
  const put = (key: string, value: object) => env.RELEASES.put(key, new TextEncoder().encode(JSON.stringify(value)));
  const release = localRelease();
  const bases = release.bases.map((base) => ({ ...base, imageDigest }));
  for (const base of bases) await put(baseManifestKey(base), { ...localBaseManifest(), imageDigest });
  await put(CURRENT_RELEASE_KEY, { ...release, releaseVersion, bases });
  return bases[0];
};

const call = async (operation: string, input: object): Promise<void> => {
  const request = {
    tenantApiVersion: TenantApiProtocol.Version,
    operation,
    input: { tenantId: "tenant", now: NOW, ...input },
  };
  const answer = await env.TENANT.getByName("tenant").handle(request);
  assert.ok("result" in answer, JSON.stringify(answer));
};

const release = async (releaseVersion: string, imageDigest: string): Promise<void> => {
  const baseImage = await publish(releaseVersion, imageDigest);
  await call("baseImageReleased", { releaseVersion, baseImage });
  await env.TENANT.getByName("tenant").ring();
};

const finishBuild = async (): Promise<void> => {
  await runTurn(host);
  await storeSnapshot(host);
  const { sessionId, boxId } = await host.next("BoxTeardown");
  await host.send({ type: "BoxGone", sessionId, boxId });
};

before(async () => {
  const { url } = await harness.listen();
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
  buckets.resolve({ [env.R2_BUCKET_NAME]: env.STORE });
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)"),
    env.DB.prepare(
      `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
       VALUES ('host', 'tenant', 'host', 'Enrolled', 'Amd64', 8, 68719476736, '${publicKey}', '1', 1, 1)`,
    ),
  ]);
  await (await worker.getDurableObjectStorage("HOST", { name: "host" })).exec(
    `INSERT INTO host (host_id, public_key, revoked) VALUES ('host', '${publicKey}', 0)`,
  );
  const app = await (await fetch(`${gitHub}/app-manifests/code/conversions`, { method: "POST" })).json();
  await storeApp(env.DB, keyStoreOf({ SECRETS_KEK }), app, null, 1);
  await linkInstallation(env.DB, "tenant", { id: 2001, account: { id: 1001, login: "local-user", type: "User" } }, 1);
  const guestProtocol = { guestProtocolOldest: GuestProtocol.Oldest, guestProtocolVersion: GuestProtocol.Version };
  host = dial({ origin: url.href, hostId: "host", key: keys.privateKey, guestProtocol });
  await host.welcome;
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
