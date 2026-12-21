import { createECDH, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  ArbiterProviderSchema,
  BoxRetentionSchema,
  ClaudeSetupFailureReasonSchema,
  ClaudeSetupHarnessSchema,
  ConnectorAuthorizationFailureReasonSchema,
  GitHubTriggerEventSchema,
  HarnessSchema,
  HostArchitectureSchema,
  HostPlacementSchema,
  HostReportedHealthSchema,
  HostStateSchema,
  MetricKindSchema,
  MistralSignInFailureReasonSchema,
  OpenRouterAuthorizationFailureReasonSchema,
  PrebuildConfigSourceSchema,
  PrebuildFailurePhaseSchema,
  PrebuildStateSchema,
  RepositoryCredentialSourceSchema,
  SnapshotFailureReasonSchema,
  StartRefusalCodeSchema,
  StopFailureReasonSchema,
  SubscriptionEndReasonSchema,
  SubscriptionEventTypeSchema,
  SupervisorUpdatePhaseSchema,
  TenantEventTypeSchema,
  TenantUsageMeasureSchema,
  TenantUsageWindowSchema,
  TurnFailureReasonSchema,
  WorkResultSchema,
} from "@tumpel/schemas";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import * as central from "../../../src/db/central-schema.ts";
import { centralDb, durableDb } from "../../../src/db/client.ts";
import * as hostSchema from "../../../src/db/host-schema.ts";
import * as metricsSchema from "../../../src/db/metrics-schema.ts";
import * as tenantSchema from "../../../src/db/tenant-schema.ts";
import { importKeyEncryptionKey, seal, wrapDataKey } from "../../../src/envelope.ts";
import { CLAUDE_CODE_VERSION } from "../../../src/harness-catalog.ts";
import { seededId } from "../../../src/id.ts";
import { dataPointOf, type MetricDataPoint } from "../../../src/metrics-sink.ts";
import { type MetricBatch, metricPointsOf } from "../../../src/metrics-store.ts";
import { SESSION_NAME_ADJECTIVES, SESSION_NAME_ANIMALS } from "../../../src/session-names.ts";
import type { NewTenantEvent } from "../../../src/tenant-events.ts";
import { chunkKey, encodeChunk } from "../../../src/transcript.ts";
import { D1Database, migratedDatabase, migrateForward, Storage } from "./runtime.ts";

const ProfileSchema = z.object({
  seed: z.number().int(),
  principals: z.number().int().min(2),
  hosts: z.number().int().min(HostStateSchema.options.length),
  personas: z.number().int().min(HarnessSchema.options.length),
  secretSets: z.number().int().min(3),
  sessions: z.number().int().min(3),
  turnsPerSession: z.number().int().min(1),
  events: z.number().int().min(TenantEventTypeSchema.options.length),
  subscriptions: z.number().int().min(10),
  triggers: z
    .number()
    .int()
    .min(GitHubTriggerEventSchema.options.length + 3),
  crews: z.number().int().min(2),
  arbiters: z.number().int().min(ArbiterProviderSchema.options.length),
  rulings: z.number().int().min(1),
  prebuilds: z
    .number()
    .int()
    .min(PrebuildStateSchema.options.length - 1),
  claudeSetups: z.number().int().min(3),
  connectors: z.number().int().min(4),
  signIns: z.number().int().min(4),
  webhookEndpoints: z.number().int().min(2),
  pushSubscriptions: z.number().int().min(2),
  metrics: z.number().int().min(MetricKindSchema.options.length),
  metricPoints: z.number().int().min(1),
});

export type Profile = z.infer<typeof ProfileSchema>;

export const DATASETS = z
  .object({ ci: ProfileSchema, local: ProfileSchema })
  .parse(JSON.parse(readFileSync(new URL("./datasets.json", import.meta.url), "utf8")));

type Migration = { name: string; sql: string };
type Migrate = (storage: Storage, migrations: readonly Migration[]) => Promise<void>;

const SOURCE = new URL("../../../src/", import.meta.url);
const MIGRATIONS = new URL("../../../migrations/", import.meta.url);
const CHUNK = 100;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const OLD_TENANT_STEP = "0109_session_names";
export const DATASET_EPOCH = Date.parse("2026-11-21T11:00:00Z");
export const OTHER_TENANT_LIMITS = {
  writesPerMinute: 30,
  hostFramesPerMinute: 60,
  usage: [{ measure: "RowsWritten", window: "Day", limit: 50_000 }],
};
const OLD_CENTRAL_STEP = "0030";
const OLD_HOST_STEP = "0002_host_without_tenant";
const OLD_METRICS_STEP = "0002_metrics_in_analytics_engine";
const STORED_SESSION_STATES = ["Starting", "Idle", "Running", "Stopping", "Stopped", "Suspended", "Archived", "Failed"];
const STORED_CONNECTOR_FAILURES = ConnectorAuthorizationFailureReasonSchema.options.filter(
  (reason) => reason !== "RecallAccountConflict",
);
const WRITTEN_PREBUILD_STATES = PrebuildStateSchema.options.filter((state) => state !== "Converting");
const LIVE_SESSION_STATES = new Set(["Starting", "Running"]);
const TAGS = ["role:foreman", "crew:neon", "crew:amber", "team.api", "dev", "release-2026.12"];
const REPOSITORIES = ["https://github.com/acme/app", "https://github.com/acme/api", "https://github.com/acme/infra"];
const MODELS: Record<string, string[]> = {
  ClaudeCode: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  Codex: ["gpt-5.5-codex"],
  OpenCode: ["openrouter/claude-sonnet-5-5"],
  PiDev: ["claude-sonnet-5-5"],
  MistralAgent: ["devstral-large"],
  Gemini: ["gemini-3-pro"],
  Antigravity: ["gemini-3-pro"],
};

const oldPersonas = sqliteTable("personas", {
  personaId: text("persona_id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  harness: text("harness").notNull(),
  secretSetId: text("secret_set_id").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  boxDiskMib: integer("box_disk_mib").notNull(),
  boxMemoryMib: integer("box_memory_mib").notNull(),
  boxRetention: text("box_retention").notNull(),
  tumpelMcp: integer("tumpel_mcp").notNull(),
});

const oldSecretSets = sqliteTable("secret_sets", {
  secretSetId: text("secret_set_id").primaryKey(),
  name: text("name").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

const oldSessions = sqliteTable("sessions", {
  sessionId: text("session_id").primaryKey(),
  principalId: text("principal_id").notNull(),
  hostId: text("host_id").notNull(),
  boxId: text("box_id").notNull(),
  personaId: text("persona_id").notNull(),
  repository: text("repository").notNull(),
  harness: text("harness").notNull(),
  harnessVersion: text("harness_version").notNull(),
  model: text("model").notNull(),
  state: text("state").notNull(),
  lastLineSeq: integer("last_line_seq").notNull(),
  endpoint: text("endpoint").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  boxMemoryMib: integer("box_memory_mib").notNull(),
  boxDiskMib: integer("box_disk_mib").notNull(),
});

const oldTurns = sqliteTable("turns", {
  turnId: text("turn_id").primaryKey(),
  sessionId: text("session_id").notNull(),
  boxId: text("box_id").notNull(),
  prompt: text("prompt").notNull(),
  state: text("state").notNull(),
  lineCount: integer("line_count").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  hostId: text("host_id").notNull(),
  resultPrinted: integer("result_printed").notNull(),
  offerSent: integer("offer_sent").notNull(),
  unheldHeartbeats: integer("unheld_heartbeats").notNull(),
});

const oldHosts = sqliteTable("hosts", {
  hostId: text("host_id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  state: text("state").notNull(),
  architecture: text("architecture").notNull(),
  cpuCount: integer("cpu_count").notNull(),
  memoryBytes: integer("memory_bytes").notNull(),
  publicKey: text("public_key").notNull(),
  supervisorVersion: text("supervisor_version").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  labels: text("labels").notNull(),
  health: text("health").notNull(),
});

const oldHostRecord = sqliteTable("host", {
  hostId: text("host_id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  publicKey: text("public_key").notNull(),
  revoked: integer("revoked").notNull(),
});

const oldSeries = sqliteTable("series", {
  seriesId: integer("series_id").primaryKey(),
  metric: text("metric").notNull(),
  dimensions: text("dimensions").notNull(),
  firstSeenAt: integer("first_seen_at").notNull(),
  lastSeenAt: integer("last_seen_at").notNull(),
});

const oldRollup = sqliteTable("rollup", {
  resolution: text("resolution").notNull(),
  seriesId: integer("series_id").notNull(),
  bucketStart: integer("bucket_start").notNull(),
  count: integer("count").notNull(),
  sum: real("sum").notNull(),
  min: real("min").notNull(),
  max: real("max").notNull(),
  histogram: text("histogram").notNull(),
});

export type Random = {
  next(): number;
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  chance(probability: number): boolean;
  bytes(length: number): Uint8Array<ArrayBuffer>;
  hex(length: number): string;
  id(): string;
};

export const seededRandom = (seed: number): Random => {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  const bytes = (length: number): Uint8Array<ArrayBuffer> => Uint8Array.from({ length }, () => int(0, 255));
  return {
    next,
    int,
    pick: <T>(items: readonly T[]): T => {
      const item = items[int(0, items.length - 1)];
      if (item === undefined) throw new Error("the seeded generator cannot pick from an empty list");
      return item;
    },
    chance: (probability) => next() < probability,
    bytes,
    hex: (length) =>
      Buffer.from(bytes(Math.ceil(length / 2)))
        .toString("hex")
        .slice(0, length),
    id: () => seededId(bytes(16)),
  };
};

const cycle = <T>(items: readonly T[], at: number): T => {
  const item = items[at % items.length];
  if (item === undefined) throw new Error("the seeded generator cannot cycle an empty list");
  return item;
};

const chunked = <Row>(rows: Row[]): Row[][] =>
  Array.from({ length: Math.ceil(rows.length / CHUNK) }, (_, at) => rows.slice(at * CHUNK, (at + 1) * CHUNK));

const iso = (at: number): string => new Date(at).toISOString();

const sampleDimensions = (random: Random, hosts: readonly { hostId: string }[]): [string, string][] =>
  random.chance(0.2) ? [] : [["hostId", random.pick(hosts).hostId]];

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export type Known = {
  ownerToken: string;
  memberPrincipalIds: string[];
  otherTenantToken: string;
  transcriptSessionId: string;
  tenantId: string;
  principalId: string;
  otherTenantId: string;
  hostIds: string[];
  personaIds: string[];
  secretSetIds: string[];
  sessionIds: string[];
  oldSessionIds: string[];
  archivedSessionId: string;
  turnIds: string[];
  failedTurnId: string;
  steeredTurnId: string;
  handoverSessionId: string;
  stopFailureSessionId: string;
  snapshotSessionId: string;
  snapshotId: string;
  crewIds: string[];
  arbiterIds: string[];
  rulingIds: string[];
  subscriptionIds: string[];
  triggerIds: string[];
  prebuildIds: string[];
  failedPrebuildId: string;
  claudeSetupIds: string[];
  connectorIds: string[];
  mistralSignInIds: string[];
  openRouterAuthorizationIds: string[];
  webhookEndpointIds: string[];
  sampleMetric: string;
  turnMetric: string;
  pointsFrom: number;
  pointsTo: number;
};

export const transcriptLine = (lineSeq: number): string =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `line ${lineSeq}` }] } });

