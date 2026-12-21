import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { register } from "node:module";
import { mock, type TestContext } from "node:test";
import { rootCertificates } from "node:tls";
import {
  type BoxRetentionSchema,
  DeviceAuthorizationSchema,
  DeviceTokenSchema,
  EnrolledHostSchema,
  MintedEnrolmentTokenSchema,
  type RecordStartRefusalInputSchema,
  SessionSchema,
  StartedSessionSchema,
  SubscriptionSchema,
  type TenantLimitsProfileSchema,
  TenantUsageSchema,
  TurnSchema,
  WhoamiSchema,
} from "@tumpel/schemas";
import { Agent, setGlobalDispatcher } from "undici";
import { z } from "zod";
import type { StoredControlMessage } from "../../../src/channel/protocol.ts";
import { CLAUDE_CODE_VERSION } from "../../../src/harness-catalog.ts";
import { newId } from "../../../src/id.ts";
import type { MetricDataPoint } from "../../../src/metrics-sink.ts";
import type { RateLimitWaker } from "../../../src/rate-limit-wake.ts";
import type { TenantRequest } from "../../../src/tenant-api.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "../../release-fixture.ts";
import { TEST_SETTINGS } from "../../timing.ts";

type BoxRetention = z.infer<typeof BoxRetentionSchema>;

import { ACCESS_AUDIENCE, AccessStub } from "./access.ts";
import { PROVIDER_CERT, providerLookup } from "./connector-provider.ts";
import { DATASETS, type Dataset, generate, type Known } from "./dataset.ts";
import { GitHubStub, installApp } from "./github.ts";
import { PUSH_CERT } from "./push.ts";
import {
  D1Database,
  flight,
  migratedDatabase,
  type Namespace,
  R2Bucket,
  RateLimiter,
  Runtime,
  type ServerSocket,
  type Storage,
} from "./runtime.ts";
import { type RequestInit, request, ScenarioServer, settle } from "./server.ts";
import { hostKey, Supervisor, type SupervisorOptions, until } from "./supervisor.ts";

type SqlStorage = import("@cloudflare/workers-types/index.ts").SqlStorage;

export type { TurnOffer } from "./supervisor.ts";

register("./hooks.mjs", import.meta.url);

const setLegacyGlobalDispatcher = (dispatcher: Agent): void => {
  const key = Symbol.for("undici.globalDispatcher.1");
  const current = Reflect.get(globalThis, key) as { constructor: new (dispatcher: Agent) => unknown } | undefined;
  if (current !== undefined) Reflect.set(globalThis, key, new current.constructor(dispatcher));
};

const SOURCE = new URL("../../../src/", import.meta.url);
const MIGRATIONS = new URL("../../../migrations/", import.meta.url);

type DurableObjectClass = new (ctx: never, env: never) => object;
type TenantApi = { call(operation: string, input: unknown): Promise<unknown> };
type HostRecord = { hostId: string };
type HostChannel = {
  send(message: StoredControlMessage): Promise<unknown>;
  releasePublished(releaseVersion: string): void;
  raiseWake(): void;
};
type Worker = {
  fetch(request: Request, env: unknown): Promise<Response>;
  queue(batch: { queue: string; messages: QueueMessage[] }, env: unknown): Promise<void>;
};
type QueueMessage = {
  id: string;
  timestamp: Date;
  body: unknown;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};
export type DeletionSend = { body: unknown; sentAt: number };
export type DeletionDelivery = { body: unknown; outcome: "Acked" | { retryDelaySeconds: number | undefined } };
const SESSION_ARCHIVE_QUEUE = "tumpel-session-archive-scenario";
type Tier = "Free" | "Configured";
type Limit = { measure: string; window: string; limit: number };
export type ScenarioLimits = {
  defaultTier: Tier;
  freeTenantsPerAccount: number;
  configured: Limit[];
  readsPerMinute: number;
  writesPerMinute: number;
  hostFramesPerMinute: number;
  ceiling: z.infer<typeof TenantLimitsProfileSchema>;
};
export type Member = { tenantId: string; token: string };

const imported = async <T>(path: string, name: string): Promise<T> => {
  const module: Record<string, unknown> = await import(new URL(path, SOURCE).href);
  return module[name] as T;
};

type Session = z.infer<typeof SessionSchema>;
type Subscription = z.infer<typeof SubscriptionSchema>;
type Turn = z.infer<typeof TurnSchema>;
export type TenantUsage = z.infer<typeof TenantUsageSchema>;

const START = Date.parse("2026-11-21T11:00:00Z");
const SECRETS_KEK = Buffer.alloc(32, 7).toString("base64");
export const TENANT_ID = "tenant-scenario";
export const PRINCIPAL_ID = "principal-scenario";

