import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { unstable_DevEnv } from "wrangler";
import { importKeyEncryptionKey } from "../src/envelope.ts";
import { derivedId } from "../src/id.ts";
import { baseManifestKey, CURRENT_RELEASE_KEY, kernelKey, rootfsKey } from "../src/releases.ts";
import { listenAccessEdge } from "./access-edge.ts";
import { type Bucket, listenBlockStore } from "./block-store.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { listenProviderStub } from "./provider-stub.ts";
import { localBaseManifest, localRelease } from "./release.ts";
import { listenRowCounter } from "./row-counter.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WRANGLER = fileURLToPath(new URL("../../../node_modules/.bin/wrangler", import.meta.url));
const CONTROL_PLANE_CONFIG = join(ROOT, "wrangler.jsonc");
const AUXILIARY_CONFIGS = [
  fileURLToPath(new URL("../../supervisor-api/wrangler.jsonc", import.meta.url)),
  fileURLToPath(new URL("../../clock/wrangler.jsonc", import.meta.url)),
];
const USAGE = [
  "Usage: node packages/control-plane/local/serve.ts [--data-dir <folder>]",
  "",
  "  --data-dir <folder>  Keep Durable Objects, D1, R2 and secrets-kek in <folder> across restarts. The local queue stays in memory, so a message waiting on it at a stop is gone.",
  "  -h, --help           Show this help.",
].join("\n");

type LocalEnv = { STORE: Bucket; RELEASES: Bucket; R2_BUCKET_NAME: string; RELEASES_BUCKET_NAME: string };

const loadKek = async (dataDir: string | undefined): Promise<string> => {
  if (dataDir === undefined) return randomBytes(32).toString("base64");
  const keyPath = join(dataDir, "secrets-kek");
  if (existsSync(keyPath)) {
    const key = readFileSync(keyPath, "utf8").trim();
    await importKeyEncryptionKey(key);
    return key;
  }
  if (existsSync(dataDir) && readdirSync(dataDir).length > 0) {
    throw new Error(
      `${dataDir} already holds data without secrets-kek; restore the original secrets-kek file before starting`,
    );
  }
  mkdirSync(dataDir, { recursive: true });
  const key = randomBytes(32).toString("base64");
  writeFileSync(keyPath, `${key}\n`, { mode: 0o600, flag: "wx" });
  return key;
};

const { values } = parseArgs({
  allowPositionals: false,
  options: { "data-dir": { type: "string" }, help: { type: "boolean", short: "h" } },
});
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
const rawDataDir = values["data-dir"];
if (rawDataDir !== undefined && rawDataDir.trim() === "") throw new Error("--data-dir requires a folder path");
const dataDir = rawDataDir === undefined ? undefined : resolve(rawDataDir);
const kek = await loadKek(dataDir);