export type Dataset = {
  db: DatabaseSync;
  objects: [string, string | Uint8Array][];
  tenant: Storage;
  hosts: Map<string, Storage>;
  metrics: Storage;
  senders: Map<string, Storage>;
  points: MetricDataPoint[];
  known: Known;
};

type Setting = { profile: Profile; now: number; tenantId: string; principalId: string; secretsKek: string };

type HostSeed = typeof central.hosts.$inferInsert & { reported: boolean };

const imported = async <T>(path: string, name: string): Promise<T> => {
  const module: Record<string, unknown> = await import(new URL(path, SOURCE).href);
  return module[name] as T;
};

const migrationsBefore = (migrations: readonly Migration[], step: string): Migration[] => {
  const at = migrations.findIndex(({ name }) => name === step);
  if (at === -1) throw new Error(`no migration ${step} to seed old rows before`);
  return migrations.slice(0, at);
};

export const generate = async ({ profile, now, tenantId, principalId, secretsKek }: Setting): Promise<Dataset> => {
  const random = seededRandom(profile.seed);
  const migrate = await imported<Migrate>("durable-migrate.ts", "migrateDurableObject");
  const tenantMigrations = await imported<Migration[]>("tenant-migrations.ts", "TENANT_MIGRATIONS");
  const hostMigrations = await imported<Migration[]>("host-migrations.ts", "HOST_MIGRATIONS");
  const metricsMigrations = await imported<Migration[]>("tenant-metrics.ts", "METRICS_MIGRATIONS");
  const ago = (maxDays: number): number => now - random.int(HOUR_MS, maxDays * DAY_MS);
  const otherTenantId = `${tenantId}-other`;

  const principals = [
    { principalId, email: `${principalId}@scenario.test`, createdAt: ago(90), updatedAt: ago(1) },
    ...Array.from({ length: profile.principals - 1 }, (_, at) => {
      const createdAt = ago(90);
      return { principalId: random.id(), email: `member-${at}@acme.test`, createdAt, updatedAt: createdAt };
    }),
  ];
  const memberships = principals.map((principal, at) => ({
    tenantId,
    principalId: principal.principalId,
    role: at === 0 || at % 4 === 1 ? "Owner" : "Member",
    createdAt: principal.createdAt,
  }));
  const hosts: HostSeed[] = Array.from({ length: profile.hosts }, (_, at) => {
    const createdAt = ago(60);
    const state = cycle(HostStateSchema.options, at);
    return {
      hostId: random.id(),
      tenantId,
      name: `host-${at}`,
      state,
      architecture: cycle(HostArchitectureSchema.options, at),
      cpuCount: random.pick([4, 8, 16, 32]),
      memoryBytes: random.pick([16, 32, 64]) * 1024 ** 3,
      publicKey: Buffer.from(random.bytes(32)).toString("base64"),
      supervisorVersion: `0.${random.int(1, 9)}.${random.int(0, 30)}`,
      createdAt,
      updatedAt: createdAt + random.int(0, DAY_MS),
      labels: JSON.stringify(at % 3 === 0 ? [] : [random.pick(["gpu", "fast-disk", "eu-west"]), `rack=${at}`]),
      health: "Healthy",
      memoryOversubscriptionPercent: random.pick([0, 25, 50]),
      diskOversubscriptionPercent: random.pick([0, 100, 200]),
      placement: cycle(HostPlacementSchema.options, at),
      reported: state !== "Enrolled",
    };
  });
  const oldHostCount = Math.ceil(hosts.length / 2);

  const db = migratedDatabase(MIGRATIONS, OLD_CENTRAL_STEP);
  const d1 = new D1Database(db);
  const oldCentral = centralDb(d1 as never);
  const createdAt = ago(120);
  await oldCentral.insert(central.tenants).values([
    { tenantId, name: tenantId, createdAt, updatedAt: createdAt, tier: "Configured" },
    { tenantId: otherTenantId, name: "Acme side project", createdAt, updatedAt: createdAt, tier: "Free" },
  ]);
  for (const chunk of chunked(principals)) await oldCentral.insert(central.principals).values(chunk);
  for (const chunk of chunked(memberships)) await oldCentral.insert(central.memberships).values(chunk);
  await oldCentral
    .insert(central.memberships)
    .values({ tenantId: otherTenantId, principalId, role: "Member", createdAt: ago(30) });
  for (const chunk of chunked(hosts.slice(0, oldHostCount)))
    await oldCentral.insert(oldHosts).values(chunk.map(({ reported: _reported, ...host }) => oldHostRow(host)));
  migrateForward(db, MIGRATIONS, OLD_CENTRAL_STEP);
  const centralRows = centralDb(d1 as never);
  for (const chunk of chunked(hosts.slice(oldHostCount)))
    await centralRows.insert(central.hosts).values(chunk.map(({ reported: _reported, ...host }) => host));
  const devices = principals.flatMap((principal) =>
    Array.from({ length: random.int(principal.principalId === principalId ? 2 : 0, 3) }, (_, at) => {
      const at0 = ago(60);
      return {
        deviceId: random.id(),
        tokenSha256: sha256(random.hex(64)),
        tenantId,
        principalId: principal.principalId,
        name: `${principal.email.split("@")[0]} laptop ${at}`,
        createdAt: at0,
        lastUsedAt: at0 + random.int(0, 30 * DAY_MS),
      };
    }),
  );
  for (const chunk of chunked(devices)) await centralRows.insert(central.devices).values(chunk);
  const ownerToken = Buffer.from(random.bytes(32)).toString("base64url");
  const otherTenantToken = Buffer.from(random.bytes(32)).toString("base64url");
  await centralRows.insert(central.devices).values([
    {
      deviceId: random.id(),
      tokenSha256: sha256(ownerToken),
      tenantId,
      principalId,
      name: "scenario",
      createdAt: now - DAY_MS,
      lastUsedAt: now - 60_000,
    },
    {
      deviceId: random.id(),
      tokenSha256: sha256(otherTenantToken),
      tenantId: otherTenantId,
      principalId,
      name: "scenario side project",
      createdAt: now - DAY_MS,
      lastUsedAt: now - 60_000,
    },
  ]);
  const enrolmentTokens = Array.from({ length: profile.hosts + 2 }, (_, at) => {
    const minted = ago(30);
    return {
      enrolmentTokenId: random.id(),
      tokenSha256: sha256(random.hex(64)),
      tenantId,
      principalId: cycle(principals, at).principalId,
      state: at < profile.hosts ? "Spent" : "Unused",
      expiresAt: at === profile.hosts ? now + HOUR_MS : minted + 600_000,
      createdAt: minted,
      updatedAt: minted,
    };
  });
  for (const chunk of chunked(enrolmentTokens)) await centralRows.insert(central.enrolmentTokens).values(chunk);
  const invitations = Array.from({ length: 3 }, (_, at) => {
    const invited = ago(10);
    return {
      invitationId: random.id(),
      tokenSha256: sha256(random.hex(64)),
      tenantId,
      principalId,
      email: `invitee-${at}@acme.test`,
      role: cycle(["Member", "Owner"], at),
      createdAt: invited,
      expiresAt: at === 2 ? invited + DAY_MS : now + 7 * DAY_MS,
    };
  });
  await centralRows.insert(central.invitations).values(invitations);
  const clients = Array.from({ length: 3 }, (_, at) => ({
    clientId: random.id(),
    clientName: cycle(["Claude Desktop", "Dashboard", "Recall"], at),
    redirectUris: JSON.stringify([`https://client-${at}.acme.test/callback`]),
    createdAt: ago(60),
    firstParty: at === 1 ? 1 : 0,
  }));
  await centralRows.insert(central.oauthClients).values(clients);
  const tokens = clients.flatMap((client) => {
    const grantId = random.id();
    const issued = ago(20);
    return (["access", "refresh"] as const).map((kind) => ({
      tokenSha256: sha256(random.hex(64)),
      grantId,
      clientId: client.clientId,
      tenantId,
      principalId,
      kind,
      createdAt: issued,
      expiresAt: kind === "access" ? now + HOUR_MS : now + 30 * DAY_MS,
      spent: 0,
    }));
  });
  await centralRows.insert(central.oauthTokens).values(tokens);
  await centralRows.insert(central.tenantLimits).values({
    tenantId: otherTenantId,
    profile: JSON.stringify(OTHER_TENANT_LIMITS),
    updatedAt: ago(3),
  });

  const tenant = new Storage();
  await migrate(tenant, migrationsBefore(tenantMigrations, OLD_TENANT_STEP));
  const secretSets = Array.from({ length: profile.secretSets }, (_, at) => {
    const made = ago(100);
    return { secretSetId: random.id(), name: at === 0 ? "Default" : `set-${at}`, createdAt: made, updatedAt: made };
  });
  const oldPersonaCount = Math.ceil(profile.personas / 2);
  const personas = Array.from({ length: profile.personas }, (_, at) => {
    const made = ago(100);
    return {
      personaId: random.id(),
      tenantId,
      name: at === 0 ? "Builder" : `persona-${at}`,
      harness: cycle(HarnessSchema.options, at),
      createdAt: made,
      updatedAt: made + random.int(0, DAY_MS),
      boxMemoryMib: random.pick([2048, 4096, 8192]),
      boxRetention: cycle(BoxRetentionSchema.options, at),
      tumpelMcp: at % 2,
      boxDiskMib: at < oldPersonaCount ? random.pick([32768, 65536]) : random.pick([1024, 16384, 131072]),
      secretSetIds:
        at < oldPersonaCount
          ? [cycle(secretSets, at).secretSetId]
          : secretSets.slice(0, 1 + (at % 3)).map(({ secretSetId }) => secretSetId),
    };
  });
  const harnessVersion = (harness: string): string => (harness === "ClaudeCode" ? CLAUDE_CODE_VERSION : "1.4.2");
  const reportedHosts = hosts.filter((host) => host.reported);
  const sessions = Array.from({ length: profile.sessions }, (_, at) => {
    const persona = random.pick(personas);
    const host = random.pick(reportedHosts.length === 0 ? hosts : reportedHosts);
    const made = ago(45);
    return {
      sessionId: random.id(),
      principalId: random.chance(0.8) ? principalId : random.pick(principals).principalId,
      hostId: host.hostId,
      boxId: random.id(),
      personaId: persona.personaId,
      repository: random.pick(REPOSITORIES),
      harness: persona.harness,
      harnessVersion: harnessVersion(persona.harness),
      model: random.pick(MODELS[persona.harness] ?? ["claude-sonnet-5-5"]),
      state: cycle(STORED_SESSION_STATES, at),
      lastLineSeq: 0,
      endpoint: "https://api.scenario.test",
      createdAt: made,
      updatedAt: made + random.int(0, 3 * DAY_MS),
      boxMemoryMib: random.pick([4096, 8192, 16384]),
      boxDiskMib: random.pick([32768, 65536]),
      boxRetention: random.pick(BoxRetentionSchema.options),
      tags: TAGS.filter(() => random.chance(0.25)),
    };
  });
  sessions.sort((left, right) => left.createdAt - right.createdAt);
  const oldSessionCount = Math.ceil(sessions.length / 3);
  const failures = { turns: 0, setups: 0, connectors: 0 };
  const turns = sessions.flatMap((session) => {
    const count = random.int(1, profile.turnsPerSession);
    let at = session.createdAt;
    return Array.from({ length: count }, (_, index) => {
      at += random.int(60_000, Math.max(120_000, Math.floor((session.updatedAt - session.createdAt) / count)));
      const last = index === count - 1;
      const live = last && LIVE_SESSION_STATES.has(session.state);
      const state = live ? random.pick(["Offered", "Running"]) : random.chance(0.3) ? "Failed" : "Completed";
      const lineCount = live ? 0 : random.int(1, 40);
      session.lastLineSeq += lineCount;
      return {
        turnId: random.id(),
        sessionId: session.sessionId,
        boxId: session.boxId,
        prompt: random.pick([
          "Build the change described in the issue",
          "Review the open pull request and leave comments",
          "Fix the failing test in the scenario harness",
          "Summarise what changed since yesterday",
        ]),
        state,
        lineCount,
        createdAt: at,
        updatedAt: at + random.int(1_000, HOUR_MS),
        hostId: session.hostId,
        resultPrinted: state === "Completed" ? 1 : 0,
        offerSent: state === "Offered" ? random.int(0, 1) : 1,
        unheldHeartbeats: 0,
        failure: state === "Failed" ? cycle(TurnFailureReasonSchema.options, failures.turns++) : null,
        goal: random.chance(0.2) ? "the pull request is merged and CI is green" : null,
        warning: state === "Completed" && random.chance(0.1) ? "the harness printed no result line" : null,
      };
    });
  });
  const oldSessionIds = new Set(sessions.slice(0, oldSessionCount).map(({ sessionId }) => sessionId));

  const old = durableDb(tenant as never, tenantSchema);
  for (const chunk of chunked(secretSets)) old.insert(oldSecretSets).values(chunk).run();
  for (const chunk of chunked(personas.slice(0, oldPersonaCount)))
    old
      .insert(oldPersonas)
      .values(chunk.map(({ secretSetIds: [secretSetId = ""], ...persona }) => ({ ...persona, secretSetId })))
      .run();
  for (const chunk of chunked(sessions.slice(0, oldSessionCount)))
    old
      .insert(oldSessions)
      .values(chunk.map(({ boxRetention: _retention, tags: _tags, ...session }) => session))
      .run();
  for (const chunk of chunked(turns.filter((turn) => oldSessionIds.has(turn.sessionId))))
    old
      .insert(oldTurns)
      .values(chunk.map(({ failure: _failure, goal: _goal, warning: _warning, ...turn }) => turn))
      .run();
  for (const chunk of chunked(
    sessions.slice(0, oldSessionCount).flatMap(({ sessionId, tags }) => tags.map((tag) => ({ sessionId, tag }))),
  ))
    old.insert(tenantSchema.sessionTags).values(chunk).run();
  await migrate(tenant, tenantMigrations);
  const dataKey = await crypto.subtle.importKey("raw", random.bytes(32), { name: "AES-GCM" }, true, [
    "encrypt",
    "decrypt",
  ]);
  const wrapped = await wrapDataKey(await importKeyEncryptionKey(secretsKek), dataKey, random.bytes(12));
  const sealed = (plaintext: string, context: string): Promise<string> =>
    seal(dataKey, plaintext, context, random.bytes(12));

  const t = durableDb(tenant as never, tenantSchema);
  t.insert(tenantSchema.dataKeys).values({ dataKeyId: 1, wrapped, createdAt: now }).run();
  const usedNames = new Set(
    t
      .select({ name: tenantSchema.sessions.name })
      .from(tenantSchema.sessions)
      .all()
      .flatMap(({ name }) => (name === null ? [] : [name])),
  );
  const drawName = (): string => {
    for (;;) {
      const name = `${random.pick(SESSION_NAME_ADJECTIVES)} ${random.pick(SESSION_NAME_ANIMALS.slice(1))}`;
      if (usedNames.has(name)) continue;
      usedNames.add(name);
      return name;
    }
  };
  for (const chunk of chunked(personas.slice(oldPersonaCount)))
    t.insert(tenantSchema.personas)
      .values(chunk.map(({ secretSetIds: _sets, ...persona }) => persona))
      .run();
  for (const chunk of chunked(
    personas
      .slice(oldPersonaCount)
      .flatMap(({ personaId, secretSetIds }) => secretSetIds.map((secretSetId) => ({ personaId, secretSetId }))),
  ))
    t.insert(tenantSchema.personaSecretSets).values(chunk).run();
  t.insert(tenantSchema.personaMaxIdle)
    .values(personas.filter((_, at) => at % 3 === 1).map(({ personaId }) => ({ personaId, maxIdleSeconds: 1800 })))
    .run();
  const newSessions = sessions.slice(oldSessionCount);
  for (const chunk of chunked(newSessions))
    t.insert(tenantSchema.sessions)
      .values(
        chunk.map(({ boxRetention: _retention, tags: _tags, ...session }) => ({
          ...session,
          name: session.state === "Archived" && random.chance(0.5) ? null : drawName(),
        })),
      )
      .run();
  for (const chunk of chunked(newSessions.flatMap(({ sessionId, tags }) => tags.map((tag) => ({ sessionId, tag })))))
    t.insert(tenantSchema.sessionTags).values(chunk).run();
  for (const chunk of chunked(sessions))
    t.insert(tenantSchema.sessionBoxRetention)
      .values(chunk.map(({ sessionId, boxRetention }) => ({ sessionId, boxRetention })))
      .run();
  for (const chunk of chunked(turns.filter((turn) => !oldSessionIds.has(turn.sessionId))))
    t.insert(tenantSchema.turns)
      .values(
        chunk.map(({ failure: _failure, goal: _goal, warning: _warning, ...turn }) => ({
          ...turn,
          stoppedAtToolCall: turn.state === "Completed" && random.chance(0.05) ? 1 : 0,
        })),
      )
      .run();
  const failed = turns.flatMap((turn) => (turn.failure === null ? [] : [{ ...turn, reason: turn.failure }]));
  for (const chunk of chunked(failed))
    t.insert(tenantSchema.turnFailures)
      .values(
        chunk.map(({ turnId, sessionId, reason, updatedAt }) => ({
          turnId,
          sessionId,
          reason,
          detail: `the turn failed with ${reason}; send it again`,
          failedAt: iso(updatedAt),
          createdAt: updatedAt,
        })),
      )
      .run();
  for (const chunk of chunked(turns.filter((turn) => turn.goal !== null)))
    t.insert(tenantSchema.turnGoals)
      .values(chunk.map(({ turnId, goal, createdAt }) => ({ turnId, goal: goal ?? "", createdAt })))
      .run();
  for (const chunk of chunked(turns.filter((turn) => turn.warning !== null)))
    t.insert(tenantSchema.turnWarnings)
      .values(chunk.map(({ turnId, warning, updatedAt }) => ({ turnId, warning: warning ?? "", createdAt: updatedAt })))
      .run();
  const steered = turns.filter((_, at) => at % 7 === 3);
  const steers = steered.flatMap((turn) =>
    Array.from({ length: random.int(1, 3) }, (_, at) => ({
      steerId: random.id(),
      turnId: turn.turnId,
      prompt: cycle(["Also update the docs", "Stop and summarise", "Use the existing helper"], at),
      createdAt: turn.createdAt + (at + 1) * 1000,
      delivered: random.int(0, 1),
    })),
  );
  for (const chunk of chunked(steers)) t.insert(tenantSchema.steers).values(chunk).run();
  const handedOver = turns.filter((_, at) => at % 5 === 0);
  const handovers = handedOver.map((turn, at) => ({
    credentialHandoverId: random.id(),
    turnId: turn.turnId,
    hostId: turn.hostId,
    variableNames: JSON.stringify(at % 4 === 0 ? [] : ["GITHUB_TOKEN", "NPM_TOKEN"].slice(0, 1 + (at % 2))),
    createdAt: turn.createdAt,
    repositoryCredentialSource: cycle(RepositoryCredentialSourceSchema.options, at),
  }));
  for (const chunk of chunked(handovers)) t.insert(tenantSchema.credentialHandovers).values(chunk).run();
  const stopped = sessions.filter((session) => session.state === "Stopped" || session.state === "Failed");
  const stopFailures = stopped.flatMap((session, at) =>
    at % 2 === 0
      ? [
          {
            stopFailureId: random.id(),
            sessionId: session.sessionId,
            reason: cycle(StopFailureReasonSchema.options, at / 2),
            detail: "the host did not confirm the box stopped",
            failedAt: iso(session.updatedAt),
            createdAt: session.updatedAt,
          },
        ]
      : [],
  );
  for (const chunk of chunked(stopFailures)) t.insert(tenantSchema.stopFailures).values(chunk).run();
  const failedSessions = sessions.filter((session) => session.state === "Failed");
  for (const chunk of chunked(failedSessions))
    t.insert(tenantSchema.sessionFailures)
      .values(chunk.map(({ sessionId }) => ({ sessionId, reason: "BoxBootFailed", detail: "the box did not boot" })))
      .run();
  const snapshotted = turns.filter((turn, at) => turn.state === "Completed" && at % 3 === 0);
  const seqs = new Map<string, number>();
  const snapshots = snapshotted.map((turn) => {
    const snapshotSeq = (seqs.get(turn.sessionId) ?? 0) + 1;
    seqs.set(turn.sessionId, snapshotSeq);
    return {
      snapshotId: random.id(),
      sessionId: turn.sessionId,
      boxId: turn.boxId,
      turnId: turn.turnId,
      snapshotSeq,
      storageKey: `tenants/${tenantId}/sessions/${turn.sessionId}/snapshots/${snapshotSeq}`,
      createdAt: turn.updatedAt,
      updatedAt: turn.updatedAt + 30_000,
    };
  });
  const storedSnapshots = snapshots.filter((_, at) => at % 4 !== 3);
  const failedSnapshots = snapshots.filter((_, at) => at % 4 === 3);
  for (const chunk of chunked(storedSnapshots))
    t.insert(tenantSchema.snapshots)
      .values(chunk.map((snapshot) => ({ ...snapshot, sizeBytes: random.int(1, 4) * 1024 ** 3 })))
      .run();
  for (const chunk of chunked(failedSnapshots))
    t.insert(tenantSchema.snapshotFailures)
      .values(
        chunk.map(({ updatedAt: _updatedAt, ...snapshot }, at) => ({
          ...snapshot,
          reason: cycle(SnapshotFailureReasonSchema.options, at),
          detail: "the upload did not finish",
          failedAt: iso(snapshot.createdAt),
        })),
      )
      .run();
  const issued = newSessions.filter((_, at) => at % 6 === 1);
  for (const chunk of chunked(issued))
    t.insert(tenantSchema.sessionIssues)
      .values(
        chunk.map(({ sessionId }, at) => ({
          sessionId,
          issueNumber: 100 + at,
          title: `Seeded issue ${100 + at}`,
          htmlUrl: `https://github.com/acme/app/issues/${100 + at}`,
          branch: `issue-${100 + at}`,
        })),
      )
      .run();
  const spawned = newSessions.filter((_, at) => at % 6 === 2);
  for (const chunk of chunked(spawned))
    t.insert(tenantSchema.sessionOrigins)
      .values(
        chunk.map(({ sessionId }) => {
          const origin = random.pick(turns);
          return { sessionId, originSessionId: origin.sessionId, originTurnId: origin.turnId };
        }),
      )
      .run();

  for (const chunk of chunked(reportedHosts))
    t.insert(tenantSchema.hostReports)
      .values(
        chunk.map((host, at) => ({
          hostId: host.hostId,
          boxCapacity: random.pick([8, 16, 64]),
          channelProtocol: 3,
          memoryBudgetMib: 30_000,
          memoryHeldMib: random.int(0, 20_000),
          memoryAvailableMib: random.int(1_000, 30_000),
          diskBudgetMib: 500_000,
          diskHeldMib: random.int(0, 400_000),
          loadAverage: Math.round(random.next() * 800) / 100,
          heardAt: at === 0 ? now - 5_000 : ago(2),
          createdAt: host.createdAt,
          present: at === 0 ? 1 : 0,
          reportedHealth: cycle(HostReportedHealthSchema.options, at),
          suspendedDiskMib: at % 2 === 0 ? 0 : random.int(1, 64) * 1024,
        })),
      )
      .run();
  for (const host of reportedHosts.filter((_, at) => at % 2 === 0))
    t.insert(tenantSchema.hostDiskFree)
      .values({ hostId: host.hostId, diskAvailableMib: 120_000, diskFloorMib: 20_000 })
      .run();
  for (const [at, host] of hosts.entries())
    t.insert(tenantSchema.supervisorUpdateLatestSteps)
      .values({
        hostId: host.hostId,
        fromSha256: random.hex(64),
        toSha256: random.hex(64),
        releaseVersion: `v0.2.${random.int(1, 60)}`,
        boxesRunning: random.int(0, 4),
        phase: cycle(SupervisorUpdatePhaseSchema.options, at),
        at: iso(ago(5)),
      })
      .run();
  t.insert(tenantSchema.harnessPins)
    .values([
      { harness: "ClaudeCode", harnessVersion: CLAUDE_CODE_VERSION, updatedAt: ago(4) },
      { harness: "Codex", harnessVersion: "0.169.1", updatedAt: ago(4) },
    ])
    .run();

  const arbiters = Array.from({ length: profile.arbiters }, (_, at) => {
    const made = ago(30);
    return {
      arbiterId: random.id(),
      tenantId,
      name: `arbiter-${at}`,
      provider: cycle(ArbiterProviderSchema.options, at),
      model: at % 2 === 0 ? "claude-sonnet-5-5" : "openrouter/claude-sonnet-5-5",
      secretSetId: cycle(secretSets, at).secretSetId,
      createdAt: made,
      updatedAt: made,
    };
  });
  t.insert(tenantSchema.arbiters).values(arbiters).run();
  const crews = Array.from({ length: profile.crews }, (_, at) => {
    const made = ago(30);
    return {
      crewId: random.id(),
      tenantId,
      name: `crew-${cycle(["neon", "amber", "cobalt", "jade"], at)}-${at}`,
      foremanPersonaId: cycle(personas, at).personaId,
      createdAt: made,
      updatedAt: made,
    };
  });
  t.insert(tenantSchema.crews).values(crews).run();
  t.insert(tenantSchema.crewMembers)
    .values(
      crews.flatMap((crew, at) =>
        personas.slice(1, 2 + (at % 3)).map((persona, position) => ({
          crewId: crew.crewId,
          personaId: persona.personaId,
          model: random.pick(MODELS[persona.harness] ?? ["claude-sonnet-5-5"]),
          description: position === 0 ? "builds the change" : "reviews the change",
          position,
        })),
      ),
    )
    .run();
  t.insert(tenantSchema.crewArbiters)
    .values(
      crews
        .filter((_, at) => at % 2 === 1)
        .map(({ crewId }) => ({ crewId, arbiterId: random.pick(arbiters).arbiterId })),
    )
    .run();
  const objects: [string, string | Uint8Array][] = [];
  const lineSeqs = new Map<string, number>();
  for (const turn of turns) {
    if (turn.lineCount === 0) continue;
    const first = (lineSeqs.get(turn.sessionId) ?? 0) + 1;
    const last = first + turn.lineCount - 1;
    lineSeqs.set(turn.sessionId, last);
    const lines = Array.from({ length: turn.lineCount }, (_, at) => ({
      sessionId: turn.sessionId,
      lineSeq: first + at,
      tenantId,
      turnId: turn.turnId,
      text: transcriptLine(first + at),
      createdAt: turn.createdAt + at,
    }));
    objects.push([chunkKey(tenantId, turn.sessionId, turn.turnId, first, last), encodeChunk(lines).body]);
  }
  const rulings = Array.from({ length: profile.rulings }, (_, at) => {
    const arbiter = cycle(arbiters, at);
    const made = ago(30);
    const builder = Math.round(random.next() * 100) / 100;
    const document = JSON.stringify({
      state: "Two reviewers are free; the change touches the scenario harness.",
      choices: [
        { key: "builder", description: "The builder reviews its own change" },
        { key: "reviewer", description: "A second persona reviews the change" },
      ],
      probabilities:
        at % 7 === 0
          ? []
          : [
              { key: "builder", probability: builder },
              { key: "reviewer", probability: Math.round((1 - builder) * 100) / 100 },
            ],
    });
    const documentKey = `tenants/${tenantId}/rulings/${at}.json`;
    objects.push([documentKey, document]);
    return {
      rulingId: random.id(),
      arbiterId: arbiter.arbiterId,
      provider: arbiter.provider,
      model: arbiter.model,
      principalId,
      question: "Which reviewer should take the pull request?",
      pick: builder >= 0.5 ? "builder" : "reviewer",
      confidence: Math.max(builder, 1 - builder),
      inputTokens: random.int(200, 4000),
      outputTokens: random.int(20, 400),
      latencyMilliseconds: random.int(300, 9000),
      documentKey,
      documentDigest: sha256(document),
      documentSize: Buffer.byteLength(document),
      createdAt: made,
    };
  });
  rulings.sort((left, right) => left.createdAt - right.createdAt);
  for (const chunk of chunked(rulings)) t.insert(tenantSchema.rulings).values(chunk).run();
  for (const chunk of chunked(rulings))
    t.insert(tenantSchema.rulingArbiterModels)
      .values(chunk.map(({ rulingId, model }) => ({ rulingId, model })))
      .run();
  const recorded = rulings.filter((_, at) => at % 3 !== 0);
  for (const chunk of chunked(recorded))
    t.insert(tenantSchema.rulingOutcomes)
      .values(
        chunk.map(({ rulingId, createdAt: made }, at) => ({
          rulingId,
          verdict: at % 4 === 0 ? "Overruled" : "Followed",
          result: cycle(WorkResultSchema.options, at),
          note: at % 5 === 0 ? "" : "the pick held up in review",
          recordedByPrincipalId: principalId,
          recordedAt: made + HOUR_MS,
        })),
      )
      .run();
  for (const chunk of chunked(recorded.filter((_, at) => at % 4 === 0)))
    t.insert(tenantSchema.rulingOverrules)
      .values(chunk.map(({ rulingId }) => ({ rulingId, chosenKey: "reviewer" })))
      .run();
  for (const chunk of chunked(rulings.filter((_, at) => at % 2 === 0)))
    t.insert(tenantSchema.rulingCosts)
      .values(chunk.map(({ rulingId }) => ({ rulingId, costMicroUsd: random.int(100, 90_000) })))
      .run();
  for (const chunk of chunked(rulings.filter((_, at) => at % 5 === 1)))
    t.insert(tenantSchema.rulingTurnCallers)
      .values(
        chunk.map(({ rulingId }) => {
          const turn = random.pick(turns);
          return { rulingId, sessionId: turn.sessionId, turnId: turn.turnId };
        }),
      )
      .run();

  const liveSessions = sessions.filter((session) => session.state !== "Archived" && session.state !== "Failed");
  const triggers = Array.from({ length: profile.triggers }, (_, at) => {
    const made = ago(20);
    const github = at < GitHubTriggerEventSchema.options.length;
    const source = github ? "GitHub" : at === GitHubTriggerEventSchema.options.length ? "Connector" : "Schedule";
    return {
      triggerId: random.id(),
      name: `trigger-${at}`,
      source,
      personaId: cycle(personas, at).personaId,
      model: "claude-sonnet-5-5",
      prompt: github ? "Look at {{repository.full_name}}" : "Run the nightly review",
      principalId,
      createdAt: made,
      updatedAt: made,
      event: github ? cycle(GitHubTriggerEventSchema.options, at) : null,
    };
  });
  t.insert(tenantSchema.triggers)
    .values(triggers.map(({ event: _event, ...trigger }) => trigger))
    .run();
  const githubTriggers = triggers.flatMap((trigger) =>
    trigger.event === null ? [] : [{ ...trigger, event: trigger.event }],
  );
  const scheduled = triggers.filter((trigger) => trigger.source === "Schedule");
  const connectorTriggers = triggers.filter((trigger) => trigger.source === "Connector");
  t.insert(tenantSchema.triggerGithubEvents)
    .values(githubTriggers.map(({ triggerId, event }) => ({ triggerId, event })))
    .run();
  const conditions = githubTriggers.flatMap(({ triggerId }, at) =>
    at % 3 === 0
      ? []
      : [
          { triggerId, position: 0, field: "repository.full_name", value: "acme/app" },
          { triggerId, position: 1, field: "action", value: "opened" },
          { triggerId, position: 1, field: "action", value: "synchronize" },
        ],
  );
  if (conditions.length > 0) t.insert(tenantSchema.triggerConditions).values(conditions).run();
  for (const [at, trigger] of scheduled.entries()) {
    if (at % 2 === 0)
      t.insert(tenantSchema.triggerCronSchedules)
        .values({ triggerId: trigger.triggerId, expression: "0 3 * * *", timeZone: "Europe/Amsterdam" })
        .run();
    else
      t.insert(tenantSchema.triggerAtSchedules)
        .values({ triggerId: trigger.triggerId, at: iso(now + 14 * DAY_MS) })
        .run();
    if (at % 3 === 2)
      t.insert(tenantSchema.triggerSchedulePauses)
        .values({ triggerId: trigger.triggerId, pausedAt: ago(3) })
        .run();
    else
      t.insert(tenantSchema.triggerScheduleDues)
        .values({ triggerId: trigger.triggerId, dueAt: iso(now + 7 * DAY_MS) })
        .run();
    if (at % 2 === 0)
      t.insert(tenantSchema.triggerScheduleLastRuns)
        .values({ triggerId: trigger.triggerId, dueAt: iso(now - DAY_MS), firedAt: now - DAY_MS + 2_000 })
        .run();
  }
  t.insert(tenantSchema.triggerStartRepositories)
    .values(
      triggers
        .filter((_, at) => at % 2 === 1)
        .map(({ triggerId }) => ({ triggerId, repository: random.pick(REPOSITORIES) })),
    )
    .run();
  const targeted = liveSessions[0];
  const targetTrigger = scheduled[0];
  if (targeted !== undefined && targetTrigger !== undefined)
    t.insert(tenantSchema.triggerSessionTargets)
      .values({ triggerId: targetTrigger.triggerId, sessionId: targeted.sessionId })
      .run();
  for (const chunk of chunked(newSessions.filter((_, at) => at % 6 === 3)))
    t.insert(tenantSchema.sessionTriggerOrigins)
      .values(
        chunk.map(({ sessionId }) => ({
          sessionId,
          triggerId: random.pick(triggers).triggerId,
          deliveryId: random.id(),
        })),
      )
      .run();
  await centralRows.insert(central.triggerRoutes).values(
    githubTriggers.map(({ triggerId, event, updatedAt }) => ({
      triggerId,
      tenantId,
      source: "GitHub",
      event,
      updatedAt,
    })),
  );
  const routeConditions = conditions.map((condition) => ({ ...condition }));
  if (routeConditions.length > 0) await centralRows.insert(central.triggerRouteConditions).values(routeConditions);

  const subscriptionVariants = [
    "Active",
    "ByRequest",
    "DeliveryFailed",
    "CrewFailing",
    "CreditExhausted",
    "StartsRefused",
    ...SubscriptionEndReasonSchema.options,
  ];
  const subscribed = liveSessions.length === 0 ? sessions : liveSessions;
  const subscriptions = Array.from({ length: profile.subscriptions }, (_, at) => {
    const session = cycle(subscribed, at);
    const made = session.createdAt + 60_000;
    return {
      subscriptionId: random.id(),
      sessionId: session.sessionId,
      prompt: "Hand out the next step of the epic",
      goal: "the epic is merged",
      expiresAt: iso(at % 5 === 4 ? now - DAY_MS : now + 7 * DAY_MS),
      cursorEventId: 0,
      createdAt: made,
      updatedAt: made,
      crewFailuresInARow: at % 3,
      deliveryFailuresInARow: 0,
      startRefusalsInARow: 0,
      variant: cycle(subscriptionVariants, at),
      turnId: turns.find((turn) => turn.sessionId === session.sessionId)?.turnId ?? "",
    };
  });
  t.insert(tenantSchema.subscriptions)
    .values(subscriptions.map(({ variant: _variant, turnId: _turnId, ...subscription }) => subscription))
    .run();
  t.insert(tenantSchema.subscriptionEvents)
    .values(
      subscriptions.flatMap(({ subscriptionId }, at) =>
        SubscriptionEventTypeSchema.options
          .filter((_, index) => (index + at) % 3 === 0)
          .map((event) => ({ subscriptionId, event })),
      ),
    )
    .run();
  const mcpPersonas = new Set(personas.filter(({ tumpelMcp }) => tumpelMcp === 1).map(({ personaId }) => personaId));
  const crewSessions = new Set(
    sessions.filter(({ personaId }) => mcpPersonas.has(personaId)).map(({ sessionId }) => sessionId),
  );
  const crewTagged = subscriptions.filter(({ sessionId }) => crewSessions.has(sessionId));
  if (crewTagged.length > 0)
    t.insert(tenantSchema.subscriptionCrewTags)
      .values(crewTagged.map(({ subscriptionId }, at) => ({ subscriptionId, tag: `crew:${at}` })))
      .run();
  for (const subscription of subscriptions) {
    const { subscriptionId, variant, turnId } = subscription;
    const pausedAt = iso(subscription.createdAt + HOUR_MS);
    if (variant === "Active") t.insert(tenantSchema.subscriptionActives).values({ subscriptionId }).run();
    else if (variant === "ByRequest")
      t.insert(tenantSchema.subscriptionRequestedPauses)
        .values({ subscriptionId, message: "waiting on a decision", pausedAt })
        .run();
    else if (variant === "DeliveryFailed")
      t.insert(tenantSchema.subscriptionDeliveryFailedPauses).values({ subscriptionId, turnId, pausedAt }).run();
    else if (variant === "CrewFailing")
      t.insert(tenantSchema.subscriptionCrewFailingPauses).values({ subscriptionId, pausedAt }).run();
    else if (variant === "CreditExhausted")
      t.insert(tenantSchema.subscriptionCreditExhaustedPauses).values({ subscriptionId, turnId, pausedAt }).run();
    else if (variant === "StartsRefused")
      t.insert(tenantSchema.subscriptionStartsRefusedPauses).values({ subscriptionId, pausedAt }).run();
    else t.insert(tenantSchema.subscriptionEnds).values({ subscriptionId, reason: variant, endedAt: pausedAt }).run();
  }

  const prebuilds = Array.from({ length: profile.prebuilds }, (_, at) => {
    const made = ago(20);
    return {
      prebuildId: random.id(),
      personaId: cycle(personas, at).personaId,
      repository: cycle(REPOSITORIES, at),
      defaultBranch: "main",
      inputDigest: random.hex(64),
      guestImageDigest: random.hex(64),
      configSource: cycle(PrebuildConfigSourceSchema.options, at),
      headSha: random.hex(40),
      rootfsKey: `rootfs/${random.hex(16)}`,
      state: cycle(WRITTEN_PREBUILD_STATES, at),
      startedAt: iso(made),
      logUrl: `https://app.scenario.test/prebuilds/${at}/log`,
      createdAt: made,
      updatedAt: made + 600_000,
    };
  });
  t.insert(tenantSchema.prebuilds).values(prebuilds).run();
  const builder = cycle(hosts, 0);
  const prebuildStarts = prebuilds.map((prebuild) => ({
    sessionId: `${prebuild.prebuildId}-build`,
    principalId,
    hostId: builder.hostId,
    boxId: `${prebuild.prebuildId}-box`,
    personaId: prebuild.personaId,
    repository: prebuild.repository,
    harness: "ClaudeCode",
    harnessVersion: CLAUDE_CODE_VERSION,
    model: "claude-sonnet-5-5",
    state: "Archived",
    lastLineSeq: 0,
    endpoint: "https://api.scenario.test",
    createdAt: prebuild.createdAt,
    updatedAt: prebuild.updatedAt,
  }));
  for (const chunk of chunked(prebuildStarts)) t.insert(tenantSchema.sessions).values(chunk).run();
  for (const chunk of chunked(prebuilds))
    t.insert(tenantSchema.prebuildSessions)
      .values(chunk.map(({ prebuildId, createdAt }) => ({ prebuildId, sessionId: `${prebuildId}-build`, createdAt })))
      .run();
  const done = prebuilds.filter((prebuild) => prebuild.state === "Done");
  if (done.length > 0)
    t.insert(tenantSchema.prebuildLayers)
      .values(
        done.map(({ prebuildId, updatedAt }) => ({
          prebuildId,
          layerDigest: random.hex(64),
          layerSizeBytes: random.int(100, 900) * 1024 ** 2,
          finishedAt: iso(updatedAt),
          createdAt: updatedAt,
        })),
      )
      .run();
  const failedPrebuilds = prebuilds.filter((prebuild) => prebuild.state === "Failed");
  if (failedPrebuilds.length > 0)
    t.insert(tenantSchema.prebuildFailures)
      .values(
        failedPrebuilds.map(({ prebuildId, updatedAt }, at) => ({
          prebuildId,
          phase: cycle(PrebuildFailurePhaseSchema.options, at),
          detail: "the devcontainer build exited with status 1",
          fix: "Fix the devcontainer and start the prebuild again",
          finishedAt: iso(updatedAt),
          createdAt: updatedAt,
        })),
      )
      .run();

  const claudeSetups = Array.from({ length: profile.claudeSetups }, (_, at) => {
    const made = ago(10);
    const state = at < 3 ? cycle(["Starting", "AwaitingCode", "Minting"], at) : at % 2 === 0 ? "Completed" : "Failed";
    const ended = state === "Completed" || state === "Failed";
    return {
      claudeSetupId: random.id(),
      principalId,
      secretSetId: cycle(secretSets, at).secretSetId,
      hostId: random.pick(hosts).hostId,
      boxId: random.id(),
      harnessVersion: CLAUDE_CODE_VERSION,
      endpoint: "https://api.scenario.test",
      state,
      phaseDueAt: now + 10 * 60_000,
      signInUrl: state === "AwaitingCode" ? "https://claude.ai/oauth/authorize?code=seeded" : null,
      sealedCode: null,
      reason: state === "Failed" ? cycle(ClaudeSetupFailureReasonSchema.options, failures.setups++) : null,
      detail: state === "Failed" ? "the setup box did not finish" : null,
      expiresAt: state === "Completed" ? iso(now + 300 * DAY_MS) : null,
      endedAt: ended ? made + 300_000 : null,
      createdAt: made,
      updatedAt: made + 300_000,
      harness: cycle(ClaudeSetupHarnessSchema.options, at),
      userCode: state === "AwaitingCode" && at % 2 === 0 ? "ABCD-1234" : null,
      boxMemoryMib: 4096,
      boxDiskMib: 32768,
    };
  });
  t.insert(tenantSchema.claudeSetups).values(claudeSetups).run();

  const connectors = Array.from({ length: profile.connectors }, (_, at) => {
    const made = ago(15);
    return {
      connectorId: random.id(),
      name: `connector-${at}`,
      createdAt: made,
      updatedAt: made,
      auth: at % 2 === 0 ? "Static" : "OAuth",
    };
  });
  t.insert(tenantSchema.connectorNames)
    .values(connectors.map(({ auth: _auth, ...connector }) => connector))
    .run();
  for (const [at, connector] of connectors.entries()) {
    const url = `https://mcp-${at}.acme.test/mcp`;
    const { connectorId, createdAt: made } = connector;
    if (connector.auth === "Static") {
      t.insert(tenantSchema.staticConnectors).values({ connectorId, url }).run();
      if (at % 4 === 0)
        t.insert(tenantSchema.staticConnectorTokens)
          .values({
            connectorId,
            tokenSealed: await sealed(`static-token-${at}`, `connector/${connectorId}/credential`),
            connectedAt: made,
          })
          .run();
      continue;
    }
    t.insert(tenantSchema.oauthConnectors).values({ connectorId, url }).run();
    const kind = Math.floor(at / 2) % 3;
    if (kind === 0)
      t.insert(tenantSchema.oauthConnectorGrants)
        .values({
          connectorId,
          issuer: `https://auth-${at}.acme.test`,
          tokenEndpoint: `https://auth-${at}.acme.test/token`,
          clientId: random.id(),
          resource: url,
          bundleSealed: await sealed(
            JSON.stringify({
              kind: "Refreshable",
              accessToken: `access-${at}`,
              refreshToken: `refresh-${at}`,
              expiresAt: now + HOUR_MS,
            }),
            `connector/${connectorId}/credential`,
          ),
          connectedAt: made,
          updatedAt: made,
        })
        .run();
    if (kind === 1)
      t.insert(tenantSchema.connectorDisconnections)
        .values({ connectorId, disconnectedAt: made + DAY_MS })
        .run();
    if (kind === 2)
      t.insert(tenantSchema.connectorAuthorizationFailures)
        .values({
          connectorId,
          reason: cycle(STORED_CONNECTOR_FAILURES, failures.connectors++),
          detail: "the authorization server refused the grant",
          failedAt: made + HOUR_MS,
        })
        .run();
  }
  for (const [at, { triggerId }] of connectorTriggers.entries())
    t.insert(tenantSchema.triggerConnectorEvents)
      .values({ triggerId, connectorId: cycle(connectors, at).connectorId, event: "item.created" })
      .run();
  const webhooked = connectors.filter((_, at) => at % 3 === 0);
  for (const [at, { connectorId, createdAt: made }] of webhooked.entries()) {
    t.insert(tenantSchema.connectorWebhooks).values({ connectorId, connectedAt: made, updatedAt: made }).run();
    t.insert(tenantSchema.connectorWebhookEvents)
      .values([
        { connectorId, event: "item.created" },
        { connectorId, event: "item.updated" },
      ])
      .run();
    if (at % 2 === 0)
      t.insert(tenantSchema.connectorWebhookRegistrations)
        .values({
          connectorId,
          registrationId: random.id(),
          deleteUrl: `https://hooks.acme.test/${at}`,
          secretSealed: await sealed(`webhook-secret-${at}`, `connector/${connectorId}/webhook-secret`),
        })
        .run();
    else
      t.insert(tenantSchema.connectorWebhookFailures)
        .values({ connectorId, detail: "the registration answered 403" })
        .run();
  }

  const mistral = Array.from({ length: Math.ceil(profile.signIns / 2) }, (_, at) => {
    const made = ago(10);
    return {
      mistralSignInId: random.id(),
      principalId,
      secretSetId: cycle(secretSets, at).secretSetId,
      processId: random.id(),
      createdAt: made,
      updatedAt: made,
    };
  });
  t.insert(tenantSchema.mistralSignIns).values(mistral).run();
  for (const [at, { mistralSignInId, createdAt: made }] of mistral.entries()) {
    const phase = at % 4;
    if (phase === 0)
      t.insert(tenantSchema.mistralSignInWaits)
        .values({
          mistralSignInId,
          signInUrl: "https://console.mistral.ai/sign-in/seeded",
          pollUrl: "https://console.mistral.ai/poll",
          verifierSealed: await sealed(random.hex(43), `mistral-sign-in/${mistralSignInId}/verifier`),
          expiresAt: now + 600_000,
        })
        .run();
    if (phase === 1)
      t.insert(tenantSchema.mistralSignInExchanges)
        .values({ mistralSignInId, exchangeDueAt: now + 60_000 })
        .run();
    if (phase === 2)
      t.insert(tenantSchema.mistralSignInCompletions)
        .values({ mistralSignInId, completedAt: made + 120_000 })
        .run();
    if (phase === 3)
      t.insert(tenantSchema.mistralSignInFailures)
        .values({
          mistralSignInId,
          reason: cycle(MistralSignInFailureReasonSchema.options, Math.floor(at / 4)),
          detail: "the sign-in did not finish",
          failedAt: made + 120_000,
        })
        .run();
  }
  const openRouter = Array.from({ length: Math.floor(profile.signIns / 2) }, (_, at) => {
    const made = ago(10);
    return {
      openrouterAuthorizationId: random.id(),
      principalId,
      secretSetId: cycle(secretSets, at).secretSetId,
      keyLabel: `tumpel ${at}`,
      createdAt: made,
      updatedAt: made,
    };
  });
  t.insert(tenantSchema.openrouterAuthorizations).values(openRouter).run();
  for (const [at, { openrouterAuthorizationId, createdAt: made }] of openRouter.entries()) {
    const phase = at % 4;
    if (phase === 0)
      t.insert(tenantSchema.openrouterAuthorizationWaits)
        .values({
          openrouterAuthorizationId,
          authorizeUrl: "https://openrouter.ai/auth?callback_url=seeded",
          verifierSealed: await sealed(
            random.hex(43),
            `openrouter-authorization/${openrouterAuthorizationId}/verifier`,
          ),
          callbackDueAt: now + 600_000,
        })
        .run();
    if (phase === 1)
      t.insert(tenantSchema.openrouterAuthorizationExchanges)
        .values({ openrouterAuthorizationId, exchangeDueAt: now + 60_000 })
        .run();
    if (phase === 2)
      t.insert(tenantSchema.openrouterAuthorizationCompletions)
        .values({ openrouterAuthorizationId, completedAt: made + 120_000 })
        .run();
    if (phase === 3)
      t.insert(tenantSchema.openrouterAuthorizationFailures)
        .values({
          openrouterAuthorizationId,
          reason: cycle(OpenRouterAuthorizationFailureReasonSchema.options, Math.floor(at / 4)),
          detail: "the exchange did not finish",
          failedAt: made + 120_000,
        })
        .run();
  }

  const pushSubscriptions: (typeof tenantSchema.pushSubscriptions.$inferInsert)[] = [];
  for (let at = 0; at < profile.pushSubscriptions; at++) {
    const pushSubscriptionId = random.id();
    const device = createECDH("prime256v1");
    device.setPrivateKey(Buffer.from(random.bytes(32)));
    pushSubscriptions.push({
      pushSubscriptionId,
      principalId,
      endpoint: `https://push.scenario.test/send/${random.hex(32)}`,
      p256dh: device.getPublicKey().toString("base64url"),
      authSealed: await sealed(
        Buffer.from(random.bytes(16)).toString("base64url"),
        `push-subscription/${pushSubscriptionId}/auth`,
      ),
      createdAt: ago(20),
      disabledAt: at === profile.pushSubscriptions - 1 ? ago(1) : null,
    });
  }
  t.insert(tenantSchema.pushSubscriptions).values(pushSubscriptions).run();
  t.insert(tenantSchema.pushSubscriptionEvents)
    .values(
      pushSubscriptions.flatMap(({ pushSubscriptionId }, at) =>
        ["TurnFailed", "SessionIdle", "SubscriptionPaused"]
          .slice(0, 1 + (at % 3))
          .map((event) => ({ pushSubscriptionId, event })),
      ),
    )
    .run();

  const events = buildEvents(random, profile, {
    now,
    principalId,
    personas,
    turns,
    hosts,
    prebuilds,
    subscriptions,
    triggers,
  });
  const tagsOf = new Map(sessions.map(({ sessionId, tags }) => [sessionId, JSON.stringify(tags)]));
  for (const chunk of chunked(events))
    t.insert(tenantSchema.events)
      .values(chunk.map(({ sessionId: _sessionId, ...event }) => event))
      .run();
  for (const chunk of chunked(
    events.flatMap(({ eventId, sessionId }) =>
      sessionId === null ? [] : [{ eventId, sessionId, tags: tagsOf.get(sessionId) ?? "[]" }],
    ),
  ))
    t.insert(tenantSchema.eventSessions).values(chunk).run();
  const lastEventId = events.at(-1)?.eventId ?? 0;
  const webhookEndpoints = Array.from({ length: profile.webhookEndpoints }, (_, at) => ({
    webhookEndpointId: random.id(),
    url: `https://hooks.acme.test/tumpel/${at}`,
    startEventId: at === 0 ? 0 : lastEventId,
    createdAt: ago(20),
  }));
  t.insert(tenantSchema.webhookEndpoints).values(webhookEndpoints).run();
  t.insert(tenantSchema.webhookEndpointEvents)
    .values(
      webhookEndpoints.flatMap(({ webhookEndpointId }, at) =>
        TenantEventTypeSchema.options
          .filter((_, index) => (index + at) % 4 === 0)
          .map((event) => ({ webhookEndpointId, event })),
      ),
    )
    .run();
  const failing = webhookEndpoints[1];
  if (failing !== undefined)
    t.insert(tenantSchema.webhookFailings)
      .values({
        webhookEndpointId: failing.webhookEndpointId,
        detail: "the endpoint answered 502",
        failingSince: iso(ago(1)),
      })
      .run();

  const hostStores = new Map<string, Storage>();
  for (const host of hosts) {
    const storage = new Storage();
    await migrate(storage, migrationsBefore(hostMigrations, OLD_HOST_STEP));
    const oldHost = durableDb(storage as never, hostSchema);
    oldHost
      .insert(oldHostRecord)
      .values({ hostId: host.hostId, tenantId, publicKey: host.publicKey, revoked: host.state === "Revoked" ? 1 : 0 })
      .run();
    const received = random.int(0, 50_000);
    oldHost
      .insert(hostSchema.ledger)
      .values({ ledgerId: 1, received, sent: received + random.int(0, 40), unacked: "[]" })
      .run();
    await migrate(storage, hostMigrations);
    hostStores.set(host.hostId, storage);
  }

  const metrics = new Storage();
  await migrate(metrics, migrationsBefore(metricsMigrations, OLD_METRICS_STEP));
  const instruments: MetricBatch["instruments"] = Array.from({ length: profile.metrics }, (_, at) => {
    const kind = cycle(MetricKindSchema.options, at);
    return kind === "Turn"
      ? { metric: `deploy.duration.${at}`, unit: "s", kind, description: "How long a deploy a turn started took" }
      : { metric: `queue.depth.${at}`, unit: "{job}", kind, description: "Jobs waiting in the CI queue" };
  });
  const oldMetrics = durableDb(metrics as never, metricsSchema);
  const declared = ago(30);
  oldMetrics
    .insert(metricsSchema.metric)
    .values(instruments.map((instrument) => ({ ...instrument, createdAt: declared, updatedAt: declared })))
    .run();
  oldMetrics
    .insert(oldSeries)
    .values(
      instruments.map(({ metric }, at) => ({
        seriesId: at + 1,
        metric,
        dimensions: "{}",
        firstSeenAt: declared,
        lastSeenAt: declared,
      })),
    )
    .run();
  oldMetrics
    .insert(oldRollup)
    .values(
      instruments.map((_, at) => ({
        resolution: "Hour",
        seriesId: at + 1,
        bucketStart: declared - (declared % HOUR_MS),
        count: 3,
        sum: 30,
        min: 5,
        max: 15,
        histogram: "[]",
      })),
    )
    .run();
  await migrate(metrics, metricsMigrations);
  const pointsFrom = now - 3 * HOUR_MS - 17 * 60_000;
  const pointsTo = now - 60_000;
  const sampleMetric = instruments.find(({ kind }) => kind === "Sample")?.metric ?? "";
  const turnMetric = instruments.find(({ kind }) => kind === "Turn")?.metric ?? "";
  const pointAt = (): string => iso(random.int(pointsFrom, pointsTo));
  const batch: MetricBatch = {
    instruments,
    samples: Array.from({ length: Math.ceil(profile.metricPoints / 2) }, () => ({
      metric: random.pick(instruments.filter(({ kind }) => kind === "Sample")).metric,
      at: pointAt(),
      value: random.int(0, 40),
      dimensions: Object.fromEntries(sampleDimensions(random, hosts)),
    })),
    turns: Array.from({ length: Math.floor(profile.metricPoints / 2) }, () => {
      const turn = random.pick(turns);
      return {
        metric: random.chance(0.8) ? turnMetric : random.pick(instruments.filter(({ kind }) => kind === "Turn")).metric,
        at: pointAt(),
        value: random.int(5, 900),
        dimensions: { harness: "ClaudeCode" },
        turnId: turn.turnId,
        sessionId: turn.sessionId,
      };
    }),
  };
  const points = metricPointsOf(tenantId, batch).map((point) => dataPointOf(point));

  const senders = new Map<string, Storage>();
  for (const { webhookEndpointId, startEventId } of webhookEndpoints) {
    const storage = new Storage();
    await storage.put("state", { tenantId, webhookEndpointId, cursorEventId: startEventId });
    senders.set(`${tenantId}/${webhookEndpointId}`, storage);
  }

  const archived = sessions.find((session) => session.state === "Archived");
  const transcribed = sessions.find((session) => session.state === "Stopped" && session.lastLineSeq > 0);
  const firstFailed = failed[0];
  const firstSteered = steered[0];
  const firstHandover = handedOver[0];
  const firstStop = stopFailures[0];
  const firstSnapshot = storedSnapshots[0];
  const firstFailedPrebuild = failedPrebuilds[0];
  if (
    archived === undefined ||
    firstFailed === undefined ||
    firstSteered === undefined ||
    firstHandover === undefined ||
    firstStop === undefined ||
    firstSnapshot === undefined ||
    firstFailedPrebuild === undefined ||
    transcribed === undefined
  )
    throw new Error(`profile ${JSON.stringify(profile)} is too small to give every read a seeded row`);
  return {
    db,
    objects,
    tenant,
    hosts: hostStores,
    metrics,
    senders,
    points,
    known: {
      ownerToken,
      memberPrincipalIds: principals.slice(1).map((principal) => principal.principalId),
      otherTenantToken,
      transcriptSessionId: transcribed.sessionId,
      tenantId,
      principalId,
      otherTenantId,
      hostIds: hosts.map(({ hostId }) => hostId),
      personaIds: personas.map(({ personaId }) => personaId),
      secretSetIds: secretSets.map(({ secretSetId }) => secretSetId),
      sessionIds: sessions.map(({ sessionId }) => sessionId),
      oldSessionIds: [...oldSessionIds],
      archivedSessionId: archived.sessionId,
      turnIds: turns.map(({ turnId }) => turnId),
      failedTurnId: firstFailed.turnId,
      steeredTurnId: firstSteered.turnId,
      handoverSessionId: firstHandover.sessionId,
      stopFailureSessionId: firstStop.sessionId,
      snapshotSessionId: firstSnapshot.sessionId,
      snapshotId: firstSnapshot.snapshotId,
      crewIds: crews.map(({ crewId }) => crewId),
      arbiterIds: arbiters.map(({ arbiterId }) => arbiterId),
      rulingIds: rulings.map(({ rulingId }) => rulingId),
      subscriptionIds: subscriptions.map(({ subscriptionId }) => subscriptionId),
      triggerIds: triggers.map(({ triggerId }) => triggerId),
      prebuildIds: prebuilds.map(({ prebuildId }) => prebuildId),
      failedPrebuildId: firstFailedPrebuild.prebuildId,
      claudeSetupIds: claudeSetups.map(({ claudeSetupId }) => claudeSetupId),
      connectorIds: connectors.map(({ connectorId }) => connectorId),
      mistralSignInIds: mistral.map(({ mistralSignInId }) => mistralSignInId),
      openRouterAuthorizationIds: openRouter.map(({ openrouterAuthorizationId }) => openrouterAuthorizationId),
      webhookEndpointIds: webhookEndpoints.map(({ webhookEndpointId }) => webhookEndpointId),
      sampleMetric,
      turnMetric,
      pointsFrom,
      pointsTo,
    },
  };
};