export type WorldOptions = {
  webhookSenders: "Running" | "Unreachable";
  vapidKey: "Valid" | "Unreadable";
  vars: Record<string, unknown>;
};
type Settings = typeof TEST_SETTINGS;
const STEP_MS = 50;

const VAPID = generateKeyPairSync("ec", { namedCurve: "P-256" });
const VAPID_JWK = VAPID.privateKey.export({ format: "jwk" });
const VAPID_PUBLIC_KEY = Buffer.concat([
  Buffer.from([4]),
  Buffer.from(VAPID_JWK.x ?? "", "base64url"),
  Buffer.from(VAPID_JWK.y ?? "", "base64url"),
]).toString("base64url");

type TenantOperations = Record<string, (input: never) => unknown> & {
  recordStartRefusal(input: z.infer<typeof RecordStartRefusalInputSchema>): unknown;
};
const REPOSITORY = "https://github.com/acme/app";

const STORE_OPERATIONS = ["get", "head", "put", "delete", "list"] as const;

export type Work = { calls: Record<string, number>; rowsReturned: number };
type Statement = { query: string; params: unknown[] };

export const tracksWork = (t: TestContext, world: World): (() => Work) & { statements: Statement[] } => {
  const store = STORE_OPERATIONS.map((operation) => [operation, t.mock.method(world.store, operation)] as const);
  const exec = t.mock.method(world.tenantSql(), "exec");
  const statements: Statement[] = [];
  const read = () => {
    statements.push(...exec.mock.calls.map(({ arguments: [query, ...params] }) => ({ query, params })));
    const work = {
      calls: Object.fromEntries(
        store.flatMap(([operation, spy]) => (spy.mock.callCount() === 0 ? [] : [[operation, spy.mock.callCount()]])),
      ),
      rowsReturned: exec.mock.calls.reduce((rows, call) => rows + (call.result?.toArray().length ?? 0), 0),
    };
    for (const [, spy] of store) spy.mock.restore();
    exec.mock.restore();
    return work;
  };
  return Object.assign(read, { statements });
};

export const queryPlan = (world: World, statements: Statement[]): { detail: string; query: string }[] =>
  statements.flatMap(({ query, params }) =>
    world
      .tenantStorage(TENANT_ID)
      .sql.db.prepare(`EXPLAIN QUERY PLAN ${query}`)
      .all(...(params as (string | number | null)[]))
      .map((row) => ({ detail: String(row.detail), query })),
  );

export const cleanupSteps = async (t: TestContext, world: World): Promise<Work[]> => {
  const steps: Work[] = [];
  for (;;) {
    const work = tracksWork(t, world);
    const fired = await world.alarmStep();
    const step = work();
    if (!fired) return steps;
    steps.push(step);
  }
};

export const SETTINGS = TEST_SETTINGS;
export const BUDGETS = { memoryBudgetMib: 30000, memoryHeldMib: 0, diskBudgetMib: 10_000_000, diskHeldMib: 0 };

export const LIMITS: ScenarioLimits = {
  defaultTier: "Configured",
  freeTenantsPerAccount: 1,
  configured: [{ measure: "RowsWritten", window: "Hour", limit: 1_000_000 }],
  readsPerMinute: 600,
  writesPerMinute: 120,
  hostFramesPerMinute: 600,
  ceiling: {
    writesPerMinute: 120,
    hostFramesPerMinute: 600,
    usage: [{ measure: "RowsWritten", window: "Hour", limit: 1_000_000 }],
  },
};

export const UNMETERED: ScenarioLimits = {
  ...LIMITS,
  hostFramesPerMinute: 1_000_000,
  ceiling: { ...LIMITS.ceiling, hostFramesPerMinute: 1_000_000 },
};

export type Host = Supervisor;

type TenantMetricsStore = { record(batch: unknown): unknown };

type TenantSteps = {
  expireSubscriptions(now: number): void;
};

export class World {
  readonly store = new R2Bucket();
  readonly releases = new R2Bucket();
  readonly db: D1Database;
  private readonly hosts = new Map<string, Supervisor>();
  private readonly dispatcher = new Agent({
    connect: { ca: [...rootCertificates, PUSH_CERT, PROVIDER_CERT], lookup: providerLookup },
  });
  readonly dataPoints: MetricDataPoint[] = [];
  readonly analytics = {
    writeDataPoint: (point: World["dataPoints"][number]): void => {
      this.dataPoints.push(point);
    },
  };
  readonly deletionSends: DeletionSend[] = [];
  readonly deletionDeliveries: DeletionDelivery[] = [];
  private delivered = 0;
  private deletionSendFailures = 0;
  private api!: TenantApi;
  private tenants!: Namespace<object>;
  private hostChannels!: Namespace<HostChannel>;
  private server!: ScenarioServer;
  github!: GitHubStub;
  access!: AccessStub;
  origin = "";
  private tenantApi!: (namespace: unknown, tenantId: string) => TenantApi;
  private worker!: Worker;
  private env: Record<string, unknown> = {};
  readonly runtime: Runtime;
  readonly limits: ScenarioLimits;
  readonly tier: Tier;
  owner!: Member;
  private readonly dataset: Dataset | null;