const cleanupDirs: string[] = [];
const stateDir = dataDir ?? mkdtempSync(join(tmpdir(), "tumpel-local-"));
if (dataDir === undefined) cleanupDirs.push(stateDir);
const registryDir = mkdtempSync(join(tmpdir(), "tumpel-registry-"));
cleanupDirs.push(registryDir);
process.on("exit", () => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

const migrated = spawnSync(
  WRANGLER,
  ["d1", "migrations", "apply", "DB", "--local", "--persist-to", stateDir, "--config", CONTROL_PLANE_CONFIG],
  { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
);
if (migrated.status !== 0) {
  throw new Error(`wrangler d1 migrations apply failed (${migrated.status}): ${migrated.stderr}`);
}

const worker = Promise.withResolvers<URL>();
const supervisorWorker = Promise.withResolvers<URL>();
const buckets = Promise.withResolvers<Record<string, Bucket>>();
const edge = await listenAccessEdge(worker.promise);
const supervisorApi = await listenAccessEdge(supervisorWorker.promise);
const blockStore = await listenBlockStore(buckets.promise);
const gitHub = await listenGitHubStub();
const providers = await listenProviderStub();

const vars = {
  ACCESS_ISSUER: edge.origin,
  ACCESS_AUD: edge.audience,
  ACCESS_PROOF_COMMON_NAME: edge.clientId,
  API_ORIGIN: edge.origin,
  DASHBOARD_ORIGIN: "http://dashboard.localhost",
  R2_STUB_ORIGIN: blockStore,
  GITHUB_API_ORIGIN: gitHub.origin,
  GITHUB_WEB_ORIGIN: gitHub.origin,
  OPENROUTER_ORIGIN: providers,
  MISTRAL_CONSOLE_ORIGIN: providers,
};

type StartWorkerInput = Parameters<unstable_DevEnv["startWorker"]>[0];

const dev: StartWorkerInput["dev"] = {
  persist: stateDir,
  registry: registryDir,
  server: { hostname: "127.0.0.1", port: 0 },
  inspector: false,
  watch: false,
  logLevel: "none",
  outboundService: (request: Request) => globalThis.fetch(request.url, request),
  structuredLogsHandler: ({ level, message }: { level: string; message: string }) => {
    if (level === "error" || level === "warn") writeSync(2, `[worker ${level}] ${message}\n`);
  },
};

const errorCauseOf = (event: unknown): unknown =>
  typeof event === "object" && event !== null && "type" in event && event.type === "error" && "cause" in event
    ? event.cause
    : event;

const start = async (config: string, bindings?: StartWorkerInput["bindings"]) => {
  const devEnv = new unstable_DevEnv();
  const ready = Promise.withResolvers<void>();
  const cleanup = (): void => {
    devEnv.off("error", onFail);
    devEnv.off("buildFailed", onFail);
    devEnv.off("reloadComplete", onReload);
  };
  const onFail = (event: unknown): void => {
    cleanup();
    ready.reject(errorCauseOf(event));
  };
  const onReload = (): void => {
    cleanup();
    ready.resolve();
  };
  devEnv.once("error", onFail);
  devEnv.once("buildFailed", onFail);
  devEnv.once("reloadComplete", onReload);
  return Promise.all([
    devEnv.startWorker({ config, ...(bindings === undefined ? {} : { bindings }), dev }),
    ready.promise,
  ])
    .then(async ([started]) => {
      await started.ready;
      return started;
    })
    .catch(async (error: unknown) => {
      cleanup();
      await devEnv.teardown();
      throw error;
    });
};

const controlPlaneBindings: NonNullable<StartWorkerInput["bindings"]> = {
  ...Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, { type: "plain_text", value }])),
  SECRETS_KEK: { type: "secret_text", value: kek },
};
const controlPlane = await start(CONTROL_PLANE_CONFIG, controlPlaneBindings);
const auxiliary = await Promise.all(AUXILIARY_CONFIGS.map((config) => start(config)));
const [supervisor] = auxiliary;
if (supervisor === undefined) throw new Error("supervisor-api worker did not start");

const mf = controlPlane.raw.runtimes[0]?.mf;
if (mf === undefined) throw new Error("control-plane runtime did not expose Miniflare");
const workerName = controlPlane.config.name;
const env = await mf.getBindings<LocalEnv>(workerName);
const release = localRelease();
await env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(JSON.stringify(release)));
for (const base of release.bases) {
  await env.RELEASES.put(baseManifestKey(base), new TextEncoder().encode(JSON.stringify(localBaseManifest())));
  await env.RELEASES.put(rootfsKey(base), new Uint8Array());
  await env.RELEASES.put(kernelKey(base), new Uint8Array());
}
buckets.resolve({ [env.R2_BUCKET_NAME]: env.STORE, [env.RELEASES_BUCKET_NAME]: env.RELEASES });
worker.resolve(await controlPlane.url);
supervisorWorker.resolve(await supervisor.url);
const rowCounter = await listenRowCounter((tenantId) =>
  mf.unsafeGetDurableObjectStorage(workerName, "Tenant", { name: tenantId }),
);
console.log(`TUMPEL_ROW_COUNTER=${rowCounter}`);
console.log(`TUMPEL_PROOF_CLIENT_ID=${edge.clientId}`);
console.log(`TUMPEL_PROOF_CLIENT_SECRET=${edge.clientSecret}`);
console.log(`TUMPEL_PROOF_TENANT_ID=${await derivedId("tenant", edge.clientId)}`);
console.log(`TUMPEL_GITHUB_WEBHOOK_SECRET=${gitHub.webhookSecret}`);
console.log(`TUMPEL_SUPERVISOR_API_URL=${supervisorApi.origin}`);
console.log(`TUMPEL_API_URL=${edge.origin}`);

const stop = (): void => {
  Promise.all([controlPlane, ...auxiliary].map((started) => started.dispose())).then(() => process.exit(0));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
