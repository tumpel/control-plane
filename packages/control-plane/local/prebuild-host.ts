import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { D1Database } from "@cloudflare/workers-types/index.ts";
import { GuestProtocol, TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import type { Channel, HostLine } from "../../control-plane-test/test/channel.ts";
import { dialSigned } from "../../control-plane-test/test/signed-host.ts";
import { claimTurn, completeTurn, storeSnapshot, type TurnOffer } from "../../control-plane-test/test/turns.ts";
import { linkInstallation, storeApp } from "../src/github-store.ts";
import { ANTIGRAVITY_VERSION, CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { keyStoreOf } from "../src/key-store.ts";
import {
  baseManifestKey,
  CURRENT_RELEASE_KEY,
  kernelKey,
  RELEASE_CACHE_MS,
  type ReleaseBaseImage,
  rootfsKey,
} from "../src/releases.ts";
import type { TenantWork } from "../src/work.ts";
import { type Bucket, listenBlockStore } from "./block-store.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { localBaseManifest, localRelease } from "./release.ts";
import { supervisorApiAt } from "./supervisor-api.ts";

type LocalEnv = {
  DB: D1Database;
  STORE: Bucket;
  R2_BUCKET_NAME: string;
  RELEASES: Bucket & { delete(key: string): Promise<void>; head(key: string): Promise<object | null> };
  HOST: { getByName(name: string): { pass(ms: number): Promise<number> } };
  TENANT: {
    getByName(name: string): {
      handle(request: object): Promise<object>;
      ring(): Promise<void>;
      due: TenantWork["due"];
      armedAt(): Promise<number | null>;
      restart(): Promise<void>;
      holdDrop(): Promise<void>;
      dropLanded(): Promise<void>;
      finishDrop(): Promise<void>;
    };
  };
};

const SECRETS_KEK = randomBytes(32).toString("base64");
export const NOW = Date.UTC(2100, 0);
const root = fileURLToPath(new URL("..", import.meta.url));
export const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
const buckets = Promise.withResolvers<Record<string, Bucket>>();
const blockStore = await listenBlockStore(buckets.promise);
export const { origin: gitHub, push, holdNextCommit } = await listenGitHubStub();
const config = unstable_readConfig({ config: `${root}/wrangler.jsonc` });

export const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...config,
        main: "local/clocked-worker.ts",
        services: [],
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
    supervisorApiAt("localhost"),
    { configPath: "../work/wrangler.jsonc" },
  ],
});

export const worker = harness.getWorker();
export const personaIds = { ClaudeCode: "", Antigravity: "" };
const origin = (await harness.listen()).url.href;
export const supervisorApi = origin.replace(new URL(origin).hostname, "localhost");
await worker.applyD1Migrations("DB");
export const env = (await worker.getEnv()) as LocalEnv;
buckets.resolve({ [env.R2_BUCKET_NAME]: env.STORE });

export const enrol = async (hostId: string, architecture: "Amd64" | "Arm64"): Promise<void> => {
  await env.DB.prepare(
    `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
     VALUES ('${hostId}', 'tenant', '${hostId}', 'Enrolled', '${architecture}', 8, 68719476736, '${publicKey}', '1', 1, 1)`,
  ).run();
  await (await worker.getDurableObjectStorage("HOST", { name: hostId })).exec(
    `INSERT INTO host (host_id, public_key, revoked) VALUES ('${hostId}', '${publicKey}', 0)`,
  );
};

export const connect = (hostId: string, line?: HostLine): Channel => {
  const guestProtocol = { guestProtocolOldest: GuestProtocol.Oldest, guestProtocolVersion: GuestProtocol.Version };
  return dialSigned({ origin: supervisorApi, hostId, key: keys.privateKey, guestProtocol, line });
};

export const tenant = () => env.TENANT.getByName("tenant");

export const store = async (statement: string): Promise<unknown[]> =>
  (await worker.getDurableObjectStorage("TENANT", { name: "tenant" })).exec(statement);

