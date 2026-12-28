import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Loader } from "esbuild";
import { convertV4MiniflareOptions, Miniflare, type V4WorkerOptions } from "miniflare";
import {
  createTestHarness,
  type TestHarnessOptions,
  type Unstable_Config,
  unstable_getMiniflareWorkerOptions,
  unstable_readConfig,
  unstable_splitSqlQuery,
} from "wrangler";

type LocalWorker<Env = Record<string, unknown>> = {
  applyD1Migrations(bindingName: string): Promise<void>;
  getEnv(): Promise<Env>;
  getDurableObjectStorage(
    classNameOrBindingName: string,
    options: { name: string },
  ): Promise<{ exec(query: string, ...bindings: unknown[]): Promise<Record<string, unknown>[]> }>;
};

export type LocalHarness = {
  listen(): Promise<{ url: URL }>;
  getWorker<Env = Record<string, unknown>>(name?: string): LocalWorker<Env>;
  getLogs(): { level: string; message: string }[];
  clearLogs(): void;
  close(): Promise<void>;
};

export const localKek = (dataDir: string | undefined): string => {
  if (dataDir === undefined) return randomBytes(32).toString("base64");
  const keyPath = join(dataDir, "secrets-kek");
  if (existsSync(keyPath)) return readFileSync(keyPath, "utf8").trim();
  mkdirSync(dataDir, { recursive: true });
  const key = randomBytes(32).toString("base64");
  writeFileSync(keyPath, `${key}\n`, { mode: 0o600, flag: "wx" });
  return key;
};

const isReadConfig = (value: unknown): value is Unstable_Config =>
  typeof value === "object" &&
  value !== null &&
  "d1_databases" in value &&
  "durable_objects" in value &&
  "rules" in value;

const loadersFor = (config: Unstable_Config): Record<string, Loader> => {
  const loaders: Record<string, Loader> = {};
  for (const rule of config.rules) {
    const loader: Loader | undefined = rule.type === "Text" ? "text" : rule.type === "Data" ? "binary" : undefined;
    if (loader === undefined) continue;
    for (const glob of rule.globs) {
      const match = /^\*\*\/\*(\.[a-z0-9]+)$/i.exec(glob);
      if (match?.[1] !== undefined) loaders[match[1]] = loader;
    }
  }
  return loaders;
};

const bundleWorker = async (
  entry: string,
  config: Unstable_Config,
  define: Record<string, string>,
): Promise<string> => {
  const built = await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    external: ["cloudflare:*", "node:*"],
    loader: loadersFor(config),
    define,
    write: false,
  });
  const output = built.outputFiles[0];
  if (output === undefined) throw new Error(`esbuild produced no output for ${entry}`);
  return output.text;
};

const alignDurableObjectSql = (workers: V4WorkerOptions[]): void => {
  const sqliteByClass = new Map<string, boolean | undefined>();
  for (const worker of workers) {
    for (const designator of Object.values(worker.durableObjects ?? {})) {
      if (typeof designator === "string") sqliteByClass.set(designator, undefined);
      else if ("className" in designator && designator.scriptName === undefined) {
        sqliteByClass.set(designator.className, designator.useSQLite);
      }
    }
  }
  for (const worker of workers) {
    for (const designator of Object.values(worker.durableObjects ?? {})) {
      if (typeof designator !== "string" && "className" in designator && designator.scriptName !== undefined) {
        designator.useSQLite = sqliteByClass.get(designator.className);
      }
    }
  }
};

const applyD1Migrations = async (
  mf: Miniflare,
  workerName: string,
  config: Unstable_Config,
  bindingName: string,
): Promise<void> => {
  const database = config.d1_databases.find((entry) => entry.binding === bindingName);
  if (database === undefined) throw new Error(`Worker ${workerName} binds no D1 database named ${bindingName}`);
  const projectDir = config.configPath === undefined ? process.cwd() : dirname(config.configPath);
  const migrationsDir = resolve(projectDir, database.migrations_dir ?? "migrations");
  const table = database.migrations_table ?? "d1_migrations";
  const escaped = `"${table.replaceAll('"', '""')}"`;
  const db = await mf.getD1Database(bindingName, workerName);
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ${escaped}(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);`,
    )
    .run();
  const appliedRows = await db.prepare(`SELECT name FROM ${escaped} ORDER BY id`).all<{ name: string }>();
  const applied = new Set(appliedRows.results.map((row) => row.name));
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const name of files) {
    if (applied.has(name)) continue;
    const sql = `${readFileSync(join(migrationsDir, name), "utf8")}\nINSERT INTO ${escaped} (name) VALUES ('${name.replaceAll("'", "''")}');`;
    await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)));
  }
};

