import { randomBytes } from "node:crypto";
import { once } from "node:events";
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
import { unstable_DevEnv, unstable_splitSqlQuery } from "wrangler";
import { importKeyEncryptionKey } from "../src/envelope.ts";
import { derivedId } from "../src/id.ts";
import { baseManifestKey, CURRENT_RELEASE_KEY, kernelKey, rootfsKey } from "../src/releases.ts";
import { listenAccessEdge } from "./access-edge.ts";
import { type Bucket, listenBlockStore } from "./block-store.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { listenProviderStub } from "./provider-stub.ts";
import { localBaseManifest, localRelease } from "./release.ts";
import { listenRowCounter } from "./row-counter.ts";
import { vapidSecrets, vapidVars } from "./vapid.ts";

const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const USAGE = [
  "Usage: node packages/control-plane/local/serve.ts [--data-dir <folder>]",
  "",
  "  --data-dir <folder>  Keep Durable Objects, D1, R2 and secrets-kek in <folder> across restarts. The local queue stays in memory, so a message waiting on it at a stop is gone.",
  "  -h, --help           Show this help.",
].join("\n");

const ADD_TENANT_OF_SCHEDULE = `CREATE TRIGGER IF NOT EXISTS local_tenant_of_schedule BEFORE INSERT ON clock_schedules
  WHEN NOT EXISTS (SELECT 1 FROM tenants WHERE tenant_id = new.tenant_id)
  BEGIN
    INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES (new.tenant_id, new.tenant_id, 0, 0);
  END`;

type LocalEnv = { STORE: Bucket; RELEASES: Bucket; R2_BUCKET_NAME: string; RELEASES_BUCKET_NAME: string };

const loadKek = async (dataDir: string | undefined): Promise<string> => {
  if (dataDir === undefined) return randomBytes(32).toString("base64");
  const keyPath = join(dataDir, "secrets-kek");
  if (existsSync(keyPath)) {
    const key = readFileSync(keyPath, "utf8").trim();
    await importKeyEncryptionKey(key);
    return key;
  }
  mkdirSync(dataDir, { recursive: true });
  if (readdirSync(dataDir).length > 0) {
    throw new Error(
      `${dataDir} already holds data without secrets-kek; restore the original secrets-kek file before starting`,
    );
  }
  const key = randomBytes(32).toString("base64");
  writeFileSync(keyPath, `${key}\n`, { mode: 0o600, flag: "wx" });
  return key;
};

const { values } = parseArgs({
  options: { "data-dir": { type: "string" }, help: { type: "boolean", short: "h" } },
});
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
const dataDir = values["data-dir"] === undefined ? undefined : resolve(values["data-dir"]);
const kek = await loadKek(dataDir);

const temporaryDir = mkdtempSync(join(tmpdir(), "tumpel-local-"));
process.on("exit", () => rmSync(temporaryDir, { recursive: true, force: true }));
const stateDir = dataDir ?? join(temporaryDir, "state");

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
  SUPERVISOR_API_ORIGIN: supervisorApi.origin,
  DASHBOARD_ORIGIN: "http://dashboard.localhost",
  R2_STUB_ORIGIN: blockStore,
  GITHUB_API_ORIGIN: gitHub.origin,
  GITHUB_WEB_ORIGIN: gitHub.origin,
  OPENROUTER_ORIGIN: providers,
  MISTRAL_CONSOLE_ORIGIN: providers,
  ...vapidVars,
};

type StartWorkerInput = Parameters<unstable_DevEnv["startWorker"]>[0];
type StartedWorker = Awaited<ReturnType<unstable_DevEnv["startWorker"]>>;

const dev: StartWorkerInput["dev"] = {
  registry: join(temporaryDir, "registry"),
  server: { hostname: "127.0.0.1", port: 0 },
  inspector: false,
  watch: false,
  logLevel: "none",
  outboundService: (request: Request) => globalThis.fetch(request.url, request),
  structuredLogsHandler: ({ level, message }: { level: string; message: string }) => {
    if (level === "error" || level === "warn") writeSync(2, `[worker ${level}] ${message}\n`);
  },
};

const fail = (event: unknown): never => {
  console.error(event);
  process.exit(1);
};

const start = async (
  name: string,
  { bindings = {}, entrypoint }: Partial<Pick<StartWorkerInput, "bindings" | "entrypoint">> = {},
): Promise<StartedWorker> => {
  const devEnv = new unstable_DevEnv();
  devEnv.on("error", fail);
  devEnv.on("buildFailed", fail);
  const reloaded = once(devEnv, "reloadComplete");
  const started = await devEnv.startWorker({
    config: fileURLToPath(new URL(`../../${name}/wrangler.jsonc`, import.meta.url)),
    bindings,
    entrypoint,
    dev: { ...dev, persist: join(stateDir, name) },
  });
  await reloaded;
  return started;
};

const miniflareOf = ({ raw, config }: StartedWorker) => {
  const mf = raw.runtimes[0]?.mf;
  if (mf === undefined) throw new Error(`${config.name} runtime did not expose Miniflare`);
  return mf;
};

const databaseOf = (started: StartedWorker) => miniflareOf(started).getD1Database("DB", started.config.name);

const migrate = async (started: StartedWorker): Promise<void> => {
  const db = await databaseOf(started);
  await db.prepare("CREATE TABLE IF NOT EXISTS local_migrations (name TEXT PRIMARY KEY)").run();
  const { results } = await db.prepare("SELECT name FROM local_migrations").all<{ name: string }>();
  const applied = new Set(results.map(({ name }) => name));
  const files = readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql") && !applied.has(name));
  for (const name of files.sort()) {
    const statements = unstable_splitSqlQuery(readFileSync(join(MIGRATIONS, name), "utf8"));
    await db.batch([
      ...statements.map((statement) => db.prepare(statement)),
      db.prepare("INSERT INTO local_migrations (name) VALUES (?)").bind(name),
    ]);
  }
};

const ofControlPlane = Object.fromEntries(
  Object.entries({ DB: "CentralDatabase", STORE: "SessionStore", RELEASES: "ReleaseStore" }).map(
    ([name, entrypoint]) => [name, { type: "service" as const, service: "tumpel-control-plane", entrypoint }],
  ),
);
const work = await start("work", { bindings: ofControlPlane });
const controlPlane = await start("control-plane", {
  entrypoint: fileURLToPath(new URL("./serve-worker.ts", import.meta.url)),
  bindings: {
    ...Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, { type: "plain_text", value }])),
    SECRETS_KEK: { type: "secret_text", value: kek },
    VAPID_PRIVATE_KEY: { type: "secret_text", value: vapidSecrets.VAPID_PRIVATE_KEY },
  },
});
await migrate(controlPlane);
const supervisor = await start("supervisor-api", {
  entrypoint: fileURLToPath(new URL("./serve-supervisor-api.ts", import.meta.url)),
  bindings: ofControlPlane,
});
const clock = await start("clock");
await migrate(clock);
await (await databaseOf(clock)).prepare(ADD_TENANT_OF_SCHEDULE).run();

const mf = miniflareOf(controlPlane);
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
  Promise.all([work, controlPlane, supervisor, clock].map((started) => started.dispose())).then(() => process.exit(0));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