const oldHostRow = (host: typeof central.hosts.$inferInsert): typeof oldHosts.$inferInsert => ({
  hostId: host.hostId,
  tenantId: host.tenantId,
  name: host.name,
  state: host.state,
  architecture: host.architecture,
  cpuCount: host.cpuCount,
  memoryBytes: host.memoryBytes,
  publicKey: host.publicKey,
  supervisorVersion: host.supervisorVersion,
  createdAt: host.createdAt,
  updatedAt: host.updatedAt,
  labels: host.labels ?? "[]",
  health: host.health ?? "Healthy",
});

type EventSources = {
  now: number;
  principalId: string;
  personas: { personaId: string }[];
  turns: { turnId: string; sessionId: string }[];
  hosts: { hostId: string }[];
  prebuilds: { prebuildId: string; repository: string }[];
  subscriptions: { subscriptionId: string; sessionId: string; turnId: string }[];
  triggers: { triggerId: string }[];
};

const buildEvents = (
  random: Random,
  profile: Profile,
  { now, principalId, personas, turns, hosts, prebuilds, subscriptions, triggers }: EventSources,
): { eventId: number; payload: string; createdAt: number; sessionId: string | null }[] => {
  const start = now - 6 * DAY_MS;
  const step = Math.floor((now - start) / profile.events);
  return Array.from({ length: profile.events }, (_, at) => {
    const type = cycle(TenantEventTypeSchema.options, at);
    const turn = random.pick(turns);
    const host = random.pick(hosts).hostId;
    const prebuild = random.pick(prebuilds);
    const subscription = random.pick(subscriptions);
    const event = eventOf(type, at, {
      turn,
      host,
      prebuild,
      subscription,
      triggerId: random.pick(triggers).triggerId,
      deliveryId: random.id(),
      commitRange: `${random.hex(40)}..${random.hex(40)}`,
      personaId: random.pick(personas).personaId,
      principalId,
      now,
    });
    return {
      eventId: at + 1,
      payload: JSON.stringify(event),
      createdAt: start + at * step,
      sessionId: "sessionId" in event ? event.sessionId : null,
    };
  });
};