const resolveDurableObjectTarget = (
  config: Unstable_Config,
  workerName: string,
  classNameOrBindingName: string,
): { scriptName: string; className: string } => {
  const byClass = config.durable_objects.bindings.find(
    (binding) => binding.class_name === classNameOrBindingName && (binding.script_name ?? workerName) === workerName,
  );
  if (byClass !== undefined) return { scriptName: workerName, className: classNameOrBindingName };
  const byBinding = config.durable_objects.bindings.find((binding) => binding.name === classNameOrBindingName);
  if (byBinding !== undefined) {
    return { scriptName: byBinding.script_name ?? workerName, className: byBinding.class_name };
  }
  throw new TypeError(`Worker ${workerName} binds no Durable Object named ${classNameOrBindingName}`);
};

const createPersistentHarness = (options: TestHarnessOptions, dataDir: string): LocalHarness => {
  const root = options.root ?? process.cwd();
  const configs = new Map<string, Unstable_Config>();
  const logs: { level: string; message: string }[] = [];
  let primaryName = "";
  let mf: Miniflare | undefined;

  const requireStarted = (): Miniflare => {
    if (mf === undefined) throw new Error("Persistent harness has not started; call listen() first.");
    return mf;
  };

  const resolveWorker = (name?: string): { workerName: string; config: Unstable_Config } => {
    const workerName = name ?? primaryName;
    const config = configs.get(workerName);
    if (config === undefined) throw new TypeError(`Worker ${workerName} does not exist in this harness.`);
    return { workerName, config };
  };

  return {
    async listen() {
      const workers: V4WorkerOptions[] = [];
      const externalWorkers: V4WorkerOptions[] = [];
      for (const input of options.workers) {
        const config =
          "configPath" in input
            ? unstable_readConfig({
                config:
                  input.configPath instanceof URL ? fileURLToPath(input.configPath) : resolve(root, input.configPath),
                env: input.env,
              })
            : input.config;
        if (!isReadConfig(config)) {
          throw new Error("Inline worker config for persistent harness must come from unstable_readConfig.");
        }
        const workerName = config.name ?? "worker";
        if (primaryName === "") primaryName = workerName;
        configs.set(workerName, config);
        const { workerOptions, define, main, externalWorkers: extras } = unstable_getMiniflareWorkerOptions(config);
        if (main === undefined) throw new Error(`Worker ${workerName} has no main entrypoint.`);
        const code = await bundleWorker(main, config, define);
        const vars = "vars" in input ? input.vars : undefined;
        const secrets = "secrets" in input ? input.secrets : undefined;
        const routes = config.routes?.map((route) => (typeof route === "string" ? route : route.pattern));
        workers.push({
          ...workerOptions,
          name: workerName,
          bindings: {
            ...(typeof workerOptions.bindings === "object" && workerOptions.bindings !== null
              ? workerOptions.bindings
              : {}),
            ...vars,
            ...secrets,
          },
          routes,
          modules: [{ type: "ESModule", path: "index.js", contents: code }],
        });
        externalWorkers.push(...extras);
      }
      alignDurableObjectSql(workers);
      const instance = new Miniflare(
        convertV4MiniflareOptions({
          host: "127.0.0.1",
          port: 0,
          resourcePersistencePath: join(resolve(dataDir), "v3"),
          unsafeTriggerHandlers: true,
          unsafeInspectDurableObjects: true,
          handleStructuredLogs: (log) => {
            logs.push({ level: log.level, message: log.message });
          },
          workers: [...workers, ...externalWorkers],
        }),
      );
      const url = await instance.ready;
      mf = instance;
      return { url };
    },
    getWorker<Env = Record<string, unknown>>(name?: string): LocalWorker<Env> {
      return {
        applyD1Migrations: async (bindingName) => {
          const started = requireStarted();
          const { workerName, config } = resolveWorker(name);
          await applyD1Migrations(started, workerName, config, bindingName);
        },
        getEnv: async () => {
          const started = requireStarted();
          const { workerName } = resolveWorker(name);
          return started.getBindings<Env>(workerName);
        },
        getDurableObjectStorage: async (classNameOrBindingName, storageOptions) => {
          const started = requireStarted();
          const { workerName, config } = resolveWorker(name);
          const { scriptName, className } = resolveDurableObjectTarget(config, workerName, classNameOrBindingName);
          return started.unsafeGetDurableObjectStorage(scriptName, className, storageOptions);
        },
      };
    },
    getLogs: () => [...logs],
    clearLogs: () => {
      logs.length = 0;
    },
    close: async () => {
      await mf?.dispose();
      mf = undefined;
    },
  };
};

export const createLocalHarness = (dataDir: string | undefined, options: TestHarnessOptions): LocalHarness =>
  dataDir === undefined ? createTestHarness(options) : createPersistentHarness(options, dataDir);
