import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { D1Database } from "@cloudflare/workers-types/index.ts";
import { GuestProtocol, TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { linkInstallation, storeApp } from "../src/github-store.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { baseManifestKey, CURRENT_RELEASE_KEY } from "../src/releases.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { localBaseManifest, localRelease } from "./release.ts";

type LocalEnv = {
  DB: D1Database;
  RELEASES: { put(key: string, value: Uint8Array): Promise<unknown> };
  TENANT: { getByName(name: string): { handle(request: object): Promise<object>; ring(): Promise<void> } };
};

const SECRETS_KEK = randomBytes(32).toString("base64");
const NOW = Date.UTC(2100, 0);
const root = fileURLToPath(new URL("..", import.meta.url));
const gitHub = await listenGitHubStub();
const config = unstable_readConfig({ config: `${root}/wrangler.jsonc` });
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...config,
        main: "local/clocked-worker.ts",
        triggers: { crons: [] },
        vars: { ...config.vars, API_ORIGIN: "http://api.localhost", GITHUB_API_ORIGIN: gitHub, SECRETS_KEK },
      },
    },
  ],
});
const worker = harness.getWorker();
let env: LocalEnv;

const store = async (statement: string): Promise<unknown[]> =>
  (await worker.getDurableObjectStorage("TENANT", { name: "tenant" })).exec(statement);

const builds = (): Promise<unknown[]> =>
  store(`SELECT repository, guest_image_digest AS base, json_extract(started_by, '$.kind') AS startedBy
    FROM configuration_prebuilds JOIN prebuild_configurations USING (prebuild_configuration_id)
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

const finishBuilds = async (): Promise<void> => {
  await store("DELETE FROM configuration_prebuilds WHERE state = 'Done'");
  await store("UPDATE configuration_prebuilds SET state = 'Done'");
};

before(async () => {
  await harness.listen();
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)"),
    env.DB.prepare(
      `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
       VALUES ('host', 'tenant', 'host', 'Enrolled', 'Amd64', 8, 68719476736, 'key', '1', 1, 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO host_guest_protocols (host_id, guest_protocol_oldest, guest_protocol_version)
       VALUES ('host', ${GuestProtocol.Oldest}, ${GuestProtocol.Version})`,
    ),
  ]);
  await store(
    `INSERT INTO host_reports (host_id, box_capacity, channel_protocol, memory_budget_mib, memory_held_mib, memory_available_mib, disk_budget_mib, disk_held_mib, load_average, heard_at, created_at, present)
     VALUES ('host', 50, 60, 65536, 0, 65536, 2000000, 0, 1, 1, 1, 1)`,
  );
  await (await worker.getDurableObjectStorage("HOST", { name: "host" })).exec(
    "INSERT INTO host (host_id, public_key, revoked) VALUES ('host', 'key', 0)",
  );
  const app = await (await fetch(`${gitHub}/app-manifests/code/conversions`, { method: "POST" })).json();
  await storeApp(env.DB, keyStoreOf({ SECRETS_KEK }), app, null, 1);
  await linkInstallation(env.DB, "tenant", { id: 2001, account: { id: 1001, login: "local-user", type: "User" } }, 1);
});

after(() => harness.close());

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
  await finishBuilds();
  await store("UPDATE prebuild_configurations SET state = 'Active'");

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
  await finishBuilds();
  const [sandbox] = await store(
    "SELECT prebuild_configuration_id AS prebuildConfigurationId FROM prebuild_configurations WHERE repository = 'local-user/sandbox'",
  );
  await call("setPrebuildConfigurationStatus", { ...(sandbox as object), status: "Active", principalId: "principal" });
  await release("0.0.5", "b".repeat(64));
  const running = await store("SELECT started_by FROM configuration_prebuilds WHERE state <> 'Done'");
  assert.deepEqual(running, [{ started_by: '{"kind":"Person","principalId":"principal"}' }]);
});