type EventPick = {
  turn: { turnId: string; sessionId: string };
  host: string;
  prebuild: { prebuildId: string; repository: string };
  subscription: { subscriptionId: string; sessionId: string; turnId: string };
  triggerId: string;
  deliveryId: string;
  commitRange: string;
  personaId: string;
  principalId: string;
  now: number;
};

const eventOf = (type: string, at: number, pick: EventPick): NewTenantEvent => {
  const { turn, host, prebuild, subscription } = pick;
  const { turnId, sessionId } = turn;
  switch (type) {
    case "TurnStarted":
    case "TurnCompleted":
      return { event: type, turnId, sessionId };
    case "TurnFailed":
      return {
        event: type,
        turnId,
        sessionId,
        reason: cycle(TurnFailureReasonSchema.options, at),
        detail: "the turn failed",
      };
    case "SessionIdle":
      return { event: type, sessionId, turnId };
    case "SessionSuspended":
    case "SessionStopped":
    case "SessionFailed":
    case "SessionArchived":
      return { event: type, sessionId };
    case "HostOnline":
    case "HostOffline":
      return { event: type, hostId: host };
    case "PrebuildDone":
      return { event: type, prebuildId: prebuild.prebuildId, repository: prebuild.repository };
    case "PrebuildFailed":
      return {
        event: type,
        prebuildId: prebuild.prebuildId,
        repository: prebuild.repository,
        phase: cycle(PrebuildFailurePhaseSchema.options, at),
      };
    case "PrebuildStartRefused":
      return {
        event: type,
        repository: prebuild.repository,
        startedBy: { kind: "BaseImageRelease", releaseVersion: "v1.0.0", supersededPrebuildId: prebuild.prebuildId },
        refusal: { code: "NotFound", detail: "the repository is gone" },
      };
    case "SubscriptionPaused":
      return {
        event: type,
        subscriptionId: subscription.subscriptionId,
        sessionId: subscription.sessionId,
        reason: pauseOf(at, subscription.turnId),
      };
    case "SubscriptionEnded":
      return {
        event: type,
        subscriptionId: subscription.subscriptionId,
        sessionId: subscription.sessionId,
        reason: cycle(SubscriptionEndReasonSchema.options, at),
      };
    case "TriggerStartRefused":
      return {
        event: type,
        triggerId: pick.triggerId,
        deliveryId: pick.deliveryId,
        refusal: { code: "NoCredential", detail: "the persona holds no credential for the model" },
      };
    case "RecallWakeRefused":
      return {
        event: type,
        sessionId,
        seq: at,
        type: "answer.posted",
        refusal: { code: "SessionArchived", detail: "the session is archived" },
      };
    case "StartRefused":
      return {
        event: type,
        operation: at % 2 === 0 ? "Start" : "Send",
        refusal: { code: cycle(StartRefusalCodeSchema.options, at), detail: "no host could take the box" },
        personaId: pick.personaId,
        model: "claude-sonnet-5-5",
        caller: at % 3 === 0 ? { kind: "Turn", sessionId, turnId } : { kind: "Person", principalId: pick.principalId },
        crewTags: at % 2 === 0 ? [] : ["crew:neon"],
      };
    case "CapacityAvailable":
      return {
        event: type,
        hostId: host,
        code: cycle(["PoolExhausted", "NoHostAvailable", "HostDegraded", "HostOffline"] as const, at),
      };
    case "UsageNearLimit":
    case "UsageLimitReached":
      return {
        event: type,
        tier: at % 2 === 0 ? "Free" : "Configured",
        measure: cycle(TenantUsageMeasureSchema.options, at),
        window: cycle(TenantUsageWindowSchema.options, at),
        used: 900,
        limit: 1000,
        resetsAt: iso(pick.now + HOUR_MS),
      };
    case "ChangeMerged":
      return {
        event: type,
        repository: "https://github.com/acme/app",
        commitRange: pick.commitRange,
        sessionId,
      };
    default:
      throw new Error(`the seeded generator has no payload for event ${type}`);
  }
};

const pauseOf = (at: number, turnId: string): Extract<NewTenantEvent, { event: "SubscriptionPaused" }>["reason"] => {
  const kind = at % 5;
  if (kind === 0) return { kind: "ByRequest", message: "waiting on a decision" };
  if (kind === 1) return { kind: "DeliveryFailed", turnId };
  if (kind === 2) return { kind: "CrewFailing" };
  if (kind === 3) return { kind: "CreditExhausted", turnId };
  return { kind: "StartsRefused" };
};