export const publish = async (releaseVersion: string, imageDigest: string): Promise<ReleaseBaseImage | undefined> => {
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

export const pass = (ms: number): Promise<number> => env.HOST.getByName("host").pass(ms);

export const call = async (operation: string, input: object): Promise<unknown> => {
  const request = {
    tenantApiVersion: TenantApiProtocol.Version,
    operation,
    input: { tenantId: "tenant", now: await pass(0), ...input },
  };
  const answer = await env.TENANT.getByName("tenant").handle(request);
  assert.ok("result" in answer, JSON.stringify(answer));
  return answer.result;
};

export const release = async (releaseVersion: string, imageDigest: string): Promise<ReleaseBaseImage> => {
  const baseImage = await publish(releaseVersion, imageDigest);
  await pass(RELEASE_CACHE_MS);
  await host.beat({ sessionIds: [], turnIds: [] });
  await call("baseImageReleased", { releaseVersion, baseImage });
  await env.TENANT.getByName("tenant").ring();
  assert.ok(baseImage);
  return baseImage;
};

export const finishBuild = async (claimed?: TurnOffer, layer?: string): Promise<string> => {
  await completeTurn(claimed ?? (await claimTurn(host)), host);
  const storageKey = await storeSnapshot(host, layer);
  const { sessionId, boxId } = await host.next("BoxTeardown");
  await host.send({ type: "BoxGone", sessionId, boxId });
  return storageKey;
};

export const askRefused = async (): Promise<string> => {
  const { sessionId, turnId } = await host.next("TurnStart");
  await host.ready(sessionId);
  await host.next("TurnNotWanted");
  return turnId;
};

export const caller = { kind: "Person", principalId: "principal" };

export const askStart = async (
  noPrebuild: boolean,
  harness: "ClaudeCode" | "Antigravity" = "ClaudeCode",
  now?: number,
): Promise<{ kind: string; started: { session: { sessionId: string } } }> => {
  const { started } = (await call("startSession", {
    ...(now === undefined ? {} : { now }),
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

export const start = async (...input: Parameters<typeof askStart>): Promise<string> =>
  (await askStart(...input)).started.session.sessionId;

export const addConfiguration = (repository: string, automaticBuilds: boolean): Promise<unknown> =>
  call("createPrebuildConfiguration", {
    principalId: "principal",
    repository,
    branch: "main",
    secretSetIds: [],
    automaticBuilds,
    rebuildOnBaseImageChange: true,
  });

export const buildEach = async (repositories: string[], automaticBuilds: boolean): Promise<void> => {
  for (const repository of repositories) await addConfiguration(repository, automaticBuilds);
  await tenant().ring();
  for (const _ of repositories) await finishBuild();
};

export const bootedOn = ({ image }: TurnOffer): string =>
  image.kind === "Layered" ? image.base.imageDigest : image.imageDigest;

export const SANDBOX = { repository: "local-user/sandbox", branch: "main" };

export const configurationOf = async (repository: string): Promise<object> => {
  const [configuration] = await store(
    `SELECT prebuild_configuration_id AS prebuildConfigurationId FROM prebuild_configurations WHERE repository = '${repository}'`,
  );
  return configuration as object;
};

export const merge = async (lockfile: string, repository = SANDBOX.repository): Promise<string> => {
  const headSha = push(lockfile);
  await call("prebuildPushed", { ...SANDBOX, repository, deliveryId: lockfile });
  await env.TENANT.getByName("tenant").ring();
  return headSha;
};

export const unfinished = (): Promise<unknown[]> =>
  store(`SELECT b.state, b.head_sha AS headSha, s.state AS session
    FROM prebuild_records b JOIN session_records s USING (session_id) WHERE b.state NOT IN ('Done', 'Failed')`);

export const archive = async ({ sessionId, boxId }: TurnOffer): Promise<void> => {
  await call("archiveSession", { sessionId });
  await host.next("BoxDiscard");
  await host.send({ type: "BoxGone", sessionId, boxId });
};

await env.DB.prepare(
  "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
).run();

await enrol("host", "Amd64");
const app = await (await fetch(`${gitHub}/app-manifests/code/conversions`, { method: "POST" })).json();
await storeApp(env.DB, keyStoreOf({ SECRETS_KEK }), app, null, 1);
await linkInstallation(env.DB, "tenant", { id: 2001, account: { id: 1001, login: "local-user", type: "User" } }, 1);
await publish("0.0.1", "b".repeat(64));
export let host = connect("host");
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

export const reconnect = async (hostId: string, line?: HostLine): Promise<void> => {
  host = connect(hostId, line);
  await host.welcome;
};