  private constructor(runtime: Runtime, limits: ScenarioLimits, tier: Tier, dataset: Dataset | null = null) {
    this.runtime = runtime;
    this.limits = limits;
    this.tier = tier;
    this.dataset = dataset;
    this.db = new D1Database(dataset?.db ?? migratedDatabase(MIGRATIONS));
    this.dataPoints.push(...(dataset?.points ?? []));
    setGlobalDispatcher(this.dispatcher);
    setLegacyGlobalDispatcher(this.dispatcher);
  }

  static async open(
    options: Partial<WorldOptions> & { limits?: ScenarioLimits; tier?: Tier; start?: number } = {},
  ): Promise<World> {
    const { limits, tier, start, ...rest } = options;
    const world = new World(new Runtime(start ?? START), limits ?? LIMITS, tier ?? "Configured");
    await world
      .boot({ webhookSenders: "Running", vapidKey: "Valid", vars: {}, ...rest })
      .catch(async (error: unknown) => {
        await world.close();
        throw error;
      });
    return world;
  }

  static async seeded(
    seed: number = DATASETS.ci.seed,
    options: Partial<WorldOptions> & { limits?: ScenarioLimits } = {},
  ): Promise<World> {
    const { limits, ...rest } = options;
    const runtime = new Runtime(START);
    const dataset = await generate({
      profile: { ...DATASETS.ci, seed },
      now: START,
      tenantId: TENANT_ID,
      principalId: PRINCIPAL_ID,
      secretsKek: SECRETS_KEK,
    }).catch((error: unknown) => {
      runtime.close();
      throw error;
    });
    const world = new World(runtime, limits ?? LIMITS, "Configured", dataset);
    for (const [key, body] of dataset.objects) await world.store.put(key, body);
    await world
      .boot({ webhookSenders: "Running", vapidKey: "Valid", vars: {}, ...rest })
      .catch(async (error: unknown) => {
        await world.close();
        throw error;
      });
    return world;
  }

  get known(): Known {
    if (this.dataset === null) throw new Error("this world opened empty; open it with World.seeded to read seeded ids");
    return this.dataset.known;
  }

  get settings(): Settings {
    return this.env.TUMPEL_SETTINGS as Settings;
  }

  private async boot(options: WorldOptions): Promise<void> {
    const Tenant = await imported<DurableObjectClass>("tenant.ts", "Tenant");
    const HostChannel = await imported<DurableObjectClass>("host-channel.ts", "HostChannel");
    const EventChannel = await imported<DurableObjectClass>("event-channel.ts", "EventChannel");
    const TenantMetrics = await imported<DurableObjectClass>("tenant-metrics.ts", "TenantMetrics");
    const WebhookSender = await imported<DurableObjectClass>("webhook-sender.ts", "WebhookSender");
    const unreachable = () =>
      this.runtime.stubs(() => ({
        wake: () => Promise.reject(new Error("the webhook sender Durable Object is unreachable")),
      }));
    this.tenantApi = await imported<(namespace: unknown, tenantId: string) => TenantApi>("tenant-api.ts", "tenantApi");
    this.worker = await imported<Worker>("index.ts", "default");
    this.github = await GitHubStub.listen();
    this.access = await AccessStub.listen();
    const env: Record<string, unknown> = {
      DB: this.db,
      STORE: this.store,
      RELEASES: this.releases,
      SESSION_ARCHIVE: {
        sendBatch: async (messages: { body: unknown }[]) => {
          if (this.deletionSendFailures > 0) {
            this.deletionSendFailures -= 1;
            throw new Error("the snapshot deletion queue is unavailable");
          }
          for (const { body } of messages) this.deletionSends.push({ body, sentAt: Date.now() });
        },
      },
      SESSION_ARCHIVE_QUEUE,
      HOST: this.runtime.namespace(HostChannel, () => env),
      EVENTS: this.runtime.namespace(EventChannel, () => env),
      WEBHOOKS: options.webhookSenders === "Running" ? this.runtime.namespace(WebhookSender, () => env) : unreachable(),
      TENANT_METRICS: this.runtime.namespace(TenantMetrics, () => env),
      METRICS: this.analytics,
      METRICS_DATASET: "tumpel_metrics_scenario",
      OPENROUTER_ORIGIN: "https://openrouter.scenario.test",
      TUMPEL_SETTINGS: SETTINGS,
      SECRETS_KEK,
      R2_BUCKET_NAME: "store",
      R2_ACCESS_KEY_ID: "scenario",
      R2_SECRET_ACCESS_KEY: "scenario",
      R2_ACCOUNT_ID: "scenario",
      RELEASES_BUCKET_NAME: "releases",
      RELEASES_ACCESS_KEY_ID: "scenario",
      RELEASES_SECRET_ACCESS_KEY: "scenario",
      API_ORIGIN: "https://api.scenario.test",
      GITHUB_API_ORIGIN: this.github.origin,
      ACCESS_ISSUER: this.access.issuer,
      ACCESS_AUD: ACCESS_AUDIENCE,
      VAPID_PRIVATE_KEY:
        options.vapidKey === "Valid"
          ? VAPID.privateKey.export({ format: "pem", type: "pkcs8" }).toString()
          : "unreadable",
      VAPID_PUBLIC_KEY,
      VAPID_SUBJECT: "mailto:notifications@scenario.test",
      DASHBOARD_ORIGIN: "https://app.scenario.test",
      TUMPEL_LIMITS: this.limits,
      TENANT_READ_RATE: new RateLimiter(this.limits.readsPerMinute),
      TENANT_WRITE_RATE: new RateLimiter(this.limits.writesPerMinute),
      WEBHOOK_RATE: new RateLimiter(600),
      ...options.vars,
    };
    this.tenants = this.runtime.namespace(Tenant, () => env);
    this.hostChannels = env.HOST as Namespace<HostChannel>;
    if (this.dataset !== null) {
      this.tenants.seed(TENANT_ID, this.dataset.tenant);
      for (const [hostId, storage] of this.dataset.hosts) this.hostChannels.seed(hostId, storage);
      (env.TENANT_METRICS as Namespace<object>).seed(TENANT_ID, this.dataset.metrics);
      for (const [name, storage] of this.dataset.senders) (env.WEBHOOKS as Namespace<object>).seed(name, storage);
    }
    env.TENANT = this.tenants;
    this.env = env;
    this.server = await ScenarioServer.listen((incoming) => this.worker.fetch(incoming, this.env));
    this.origin = this.server.origin;
    this.api = this.tenantApi(env.TENANT, TENANT_ID);
    await this.releases.put("current.json", JSON.stringify(CLAUDE_CODE_AMD64_RELEASE));
    if (this.dataset !== null) {
      this.owner = { tenantId: TENANT_ID, token: this.dataset.known.ownerToken };
      await this.call("open", { tenantId: TENANT_ID, now: Date.now() });
      return;
    }
    this.owner = await this.member(TENANT_ID, PRINCIPAL_ID, this.tier);
    await this.call("open", { tenantId: TENANT_ID, now: Date.now() });
    await this.holdsAgentCredentials();
  }

  private async member(tenantId: string, principalId: string, tier: Tier): Promise<Member> {
    const now = Date.now();
    const token = randomBytes(32).toString("base64url");
    this.db.sql.exec(
      "INSERT INTO tenants (tenant_id, name, tier, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      tenantId,
      tenantId,
      tier,
      now,
      now,
    );
    this.db.sql.exec(
      "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES (?, ?, ?, ?)",
      principalId,
      `${principalId}@scenario.test`,
      now,
      now,
    );
    this.db.sql.exec(
      "INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES (?, ?, 'Owner', ?)",
      tenantId,
      principalId,
      now,
    );
    this.db.sql.exec(
      "INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at) VALUES (?, ?, ?, ?, 'scenario', ?, ?)",
      newId(),
      createHash("sha256").update(token).digest("hex"),
      tenantId,
      principalId,
      now,
      now,
    );
    return { tenantId, token };
  }

  async tenant(name: string, tier: Tier): Promise<Member> {
    const member = await this.member(`tenant-${name}`, `principal-${name}`, tier);
    await this.tenantApi(this.env.TENANT, member.tenantId).call("open", { tenantId: member.tenantId, now: Date.now() });
    await this.runtime.settle();
    return member;
  }

  async fetch(member: Member, method: string, path: string, body?: string): Promise<Response> {
    return this.request(path, {
      method,
      headers: { authorization: `Bearer ${member.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body }),
    });
  }

  postJson(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return this.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  browser(email: string): Record<string, string> {
    return { "cf-access-jwt-assertion": this.access.assertion(email), origin: this.origin };
  }

  async signUp(
    name: string,
    email: string,
  ): Promise<{ tenantId: string; token: string; bearer: Record<string, string> }> {
    const signedUp = await this.postJson("/v1/tenants", { name }, this.browser(email));
    if (signedUp.status !== 200) throw new Error(`signing up answered ${signedUp.status}: ${await signedUp.text()}`);
    const { tenantId } = WhoamiSchema.parse(await signedUp.json()).tenant;
    return { tenantId, ...(await this.device(tenantId, email)) };
  }

  async device(tenantId: string, email: string): Promise<{ token: string; bearer: Record<string, string> }> {
    const started = DeviceAuthorizationSchema.parse(
      await (await this.postJson("/v1/device/code", { device_name: `${email} scenario` })).json(),
    );
    const approved = await this.postJson(
      "/v1/device/approve",
      { userCode: started.user_code, tenantId },
      this.browser(email),
    );
    if (approved.status !== 200)
      throw new Error(`approving the device answered ${approved.status}: ${await approved.text()}`);
    await this.passes(started.interval * 1000);
    const granted = await this.postJson("/v1/device/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: started.device_code,
    });
    if (granted.status !== 200) throw new Error(`the device token answered ${granted.status}: ${await granted.text()}`);
    const token = DeviceTokenSchema.parse(await granted.json()).access_token;
    return { token, bearer: { authorization: `Bearer ${token}` } };
  }

  async callTenant(tenantId: string, operation: string, input: unknown): Promise<unknown> {
    const result = await this.tenantApi(this.tenants, tenantId).call(operation, input);
    await this.settle();
    return result;
  }

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await request(`${this.origin}${path}`, init);
    await this.settle();
    return response;
  }

  async settle(): Promise<void> {
    await settle(this.runtime);
  }

  failNextDeletionSend(): void {
    this.deletionSendFailures += 1;
  }

  async tick(ms: number): Promise<void> {
    mock.timers.tick(ms);
    await this.settle();
    for (const { object, ctx } of this.hostChannels.instances.values()) {
      const at = ctx.storage.alarmAt;
      if (at === null || at > Date.now()) continue;
      ctx.storage.alarmAt = null;
      await ctx.unblocked();
      await (object as unknown as { alarm(): Promise<void> }).alarm();
      await this.settle();
    }
    await this.deliverDeletions();
  }

  private async deliverDeletions(): Promise<void> {
    const due = this.deletionSends.slice(this.delivered);
    if (due.length === 0) return;
    this.delivered += due.length;
    const messages = due.map(({ body }): QueueMessage => {
      const deliver = (outcome: DeletionDelivery["outcome"]): void => {
        this.deletionDeliveries.push({ body, outcome });
      };
      return {
        id: newId(),
        timestamp: new Date(),
        body,
        attempts: 1,
        ack: () => deliver("Acked"),
        retry: (options) => deliver({ retryDelaySeconds: options?.delaySeconds }),
      };
    });
    await this.worker.queue({ queue: SESSION_ARCHIVE_QUEUE, messages }, this.env);
    await this.settle();
  }

  until<T>(what: string, read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
    return until(this, what, read, done);
  }

  private storageOf(member: Member): Storage {
    return this.tenantStorage(member.tenantId);
  }

  holdTenantCall(operation: string): ReturnType<Namespace<object>["hold"]> {
    return this.tenants.hold(operation);
  }

  tenantStorage(tenantId: string): Storage {
    const held = this.tenants.instances.get(tenantId);
    if (held === undefined) throw new Error(`tenant ${tenantId} has no Durable Object yet`);
    return held.ctx.storage;
  }

  hostStorage(hostId: string): Storage {
    const held = this.hostChannels.instances.get(hostId);
    if (held === undefined) throw new Error(`host ${hostId} has no channel Durable Object yet`);
    return held.ctx.storage;
  }

  hostRows(hostId: string): number {
    return this.hostStorage(hostId).sql.rowsWritten;
  }

  hostChannel(hostId: string): HostChannel {
    const held = this.hostChannels.instances.get(hostId);
    if (held === undefined) throw new Error(`host ${hostId} has no channel Durable Object yet`);
    return held.object;
  }

  hostChannelSockets(hostId: string): ServerSocket[] {
    const held = this.hostChannels.instances.get(hostId);
    if (held === undefined) throw new Error(`host ${hostId} has no channel Durable Object yet`);
    return held.ctx.getWebSockets();
  }

  restartHostChannel(hostId: string): Promise<unknown> {
    return this.hostChannels.restart(hostId);
  }

  eventChannelSockets(): ServerSocket[] {
    const channel = this.eventChannels().instances.get(this.owner.tenantId);
    return channel?.ctx.getWebSockets() ?? [];
  }

  eventChannels(): Namespace<object> {
    return this.env.EVENTS as Namespace<object>;
  }

  tenantSockets(): ServerSocket[] {
    return this.tenants.instance(this.owner.tenantId).ctx.getWebSockets();
  }

  hibernateTenant(): void {
    this.tenants.hibernate(this.owner.tenantId);
  }

  tenantRpc(): {
    handle(request: TenantRequest): Promise<unknown>;
    handleForTenant(request: TenantRequest, writes: number, waker: RateLimitWaker | null): Promise<unknown>;
  } {
    return this.tenants.instance(this.owner.tenantId).object as ReturnType<World["tenantRpc"]>;
  }

  hibernateHostChannel(hostId: string): void {
    this.hostChannels.hibernate(hostId);
  }

  rowsWritten(member: Member): number {
    return this.storageOf(member).sql.rowsWritten;
  }

  events(member: Member): string[] {
    return this.storageOf(member)
      .sql.db.prepare("SELECT payload FROM events ORDER BY event_id")
      .all()
      .map((row) => z.object({ event: z.string() }).parse(JSON.parse(String(row.payload))).event);
  }

  async usage(member: Member): Promise<TenantUsage> {
    const read = await this.tenantApi(this.env.TENANT, member.tenantId).call("readUsage", {
      tenantId: member.tenantId,
    });
    return z.object({ usage: TenantUsageSchema }).parse(read).usage;
  }

  host(hostId: string): Host {
    const held = this.hosts.get(hostId);
    if (held === undefined) throw new Error(`no supervisor connected as host ${hostId}`);
    return held;
  }

  async call(operation: string, input: unknown): Promise<unknown> {
    const result = await this.api.call(operation, input);
    await this.settle();
    return result;
  }

  async enrol(
    member: Member,
    name: string,
    key = hostKey(),
    architecture: "Amd64" | "Arm64" = "Amd64",
    oversubscribed = true,
  ): Promise<{ hostId: string; key: ReturnType<typeof hostKey> }> {
    const minted = await this.fetch(member, "POST", "/v1/enrolment-tokens", JSON.stringify({ expiresInSeconds: 600 }));
    if (minted.status !== 200)
      throw new Error(`minting an enrolment token answered ${minted.status}: ${await minted.text()}`);
    const { token } = MintedEnrolmentTokenSchema.parse(await minted.json());
    const enrolled = await this.request("/v1/hosts/enrol", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        enrolmentToken: token,
        name,
        architecture,
        cpuCount: 8,
        memoryBytes: 32 * 1024 ** 3,
        publicKey: key.publicKey,
        supervisorVersion: "0.1.0",
      }),
    });
    if (enrolled.status !== 200) throw new Error(`enrolling answered ${enrolled.status}: ${await enrolled.text()}`);
    const { hostId } = EnrolledHostSchema.parse(await enrolled.json());
    if (!oversubscribed) {
      this.db.sql.exec(
        "UPDATE hosts SET memory_oversubscription_percent = 0, disk_oversubscription_percent = 0 WHERE host_id = ?",
        hostId,
      );
    }
    return { hostId, key };
  }

  async connect(
    hostId: string,
    key: ReturnType<typeof hostKey>,
    options: Partial<Omit<SupervisorOptions, "store">> = {},
  ): Promise<Supervisor> {
    const supervisor = await Supervisor.connect(this, this.origin, hostId, key.privateKey, {
      heartbeatMs: this.settings.heartbeatIntervalSeconds * 1000,
      store: this.store,
      ...options,
    });
    this.hosts.get(hostId)?.quiet();
    this.hosts.set(hostId, supervisor);
    return supervisor;
  }

  async reconnect(host: Supervisor, options: Partial<SupervisorOptions> = {}): Promise<Supervisor> {
    const supervisor = await host.reconnect(options);
    this.hosts.set(host.hostId, supervisor);
    return supervisor;
  }

  async online(
    member: Member,
    name: string,
    options: Partial<Omit<SupervisorOptions, "store">> & { oversubscribed?: boolean } = {},
    architecture: "Amd64" | "Arm64" = "Amd64",
  ): Promise<Supervisor> {
    const { oversubscribed = false, ...connecting } = options;
    const { hostId, key } = await this.enrol(member, name, hostKey(), architecture, oversubscribed);
    const supervisor = await this.connect(hostId, key, connecting);
    await this.until(
      `host ${hostId} reporting to its tenant`,
      () =>
        this.tenants
          .instance(member.tenantId)
          .ctx.storage.sql.exec("SELECT heard_at FROM host_reports WHERE host_id = ?", hostId)
          .toArray().length,
      (reports) => reports === 1 && supervisor.isWelcomed(),
    );
    return supervisor;
  }

  private async dueAlarm(tenantId: string): Promise<(() => Promise<void>) | null> {
    const { object, ctx } = this.tenants.instance(tenantId);
    const at = ctx.storage.alarmAt;
    if (at === null || at > Date.now()) return null;
    ctx.storage.alarmAt = null;
    await ctx.unblocked();
    return () => (object as unknown as { alarm(): Promise<void> }).alarm();
  }

  async alarmFire(tenantId: string = TENANT_ID): Promise<boolean> {
    const alarm = await this.dueAlarm(tenantId);
    if (alarm === null) return false;
    await alarm();
    return true;
  }

  async alarmStep(tenantId: string = TENANT_ID): Promise<boolean> {
    const fired = await this.alarmFire(tenantId);
    if (fired) await this.runtime.settle();
    return fired;
  }

  async idlesFor(idleSeconds: number): Promise<void> {
    const response = await this.fetch(this.owner, "PUT", "/v1/session-lifecycle", JSON.stringify({ idleSeconds }));
    assert.equal(response.status, 200, await response.clone().text());
  }

  hostOnline(name: string): Promise<Host> {
    return this.online(this.owner, name);
  }

  async hostRecords(): Promise<HostRecord[]> {
    const listHostRecords = await imported<(env: unknown, tenantId: string) => Promise<HostRecord[]>>(
      "hosts.ts",
      "listHostRecords",
    );
    return listHostRecords(this.env, TENANT_ID);
  }

  async restartTenant(tenantId: string = TENANT_ID): Promise<void> {
    void this.tenants.restart(tenantId);
    await this.runtime.settle();
  }

  tenantRowsWritten(): number {
    return this.tenants.instance(TENANT_ID).ctx.storage.sql.rowsWritten;
  }

  private async defaultPersona(): Promise<string> {
    const personas = z
      .object({ personas: z.array(z.object({ personaId: z.string() })) })
      .parse(await this.call("listPersonas", { tenantId: TENANT_ID }));
    const [persona] = personas.personas;
    if (persona === undefined) throw new Error("the tenant opened without a default persona");
    return persona.personaId;
  }

  async holdsAgentCredentials(secretSetId?: string): Promise<void> {
    const personas = z
      .object({ personas: z.array(z.object({ secretSetId: z.string() })) })
      .parse(await this.call("listPersonas", { tenantId: TENANT_ID }));
    const [first] = personas.personas;
    const persona = secretSetId === undefined ? first : { secretSetId };
    if (persona === undefined) throw new Error("the tenant opened without a default persona");
    const members = [
      { kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-scenario" },
      { kind: "Variable", name: "GITHUB_TOKEN", value: "ghp-scenario" },
    ];
    for (const member of members) {
      await this.call("setSecretMember", {
        tenantId: TENANT_ID,
        caller: { kind: "Person", principalId: PRINCIPAL_ID },
        secretSetId: persona.secretSetId,
        member,
        githubUser: member.kind === "Variable" ? { githubUserId: 1, login: "scenario" } : null,
        now: Date.now(),
      });
    }
  }

  async startPrebuild(): Promise<void> {
    const listHosts = await imported<(env: unknown, tenantId: string) => Promise<HostRecord[]>>(
      "hosts.ts",
      "listHostRecords",
    );
    await installApp(this.db, TENANT_ID, "acme");
    const personaId = await this.defaultPersona();
    const prebuildId = newId();
    const [base] = CLAUDE_CODE_AMD64_RELEASE.bases;
    if (base === undefined) throw new Error("the release fixture carries no base image");
    await this.call("startHostPrebuild", {
      tenantId: TENANT_ID,
      commit: {
        prebuildId,
        personaId,
        key: { repository: REPOSITORY, inputDigest: "7".repeat(64), guestImageDigest: base.imageDigest },
        configSource: "RepositoryFile",
        defaultBranch: "main",
        headSha: "8".repeat(40),
        rootfsKey: "rootfs/scenario",
      },
      input: {
        principalId: PRINCIPAL_ID,
        startedBy: { kind: "Person", principalId: PRINCIPAL_ID },
        hosts: await listHosts(this.env, TENANT_ID),
        harness: "ClaudeCode",
        harnessVersion: CLAUDE_CODE_VERSION,
        endpoint: "https://api.scenario.test",
        start: {
          personaId,
          repository: REPOSITORY,
          model: "prebuild",
          prompt: `Run the setup step for prebuild ${prebuildId}`,
        },
      },
      apiOrigin: "https://api.scenario.test",
      now: Date.now(),
    });
  }

  async startSession(start: { prompt: string; tags: string[]; boxRetention?: BoxRetention }): Promise<Session> {
    const answer = z
      .object({ started: z.object({ kind: z.literal("Started"), started: StartedSessionSchema }) })
      .parse(await this.tryStartSession(start));
    return answer.started.started.session;
  }

  async tryStartSession(start: { prompt: string; tags: string[]; boxRetention?: BoxRetention }): Promise<unknown> {
    const listHosts = await imported<(env: unknown, tenantId: string) => Promise<HostRecord[]>>(
      "hosts.ts",
      "listHostRecords",
    );
    const personaId = await this.defaultPersona();
    return this.call("startSession", {
      tenantId: TENANT_ID,
      now: Date.now(),
      input: {
        principalId: PRINCIPAL_ID,
        startedBy: { kind: "Person", principalId: PRINCIPAL_ID },
        hosts: await listHosts(this.env, TENANT_ID),
        harness: "ClaudeCode",
        harnessVersion: CLAUDE_CODE_VERSION,
        endpoint: "https://api.scenario.test",
        start: {
          personaId,
          repository: REPOSITORY,
          model: "opus",
          prompt: start.prompt,
          boxRetention: start.boxRetention ?? "Auto",
          tags: start.tags,
        },
      },
    });
  }

  async sendTurn(sessionId: string, prompt: string, goal?: string): Promise<{ turnId: string }> {
    const listHosts = await imported<(env: unknown, tenantId: string) => Promise<HostRecord[]>>(
      "hosts.ts",
      "listHostRecords",
    );
    return z.object({ sent: z.object({ kind: z.literal("Sent"), turn: z.object({ turnId: z.string() }) }) }).parse(
      await this.call("sendTurn", {
        tenantId: TENANT_ID,
        sessionId,
        send: goal === undefined ? { prompt } : { prompt, goal },
        caller: { kind: "Person", principalId: PRINCIPAL_ID },
        hosts: await listHosts(this.env, TENANT_ID),
        now: Date.now(),
      }),
    ).sent.turn;
  }

  async session(sessionId: string): Promise<Session> {
    return z.object({ session: SessionSchema }).parse(await this.call("getSession", { tenantId: TENANT_ID, sessionId }))
      .session;
  }

  async subscribe(
    session: Session,
    subscription: { prompt: string; goal: string; events: string[]; crewTags: string[] },
  ): Promise<Subscription> {
    const created = z
      .object({ created: z.object({ kind: z.literal("Created"), subscription: SubscriptionSchema }) })
      .parse(
        await this.call("createSubscription", {
          tenantId: TENANT_ID,
          now: Date.now(),
          subscription: {
            sessionId: session.sessionId,
            expiresAt: new Date(Date.now() + 7 * 24 * 3_600_000).toISOString(),
            ...subscription,
          },
        }),
      );
    return created.created.subscription;
  }

  async turn(turnId: string): Promise<Turn> {
    return z.object({ turn: TurnSchema }).parse(await this.call("getTurn", { tenantId: TENANT_ID, turnId })).turn;
  }

  async subscription(subscriptionId: string): Promise<Subscription> {
    return z
      .object({ subscription: SubscriptionSchema })
      .parse(await this.call("getSubscription", { tenantId: TENANT_ID, subscriptionId })).subscription;
  }

  tenantOperations(): TenantOperations {
    return (this.tenants.instance(TENANT_ID).object as { operations: TenantOperations }).operations;
  }

  tenantSteps(): TenantSteps {
    return this.tenants.instance(TENANT_ID).object as TenantSteps;
  }

  tenantMetrics(): TenantMetricsStore {
    return (this.env.TENANT_METRICS as Namespace<TenantMetricsStore>).instance(TENANT_ID).object;
  }

  tenantSql(): SqlStorage {
    return this.tenants.instance(TENANT_ID).ctx.storage.sql as unknown as SqlStorage;
  }

  async transcript(
    sessionId: string,
    query: { after?: number; turnId?: string; limit?: number },
  ): Promise<{ lines: { lineSeq: number; turnId: string }[]; cursor: number; finished: boolean }> {
    const readTranscript = await imported<
      (env: unknown, caller: unknown, sessionId: string, query: unknown) => Promise<unknown>
    >("sessions.ts", "readTranscript");
    const outcome = await readTranscript(
      this.env,
      { tenantId: TENANT_ID, principalId: PRINCIPAL_ID },
      sessionId,
      query,
    );
    return z
      .object({
        ok: z.literal(true),
        value: z.object({
          lines: z.array(z.object({ lineSeq: z.number(), turnId: z.string() })),
          cursor: z.number(),
          finished: z.boolean(),
        }),
      })
      .parse(outcome).value;
  }

  async passes(ms: number): Promise<void> {
    await this.settle();
    for (let left = ms; left > 0; left -= STEP_MS) await this.tick(Math.min(STEP_MS, left));
  }

  async close(): Promise<void> {
    for (const host of this.hosts.values()) host.quiet();
    await this.server?.close();
    await this.github?.close();
    await this.access?.close();
    await this.dispatcher.destroy();
    await this.runtime.settle();
    const faults = flight.faults;
    flight.reset();
    this.runtime.close();
    assert.deepEqual(faults, [], "a Durable Object or the Worker threw during the scenario");
  }
}
