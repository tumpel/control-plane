import {
  PrebuildConfigurationSchema,
  PrebuildConfigurationStateSchema,
  PrebuildFailingReasonSchema,
  type PrebuildFailurePhaseSchema,
  PrebuildFailureSchema,
  PrebuildSchema,
  type PrebuildSettingsSchema,
  PrebuildStartedBySchema,
  type ProblemCodeSchema,
  ProblemSchema,
  type ReleaseBaseImageSchema,
} from "@tumpel/schemas";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  lt,
  lte,
  max,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import { readBranchConfig } from "./branch-config.ts";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { CONTENTS_READ, githubRepository } from "./github.ts";
import { HARNESS_CATALOG } from "./harness-catalog.ts";
import type { Outcome } from "./hosts.ts";
import { newId, prebuildConfigurationIdOf } from "./id.ts";
import { absentKey, keyset, orderedBy, pageOf, searched, TIMESTAMP_ORDER } from "./paging.ts";
import { type PrebuildBase, readPrebuildBase } from "./prebuild-base.ts";
import {
  type BuildFault,
  type ConfigurationState,
  droppedBases,
  failedRun,
  keyReadBuilds,
  PREBUILD_ARCHITECTURE,
  type PrebuildKey,
  type PrebuildStartedBy,
  pushWritesRead,
  REBUILT_STATES,
  RUNNING_BUILD_STATES,
  rebuildDelayMs,
  rebuildFix,
  releaseWritesRead,
  restoresActive,
  SETUP_MODEL,
  sameKey,
  startRefusal,
} from "./prebuild-rules.ts";
import { baseHoldKey } from "./release-prune.ts";
import { apiOriginOf, settingsOf, turnCredentialSeconds } from "./settings.ts";
import { epochMillis, noBuildRuns } from "./tenant-alarm.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { TenantPushSubscriptions } from "./tenant-push-subscriptions.ts";
import { type PrebuildDetails, PrebuildDetailsSchema } from "./tenant-records.ts";
import type { SetupBuild } from "./tenant-sessions.ts";

type PrebuildConfiguration = z.infer<typeof PrebuildConfigurationSchema>;
type Prebuild = z.infer<typeof PrebuildSchema>;
type PrebuildFailure = z.infer<typeof PrebuildFailureSchema>;
type PrebuildSettings = z.infer<typeof PrebuildSettingsSchema>;
type FailingReason = z.infer<typeof PrebuildFailingReasonSchema>;
type FailurePhase = z.infer<typeof PrebuildFailurePhaseSchema>;
type BaseImage = z.infer<typeof ReleaseBaseImageSchema>;
type ProblemCode = z.infer<typeof ProblemCodeSchema>;
type ConfigRow = typeof tenantSchema.prebuildConfigurations.$inferSelect;
type BuildRow = typeof tenantSchema.prebuildRecords.$inferSelect;
type KeyRead = typeof tenantSchema.prebuildKeyReads.$inferSelect;
type Written = { kind: "Written"; prebuildConfiguration: PrebuildConfiguration };
type SecretSetRefusal =
  | { kind: "SecretSetNotFound"; secretSetIds: string[] }
  | { kind: "SecretSetLimit"; maxSecretSets: number };

const {
  prebuildBaseImages: baseImages,
  prebuildConfigurationFailedKeys: failedKeys,
  prebuildConfigurationFailures: configFailures,
  prebuildConfigurationSecretSets: configSets,
  prebuildConfigurations: configs,
  prebuildKeyReads: keyReads,
  prebuildRecords: builds,
  prebuildSettings: settingsTable,
  secretSets,
  sessionRecords,
  snapshotDeletions,
} = tenantSchema;

const detailsOf = ({ details }: Pick<BuildRow, "details">): PrebuildDetails =>
  PrebuildDetailsSchema.parse(JSON.parse(details));

const DETAIL_MAX = ProblemSchema.shape.detail.maxLength;
const NEWER_READ = "a newer read of the branch";
const setupPrompt = (repository: string, headSha: string, prebuildId: string): string =>
  `Run the setup step of ${repository} at ${headSha} for prebuild ${prebuildId}`;
const CONFIGURATION_ORDER = {
  ...TIMESTAMP_ORDER,
  Repository: "repository",
  Status: "state",
  Branch: "branch",
  NewestPrebuild: "newestStartedAt",
  AutomaticBuilds: "automaticBuilds",
} as const;

const iso = (at: number): string => new Date(at).toISOString();

const pastCursor = (after: string, column: SQLiteColumn, id: SQLiteColumn, beyond: typeof gt): SQL | undefined => {
  const separator = after.indexOf(":");
  const at = Number(after.slice(0, separator));
  return or(beyond(column, at), and(eq(column, at), beyond(id, after.slice(separator + 1))));
};

export abstract class TenantPrebuilds extends TenantPushSubscriptions {
  private prebuildDb(): DurableDb<typeof tenantSchema> {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  protected prebuildSettingsOf(): PrebuildSettings {
    const row = this.prebuildDb().select().from(settingsTable).get();
    if (row === undefined) return settingsOf(this.env).prebuildDefaults;
    return { failureLimit: row.failureLimit, keptBaseImages: row.keptBaseImages, maxSecretSets: row.maxSecretSets };
  }

  protected updatePrebuildSettings({ patch }: TenantInput<"updatePrebuildSettings">): PrebuildSettings {
    const settings = { ...this.prebuildSettingsOf(), ...patch };
    this.prebuildDb()
      .insert(settingsTable)
      .values({ singleton: 1, ...settings })
      .onConflictDoUpdate({ target: settingsTable.singleton, set: settings })
      .run();
    return settings;
  }

  private configRow(prebuildConfigurationId: string): ConfigRow | null {
    return (
      this.prebuildDb()
        .select()
        .from(configs)
        .where(eq(configs.prebuildConfigurationId, prebuildConfigurationId))
        .get() ?? null
    );
  }

  private configOfRepository(repository: string): ConfigRow | null {
    return this.prebuildDb().select().from(configs).where(eq(configs.repository, repository)).get() ?? null;
  }

  private newestBuild(prebuildConfigurationId: string, states: readonly string[] | null): BuildRow | null {
    return (
      this.prebuildDb()
        .select()
        .from(builds)
        .where(
          and(
            eq(builds.prebuildConfigurationId, prebuildConfigurationId),
            states === null ? undefined : inArray(builds.state, [...states]),
          ),
        )
        .orderBy(desc(builds.createdAt), desc(builds.prebuildId))
        .limit(1)
        .get() ?? null
    );
  }

  private failedKey(prebuildConfigurationId: string): PrebuildKey | null {
    const row = this.prebuildDb()
      .select({ inputDigest: failedKeys.inputDigest, guestImageDigest: failedKeys.guestImageDigest })
      .from(failedKeys)
      .where(eq(failedKeys.prebuildConfigurationId, prebuildConfigurationId))
      .get();
    return row ?? null;
  }

  private presentConfiguration(row: ConfigRow): PrebuildConfiguration {
    const id = row.prebuildConfigurationId;
    const db = this.prebuildDb();
    const secretSetIds = db
      .select({ secretSetId: configSets.secretSetId })
      .from(configSets)
      .where(eq(configSets.prebuildConfigurationId, id))
      .orderBy(asc(configSets.position))
      .all()
      .map(({ secretSetId }) => secretSetId);
    const failure = db.select().from(configFailures).where(eq(configFailures.prebuildConfigurationId, id)).get();
    const failedKey = this.failedKey(id);
    const newestId = (states: readonly string[] | null): string | null =>
      this.newestBuild(id, states)?.prebuildId ?? null;
    const status = (): unknown => {
      if (row.state === "Pending") return { state: "Pending", prebuildId: newestId(null) };
      if (row.state === "Active" || row.state === "Inactive")
        return { state: row.state, prebuildId: newestId(["Done"]) };
      if (failure === undefined) throw new Error(`prebuild configuration ${id} is ${row.state} with no failure row`);
      if (row.state === "Failing") {
        return {
          state: "Failing",
          reason: failure.reason,
          detail: failure.detail,
          failedKey,
          failedBuilds: row.failedBuilds,
        };
      }
      return { state: "Failed", detail: failure.detail, failedKey, failedBuilds: row.failedBuilds };
    };
    return PrebuildConfigurationSchema.parse({
      prebuildConfigurationId: id,
      repository: row.repository,
      branch: row.branch,
      secretSetIds,
      automaticBuilds: row.automaticBuilds === 1,
      rebuildOnBaseImageChange: row.rebuildOnBaseImageChange === 1,
      status: status(),
      principalId: row.principalId,
      onboardedAt: row.onboardedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  private configurationSecretSetRefusal(secretSetIds: readonly string[], attached = 0): SecretSetRefusal | null {
    const known = new Set(
      this.prebuildDb()
        .select({ secretSetId: secretSets.secretSetId })
        .from(secretSets)
        .where(inArray(secretSets.secretSetId, [...secretSetIds]))
        .all()
        .map(({ secretSetId }) => secretSetId),
    );
    const missing = secretSetIds.filter((secretSetId) => !known.has(secretSetId));
    if (missing.length > 0) return { kind: "SecretSetNotFound", secretSetIds: missing };
    const { maxSecretSets } = this.prebuildSettingsOf();
    if (attached + secretSetIds.length > maxSecretSets) return { kind: "SecretSetLimit", maxSecretSets };
    return null;
  }

  private writeConfigurationSecretSets(prebuildConfigurationId: string, secretSetIds: readonly string[]): void {
    const db = this.prebuildDb();
    db.delete(configSets).where(eq(configSets.prebuildConfigurationId, prebuildConfigurationId)).run();
    for (const [position, secretSetId] of [...new Set(secretSetIds)].entries()) {
      db.insert(configSets).values({ prebuildConfigurationId, secretSetId, position }).run();
    }
  }

  private writeKeyRead(
    prebuildConfigurationId: string,
    startedBy: PrebuildStartedBy,
    dueAt: number,
    marks: { rebuild?: 1 } = {},
  ): void {
    const db = this.prebuildDb();
    const pending = db
      .select({ startedBy: keyReads.startedBy })
      .from(keyReads)
      .where(eq(keyReads.prebuildConfigurationId, prebuildConfigurationId))
      .get();
    const asked = pending !== undefined && "principalId" in JSON.parse(pending.startedBy);
    const value = asked ? pending.startedBy : JSON.stringify(startedBy);
    db.insert(keyReads)
      .values({ prebuildConfigurationId, startedBy: value, dueAt, ...marks })
      .onConflictDoUpdate({ target: keyReads.prebuildConfigurationId, set: { startedBy: value, dueAt, ...marks } })
      .run();
  }

  protected async createPrebuildConfiguration(
    input: TenantInput<"createPrebuildConfiguration">,
  ): Promise<TenantResult<"createPrebuildConfiguration">["created"]> {
    const { repository, branch, secretSetIds, principalId, now } = input;
    const prebuildConfigurationId = prebuildConfigurationIdOf(repository);
    const created = this.records.transaction(() => {
      const existing = this.configOfRepository(repository);
      if (existing !== null)
        return { kind: "Exists" as const, prebuildConfiguration: this.presentConfiguration(existing) };
      const refused = this.configurationSecretSetRefusal(secretSetIds);
      if (refused !== null) return refused;
      this.prebuildDb()
        .insert(configs)
        .values({
          prebuildConfigurationId,
          repository,
          branch,
          automaticBuilds: input.automaticBuilds ? 1 : 0,
          rebuildOnBaseImageChange: input.rebuildOnBaseImageChange ? 1 : 0,
          state: "Pending",
          failedBuilds: 0,
          principalId,
          onboardedAt: iso(now),
          createdAt: now,
          updatedAt: now,
        })
        .run();
      this.writeConfigurationSecretSets(prebuildConfigurationId, secretSetIds);
      this.writeKeyRead(prebuildConfigurationId, { kind: "Onboarding", principalId }, now);
      return this.writtenConfiguration(prebuildConfigurationId);
    });
    if (created.kind === "Written") await this.armAlarm();
    return created;
  }

  private writtenConfiguration(prebuildConfigurationId: string): Written {
    const row = this.configRow(prebuildConfigurationId);
    if (row === null)
      throw new Error(`prebuild configuration ${prebuildConfigurationId} was written and then not found`);
    return { kind: "Written", prebuildConfiguration: this.presentConfiguration(row) };
  }

  protected listPrebuildConfigurations({
    repository,
    search,
    order = "CreatedDescending",
    limit = 100,
    after,
    withTotal,
  }: TenantInput<"listPrebuildConfigurations">): TenantResult<"listPrebuildConfigurations"> {
    const db = this.prebuildDb();
    const newest = db
      .select({
        prebuildConfigurationId: builds.prebuildConfigurationId,
        startedAt: sql<number>`max(${epochMillis(builds.startedAt)})`.as("newest_started_at"),
      })
      .from(builds)
      .groupBy(builds.prebuildConfigurationId)
      .as("newest");
    const field = orderedBy(order, CONFIGURATION_ORDER);
    const key = field === "newestStartedAt" ? sql`coalesce(${newest.startedAt}, ${absentKey(order)})` : configs[field];
    const page = keyset(order, key, configs.prebuildConfigurationId, after);
    const matches = and(
      repository === null ? undefined : eq(configs.repository, repository),
      searched(search, configs.repository),
    );
    const rows = db
      .select({ ...getTableColumns(configs), newestStartedAt: newest.startedAt })
      .from(configs)
      .leftJoin(newest, eq(newest.prebuildConfigurationId, configs.prebuildConfigurationId))
      .where(and(matches, page.where))
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.prebuildConfigurationId, key: row[field] ?? absentKey(order) }),
      (row) => this.presentConfiguration(row),
    );
    const total = withTotal ? db.select({ total: count() }).from(configs).where(matches).get()?.total : undefined;
    return { prebuildConfigurations: items, nextCursor, total };
  }

  protected getPrebuildConfiguration(prebuildConfigurationId: string): PrebuildConfiguration | null {
    const row = this.configRow(prebuildConfigurationId);
    return row === null ? null : this.presentConfiguration(row);
  }

  protected updatePrebuildConfiguration({
    prebuildConfigurationId,
    patch,
    now,
  }: TenantInput<"updatePrebuildConfiguration">): TenantResult<"updatePrebuildConfiguration">["updated"] {
    return this.records.transaction(() => {
      if (this.configRow(prebuildConfigurationId) === null) return { kind: "NotFound" as const };
      if (patch.secretSetIds !== undefined) {
        const refused = this.configurationSecretSetRefusal(patch.secretSetIds);
        if (refused !== null) return refused;
        this.writeConfigurationSecretSets(prebuildConfigurationId, patch.secretSetIds);
      }
      this.prebuildDb()
        .update(configs)
        .set({
          ...(patch.branch === undefined ? {} : { branch: patch.branch }),
          ...(patch.automaticBuilds === undefined ? {} : { automaticBuilds: patch.automaticBuilds ? 1 : 0 }),
          ...(patch.rebuildOnBaseImageChange === undefined
            ? {}
            : { rebuildOnBaseImageChange: patch.rebuildOnBaseImageChange ? 1 : 0 }),
          updatedAt: now,
        })
        .where(eq(configs.prebuildConfigurationId, prebuildConfigurationId))
        .run();
      return this.writtenConfiguration(prebuildConfigurationId);
    });
  }

  protected attachPrebuildConfigurationSecretSet({
    prebuildConfigurationId,
    secretSetId,
    now,
  }: TenantInput<"attachPrebuildConfigurationSecretSet">): TenantResult<"attachPrebuildConfigurationSecretSet">["attached"] {
    return this.records.transaction(() => {
      if (this.configRow(prebuildConfigurationId) === null) return { kind: "NotFound" as const };
      const db = this.prebuildDb();
      const attached = db
        .select({
          sets: count(),
          lastPosition: max(configSets.position),
          holdsSet: sql<number | null>`max(${configSets.secretSetId} = ${secretSetId})`,
        })
        .from(configSets)
        .where(eq(configSets.prebuildConfigurationId, prebuildConfigurationId))
        .get();
      if (!attached?.holdsSet) {
        const refused = this.configurationSecretSetRefusal([secretSetId], attached?.sets);
        if (refused !== null) return refused;
        const position = (attached?.lastPosition ?? -1) + 1;
        db.insert(configSets).values({ prebuildConfigurationId, secretSetId, position }).run();
        this.touchConfiguration(prebuildConfigurationId, now);
      }
      return this.writtenConfiguration(prebuildConfigurationId);
    });
  }

  protected detachPrebuildConfigurationSecretSet({
    prebuildConfigurationId,
    secretSetId,
    now,
  }: TenantInput<"detachPrebuildConfigurationSecretSet">): TenantResult<"detachPrebuildConfigurationSecretSet">["detached"] {
    return this.records.transaction(() => {
      if (this.configRow(prebuildConfigurationId) === null) return { kind: "NotFound" as const };
      const detached = this.prebuildDb()
        .delete(configSets)
        .where(
          and(eq(configSets.prebuildConfigurationId, prebuildConfigurationId), eq(configSets.secretSetId, secretSetId)),
        )
        .returning({ secretSetId: configSets.secretSetId })
        .all();
      if (detached.length > 0) this.touchConfiguration(prebuildConfigurationId, now);
      return this.writtenConfiguration(prebuildConfigurationId);
    });
  }

  private touchConfiguration(prebuildConfigurationId: string, now: number): void {
    this.prebuildDb()
      .update(configs)
      .set({ updatedAt: now })
      .where(eq(configs.prebuildConfigurationId, prebuildConfigurationId))
      .run();
  }

  private setConfigState(
    prebuildConfigurationId: string,
    state: ConfigurationState,
    failedBuilds: number,
    now: number,
  ): void {
    this.prebuildDb()
      .update(configs)
      .set({ state, failedBuilds, hostFaults: 0, updatedAt: now })
      .where(eq(configs.prebuildConfigurationId, prebuildConfigurationId))
      .run();
  }

  private clearFailure(prebuildConfigurationId: string): void {
    const db = this.prebuildDb();
    db.delete(failedKeys).where(eq(failedKeys.prebuildConfigurationId, prebuildConfigurationId)).run();
    db.delete(configFailures).where(eq(configFailures.prebuildConfigurationId, prebuildConfigurationId)).run();
  }

  private writeFailure(
    prebuildConfigurationId: string,
    reason: FailingReason,
    detail: string,
    key: PrebuildKey | null,
    now: number,
  ): void {
    const db = this.prebuildDb();
    this.clearFailure(prebuildConfigurationId);
    db.insert(configFailures)
      .values({ prebuildConfigurationId, reason, detail: boundedTo(DETAIL_MAX, detail), createdAt: now })
      .run();
    if (key !== null)
      db.insert(failedKeys)
        .values({ prebuildConfigurationId, ...key })
        .run();
  }

  protected setPrebuildConfigurationFailing(
    prebuildConfigurationId: string,
    reason: FailingReason,
    detail: string,
    now: number,
  ): void {
    const row = this.configRow(prebuildConfigurationId);
    if (row === null) return;
    this.writeFailure(prebuildConfigurationId, reason, detail, null, now);
    this.setConfigState(prebuildConfigurationId, "Failing", row.failedBuilds, now);
  }

  private unfinishedBuild(prebuildConfigurationId: string): { running: BuildRow | null; waiting: BuildRow | null } {
    const build = this.newestBuild(prebuildConfigurationId, RUNNING_BUILD_STATES);
    if (build === null) return { running: null, waiting: null };
    const waits = this.records.presentSession(build.sessionId).state === "Stopped";
    return waits ? { running: null, waiting: build } : { running: build, waiting: null };
  }

  private dropBuild({ prebuildId }: BuildRow): void {
    this.prebuildDb().delete(builds).where(eq(builds.prebuildId, prebuildId)).run();
  }

  private dropWaitingBuild(tenantId: string, build: BuildRow, droppedBy: string, now: number): void {
    this.dropBuild(build);
    for (const turnId of this.waitingTurns(build.sessionId)) this.cancelTurn(tenantId, turnId, droppedBy, now);
  }

  private async stopLeftBuilds(tenantId: string, prebuildConfigurationId: string, now: number): Promise<boolean> {
    const db = this.prebuildDb();
    const left = db
      .select({ sessionId: sessionRecords.sessionId })
      .from(sessionRecords)
      .where(
        and(
          sql`${sessionRecords.isOpen} = 1`,
          eq(sessionRecords.personaId, prebuildConfigurationId),
          eq(sessionRecords.model, SETUP_MODEL),
          inArray(sessionRecords.state, ["Starting", "Running", "Idle", "Stopping"]),
          notInArray(sessionRecords.sessionId, db.select({ sessionId: builds.sessionId }).from(builds)),
        ),
      )
      .all();
    for (const { sessionId } of left) await this.stopSession(tenantId, sessionId, "an Owner", now);
    return left.length > 0;
  }

  private async pauseConfiguration(tenantId: string, prebuildConfigurationId: string, now: number): Promise<void> {
    this.records.transaction(() => {
      const { running, waiting } = this.unfinishedBuild(prebuildConfigurationId);
      if (waiting !== null) this.dropWaitingBuild(tenantId, waiting, "an Owner", now);
      if (running !== null) this.dropBuild(running);
      this.prebuildDb().delete(keyReads).where(eq(keyReads.prebuildConfigurationId, prebuildConfigurationId)).run();
      this.clearFailure(prebuildConfigurationId);
      this.setConfigState(prebuildConfigurationId, "Inactive", 0, now);
    });
    await this.stopLeftBuilds(tenantId, prebuildConfigurationId, now);
  }

  protected async setPrebuildConfigurationStatus({
    tenantId,
    prebuildConfigurationId,
    status,
    principalId,
    now,
  }: TenantInput<"setPrebuildConfigurationStatus">): Promise<
    TenantResult<"setPrebuildConfigurationStatus">["updated"]
  > {
    if (this.configRow(prebuildConfigurationId) === null) return { kind: "NotFound" };
    if (status === "Inactive") await this.pauseConfiguration(tenantId, prebuildConfigurationId, now);
    else await this.stopLeftBuilds(tenantId, prebuildConfigurationId, now);
    const updated = this.records.transaction(() => {
      if (this.configRow(prebuildConfigurationId) === null) return { kind: "NotFound" as const };
      if (status === "Active") {
        this.clearFailure(prebuildConfigurationId);
        this.setConfigState(prebuildConfigurationId, "Active", 0, now);
        this.writeKeyRead(prebuildConfigurationId, { kind: "Person", principalId }, now);
      }
      return this.writtenConfiguration(prebuildConfigurationId);
    });
    await this.armAlarm();
    return updated;
  }

  private queueLayerDeletions(prebuildIds: readonly string[], now: number): void {
    if (prebuildIds.length === 0) return;
    const db = this.prebuildDb();
    const older = db
      .select({ details: builds.details })
      .from(builds)
      .where(inArray(builds.prebuildId, [...prebuildIds]))
      .all();
    const retryAt = now + turnCredentialSeconds(settingsOf(this.env)) * 1000;
    for (const { storageKey } of older.flatMap((build) => detailsOf(build).layer ?? [])) {
      db.insert(snapshotDeletions)
        .values({ storageKey, attempts: 0, retryAt })
        .onConflictDoUpdate({ target: snapshotDeletions.storageKey, set: { attempts: 0, retryAt } })
        .run();
    }
  }

  protected async deletePrebuildConfiguration({
    tenantId,
    prebuildConfigurationId,
    now,
  }: TenantInput<"deletePrebuildConfiguration">): Promise<boolean> {
    if (this.configRow(prebuildConfigurationId) === null)
      return this.stopLeftBuilds(tenantId, prebuildConfigurationId, now);
    await this.pauseConfiguration(tenantId, prebuildConfigurationId, now);
    const paused = this.configRow(prebuildConfigurationId);
    if (paused !== null && paused.state !== "Inactive")
      throw new Error(
        `prebuild configuration ${prebuildConfigurationId} was set Active while it was deleted; delete it again`,
      );
    const db = this.prebuildDb();
    const other = db
      .select({ id: configs.prebuildConfigurationId })
      .from(configs)
      .where(ne(configs.prebuildConfigurationId, prebuildConfigurationId))
      .limit(1)
      .get();
    const dropped =
      other === undefined
        ? db
            .select({ imageDigest: baseImages.imageDigest })
            .from(baseImages)
            .all()
            .map(({ imageDigest }) => imageDigest)
        : [];
    await this.dropHolds(tenantId, dropped);
    const late = this.records.transaction(() => {
      const prebuildIds = db
        .select({ prebuildId: builds.prebuildId })
        .from(builds)
        .where(eq(builds.prebuildConfigurationId, prebuildConfigurationId))
        .all()
        .map(({ prebuildId }) => prebuildId);
      this.queueLayerDeletions(prebuildIds, now);
      db.delete(configs).where(eq(configs.prebuildConfigurationId, prebuildConfigurationId)).run();
      if (dropped.length > 0) db.delete(baseImages).where(inArray(baseImages.imageDigest, dropped)).run();
      if (this.hasConfigurations()) return [];
      return db.delete(baseImages).returning({ imageDigest: baseImages.imageDigest }).all();
    });
    await this.dropHolds(
      tenantId,
      late.map(({ imageDigest }) => imageDigest),
    );
    await this.armAlarm();
    await this.flushSnapshotDeletions(tenantId, now);
    return true;
  }

  private async dropHolds(tenantId: string, imageDigests: readonly string[]): Promise<void> {
    if (imageDigests.length === 0) return;
    await this.env.RELEASES.delete(imageDigests.map((imageDigest) => baseHoldKey(imageDigest, tenantId)));
  }

  private hasConfigurations(): boolean {
    return this.prebuildDb().select({ id: configs.prebuildConfigurationId }).from(configs).limit(1).get() !== undefined;
  }

  private async holdBase(tenantId: string, base: BaseImage, now: number): Promise<void> {
    const { imageDigest, kernelDigest, manifestDigest } = base;
    await this.env.RELEASES.put(baseHoldKey(imageDigest, tenantId), JSON.stringify(base));
    const held = this.records.transaction(() => {
      if (!this.hasConfigurations()) return false;
      this.prebuildDb()
        .insert(baseImages)
        .values({ imageDigest, kernelDigest, manifestDigest, releasedAt: now })
        .onConflictDoNothing()
        .run();
      return true;
    });
    if (!held) await this.dropHolds(tenantId, [imageDigest]);
  }

  protected async prebuildPushed({
    repository,
    branch,
    deliveryId,
    now,
  }: TenantInput<"prebuildPushed">): Promise<boolean> {
    const queued = this.records.transaction(() => {
      const row = this.configOfRepository(repository);
      if (row === null || row.branch !== branch) return false;
      const trigger = {
        automaticBuilds: row.automaticBuilds === 1,
        rebuildOnBaseImageChange: row.rebuildOnBaseImageChange === 1,
        state: PrebuildConfigurationStateSchema.parse(row.state),
      };
      if (!pushWritesRead(trigger)) return false;
      this.writeKeyRead(row.prebuildConfigurationId, { kind: "Merge", deliveryId }, now);
      return true;
    });
    if (queued) await this.armAlarm();
    return queued;
  }

  protected async baseImageReleased({
    tenantId,
    releaseVersion,
    baseImage,
    now,
  }: TenantInput<"baseImageReleased">): Promise<number> {
    const db = this.prebuildDb();
    if (!this.hasConfigurations()) return 0;
    await this.holdBase(tenantId, baseImage, now);
    const { dropped, written } = this.records.transaction(() => {
      const kept = this.prebuildSettingsOf().keptBaseImages;
      const unbuilt = db
        .select({ imageDigest: builds.guestImageDigest })
        .from(builds)
        .where(inArray(builds.state, RUNNING_BUILD_STATES));
      const spare = db.select().from(baseImages).where(notInArray(baseImages.imageDigest, unbuilt)).all();
      const dropped = droppedBases(spare, kept).map(({ imageDigest }) => imageDigest);
      if (dropped.length > 0) db.delete(baseImages).where(inArray(baseImages.imageDigest, dropped)).run();
      const rebuilt = db
        .select({ prebuildConfigurationId: configs.prebuildConfigurationId })
        .from(configs)
        .where(and(eq(configs.rebuildOnBaseImageChange, 1), inArray(configs.state, [...REBUILT_STATES])))
        .all();
      for (const { prebuildConfigurationId } of rebuilt)
        this.writeKeyRead(prebuildConfigurationId, { kind: "BaseImageRelease", releaseVersion }, now);
      return { dropped, written: rebuilt.length };
    });
    await this.dropHolds(tenantId, dropped);
    if (written > 0) await this.armAlarm();
    return written;
  }

  protected prebuildStartRefusal(
    repository: string,
    noPrebuild: boolean,
  ): Extract<TenantResult<"startSession">["started"], { kind: "PrebuildFailing" | "PrebuildFailed" }> | null {
    const row = this.configOfRepository(repository);
    if (row === null) return null;
    const refusal = startRefusal(PrebuildConfigurationStateSchema.parse(row.state), noPrebuild);
    if (refusal === null) return null;
    const id = row.prebuildConfigurationId;
    const failure = this.prebuildDb()
      .select()
      .from(configFailures)
      .where(eq(configFailures.prebuildConfigurationId, id))
      .get();
    if (failure === undefined) throw new Error(`prebuild configuration ${id} is ${row.state} with no failure row`);
    const failedKey = this.failedKey(id);
    if (refusal.kind === "PrebuildFailing") {
      return {
        kind: "PrebuildFailing",
        prebuildConfigurationId: id,
        reason: PrebuildFailingReasonSchema.parse(failure.reason),
        detail: failure.detail,
        failedKey,
      };
    }
    if (failedKey === null) throw new Error(`prebuild configuration ${id} is Failed with no failed key`);
    return { kind: "PrebuildFailed", prebuildConfigurationId: id, detail: failure.detail, failedKey };
  }

  protected async takeDueKeyReads(tenantId: string, now: number): Promise<void> {
    const db = this.prebuildDb();
    const due = db
      .select()
      .from(keyReads)
      .where(and(lte(keyReads.dueAt, now), noBuildRuns(db)))
      .orderBy(asc(keyReads.dueAt))
      .all();
    if (due.length === 0) return;
    const base = await readPrebuildBase(this.env.RELEASES);
    for (const read of due) await this.takeKeyRead(tenantId, read, base, now);
    await this.offerHeld(tenantId, null);
  }

  protected awaitsKeyRead(sessionId: string): boolean {
    const read = this.prebuildDb()
      .select({ id: keyReads.prebuildConfigurationId })
      .from(keyReads)
      .innerJoin(builds, eq(builds.prebuildConfigurationId, keyReads.prebuildConfigurationId))
      .where(and(eq(builds.sessionId, sessionId), inArray(builds.state, RUNNING_BUILD_STATES)))
      .get();
    return read !== undefined;
  }

  private refuseKeyRead(read: KeyRead, startedBy: PrebuildStartedBy, code: ProblemCode, detail: string): void {
    const now = Date.now();
    this.records.transaction(() => {
      if (!this.endKeyRead(read)) return;
      this.appendEvent(
        {
          event: "PrebuildStartRefused",
          prebuildConfigurationId: read.prebuildConfigurationId,
          startedBy,
          refusal: { code, detail: boundedTo(DETAIL_MAX, detail) },
        },
        now,
      );
      if (read.rebuild === 1) this.retryRebuild(read.prebuildConfigurationId, startedBy, detail, now);
    });
  }

  private retryRebuild(
    prebuildConfigurationId: string,
    startedBy: PrebuildStartedBy,
    refusal: string,
    now: number,
  ): void {
    const failed = this.newestBuild(prebuildConfigurationId, ["Failed"]);
    const failure = failed === null ? undefined : detailsOf(failed).failure;
    if (failed === null || failure === undefined)
      throw new Error(`prebuild configuration ${prebuildConfigurationId} rebuilds with no failed build`);
    const dueAt = this.countHostFault(prebuildConfigurationId, now);
    if (dueAt !== null) this.writeKeyRead(prebuildConfigurationId, startedBy, dueAt, { rebuild: 1 });
    const fix = boundedTo(DETAIL_MAX, rebuildFix(dueAt === null ? null : iso(dueAt), refusal));
    this.prebuildDb()
      .update(builds)
      .set({ updatedAt: now, details: JSON.stringify({ failure: { ...failure, fix } } satisfies PrebuildDetails) })
      .where(eq(builds.prebuildId, failed.prebuildId))
      .run();
  }

  private countHostFault(prebuildConfigurationId: string, now: number): number | null {
    const row = this.configRow(prebuildConfigurationId);
    if (row === null) throw new Error(`prebuild configuration ${prebuildConfigurationId} lost its host and is gone`);
    const hostFaults = row.hostFaults + 1;
    const delay = rebuildDelayMs(hostFaults);
    this.prebuildDb()
      .update(configs)
      .set({ hostFaults: delay === null ? 0 : hostFaults })
      .where(eq(configs.prebuildConfigurationId, prebuildConfigurationId))
      .run();
    return delay === null ? null : now + delay;
  }

  private readEligible({ rebuild }: KeyRead, startedBy: PrebuildStartedBy, row: ConfigRow): boolean {
    const trigger = {
      automaticBuilds: row.automaticBuilds === 1,
      rebuildOnBaseImageChange: row.rebuildOnBaseImageChange === 1,
      state: PrebuildConfigurationStateSchema.parse(row.state),
    };
    if (rebuild === 1) return trigger.state !== "Inactive";
    if (startedBy.kind === "Merge") return pushWritesRead(trigger);
    if (startedBy.kind === "BaseImageRelease") return releaseWritesRead(trigger);
    return trigger.state !== "Inactive";
  }

  private endKeyRead({ prebuildConfigurationId, startedBy, dueAt }: KeyRead): boolean {
    const ended = this.prebuildDb()
      .delete(keyReads)
      .where(
        and(
          eq(keyReads.prebuildConfigurationId, prebuildConfigurationId),
          eq(keyReads.startedBy, startedBy),
          eq(keyReads.dueAt, dueAt),
        ),
      )
      .returning({ id: keyReads.prebuildConfigurationId })
      .get();
    return ended !== undefined;
  }

  private settlesKeyRead(read: KeyRead, row: ConfigRow): boolean {
    return this.configRow(row.prebuildConfigurationId)?.updatedAt === row.updatedAt && this.endKeyRead(read);
  }

  private async takeKeyRead(
    tenantId: string,
    read: KeyRead,
    prebuildBase: Outcome<PrebuildBase>,
    now: number,
  ): Promise<void> {
    const id = read.prebuildConfigurationId;
    const startedBy = PrebuildStartedBySchema.parse(JSON.parse(read.startedBy));
    const row = this.configRow(id);
    if (row === null || !this.readEligible(read, startedBy, row)) {
      this.endKeyRead(read);
      return;
    }
    const refuse = (code: ProblemCode, detail: string): void => this.refuseKeyRead(read, startedBy, code, detail);
    if (!prebuildBase.ok) return refuse(prebuildBase.problem.code, prebuildBase.problem.detail);
    const { image: base, toolchains } = prebuildBase.value;
    const target = githubRepository(row.repository);
    if (target === null)
      throw new Error(`prebuild configuration ${id} holds ${row.repository}, which is not on GitHub`);
    const minted = await this.repositoryToken(tenantId, target, now, CONTENTS_READ);
    if (minted.kind !== "Minted") {
      const reason = minted.kind === "NoToken" ? "no GitHub App installation of the tenant covers it" : minted.detail;
      refuse("RepositoryUnreadable", `no token reads ${row.repository}: ${reason}`);
      return;
    }
    const fetcher = (url: string, init: RequestInit) => fetch(url, init);
    const config = await readBranchConfig(
      fetcher,
      this.env.GITHUB_API_ORIGIN,
      target,
      minted.token,
      row.branch,
      null,
      toolchains,
    );
    if (config.kind === "BranchNotFound") return refuse("BranchNotFound", config.detail);
    if (config.kind === "Truncated") return refuse("RepositoryTreeTruncated", config.detail);
    if (config.kind === "Unreadable") return refuse("RepositoryUnreadable", config.detail);
    if (config.kind === "Missing") {
      const detail = `branch ${row.branch} of ${row.repository} holds neither .devcontainer/devcontainer.json nor .devcontainer.json at ${config.headSha}`;
      return this.failKeyRead(tenantId, read, row, "ConfigRemoved", detail, now);
    }
    if (config.findings.length > 0) {
      const detail = `a build would refuse ${config.path} at ${config.headSha}: ${config.findings.map((finding) => `${finding.field}: ${finding.detail}`).join("; ")}`;
      return this.failKeyRead(tenantId, read, row, "ConfigInvalid", detail, now);
    }
    if (config.keyFiles.length === 0) {
      const detail = `${config.path} at ${config.headSha} sets no customizations.tumpel.prebuild.cacheKey, or its files match nothing`;
      return this.failKeyRead(tenantId, read, row, "CacheKeyMissing", detail, now);
    }
    const key = { inputDigest: config.inputDigest, guestImageDigest: base.imageDigest };
    const newest = this.newestBuild(id, ["Done"]);
    const newestKey =
      newest === null ? null : { inputDigest: newest.inputDigest, guestImageDigest: newest.guestImageDigest };
    if (keyReadBuilds(startedBy, key, newestKey, this.failedKey(id))) {
      await this.startBuild(tenantId, read, row, key, config.headSha, startedBy, base, now);
      return;
    }
    this.records.transaction(() => {
      if (!this.settlesKeyRead(read, row)) return;
      const { waiting } = this.unfinishedBuild(id);
      if (waiting !== null && !sameKey(waiting, key)) this.dropWaitingBuild(tenantId, waiting, NEWER_READ, now);
      if (!restoresActive(PrebuildConfigurationStateSchema.parse(row.state), key, newestKey)) return;
      this.clearFailure(id);
      this.setConfigState(id, "Active", 0, now);
    });
  }

  private failKeyRead(
    tenantId: string,
    read: KeyRead,
    row: ConfigRow,
    reason: FailingReason,
    detail: string,
    now: number,
  ): void {
    this.records.transaction(() => {
      if (!this.settlesKeyRead(read, row)) return;
      const { waiting } = this.unfinishedBuild(row.prebuildConfigurationId);
      if (waiting !== null) this.dropWaitingBuild(tenantId, waiting, NEWER_READ, now);
      this.setPrebuildConfigurationFailing(row.prebuildConfigurationId, reason, detail, now);
    });
  }

  private async startBuild(
    tenantId: string,
    read: KeyRead,
    row: ConfigRow,
    key: PrebuildKey,
    headSha: string,
    startedBy: PrebuildStartedBy,
    base: BaseImage,
    now: number,
  ): Promise<void> {
    const id = row.prebuildConfigurationId;
    const refuse = (code: ProblemCode, detail: string): void => this.refuseKeyRead(read, startedBy, code, detail);
    const [entry] = HARNESS_CATALOG;
    if (entry === undefined)
      return refuse("HarnessNotInCatalog", "the harness catalog lists no harness to boot a setup box with");
    const [host, ...others] = this.layerHosts(await this.hostRecords(tenantId), this.listHostUsage(tenantId));
    if (host === undefined) {
      return refuse(
        "NoHostAvailable",
        `no ${PREBUILD_ARCHITECTURE} host of the tenant runs a supervisor that builds prebuilds; update a host's supervisor`,
      );
    }
    await this.holdBase(tenantId, base, now);
    const commit = { branch: row.branch, headSha, ...key, startedBy: JSON.stringify(startedBy), updatedAt: now };
    const settled = this.records.transaction(() => {
      if (this.configRow(id) === null) return true;
      const { waiting } = this.unfinishedBuild(id);
      const [turnId] = waiting === null ? [] : this.waitingTurns(waiting.sessionId);
      if (waiting === null || turnId === undefined) return false;
      if (!this.settlesKeyRead(read, row)) return true;
      this.prebuildDb().update(builds).set(commit).where(eq(builds.prebuildId, waiting.prebuildId)).run();
      this.records.updateTurn(turnId, { prompt: setupPrompt(row.repository, headSha, waiting.prebuildId) });
      return true;
    });
    if (settled) return;
    const prebuildId = newId();
    const refused = await this.queueSetup(
      tenantId,
      {
        principalId: row.principalId,
        startedBy: { kind: "Person", principalId: row.principalId },
        harness: entry.harness,
        harnessVersion: entry.harnessVersion,
        endpoint: apiOriginOf(this.env),
        start: {
          personaId: id,
          repository: row.repository,
          model: SETUP_MODEL,
          noPrebuild: true,
          prompt: setupPrompt(row.repository, headSha, prebuildId),
        },
      },
      now,
      [host.hostId, ...others.map(({ hostId }) => hostId)],
      () => this.settlesKeyRead(read, row),
      (sessionId) =>
        this.prebuildDb()
          .insert(builds)
          .values({
            prebuildId,
            prebuildConfigurationId: id,
            sessionId,
            ...commit,
            state: "Dispatched",
            startedAt: iso(now),
            createdAt: now,
            details: "{}",
          })
          .run(),
    );
    if (refused !== null)
      refuse("NoHostAvailable", `no host took the setup turn of prebuild ${prebuildId}: ${refused.kind}`);
  }

  protected layerKey(sessionId: string): string | undefined {
    const build = this.prebuildDb()
      .select({ details: builds.details })
      .from(builds)
      .where(eq(builds.sessionId, sessionId))
      .get();
    return build === undefined ? undefined : detailsOf(build).layer?.storageKey;
  }

  protected setupBuild(sessionId: string): SetupBuild | null {
    const db = this.prebuildDb();
    const row = db
      .select({
        prebuildId: builds.prebuildId,
        headSha: builds.headSha,
        prebuildConfigurationId: builds.prebuildConfigurationId,
        imageDigest: builds.guestImageDigest,
        kernelDigest: baseImages.kernelDigest,
        manifestDigest: baseImages.manifestDigest,
      })
      .from(builds)
      .leftJoin(baseImages, eq(baseImages.imageDigest, builds.guestImageDigest))
      .where(eq(builds.sessionId, sessionId))
      .get();
    if (row === undefined) return null;
    const secretSetIds = db
      .select({ secretSetId: secretSets.secretSetId, name: secretSets.name })
      .from(configSets)
      .innerJoin(secretSets, eq(secretSets.secretSetId, configSets.secretSetId))
      .where(eq(configSets.prebuildConfigurationId, row.prebuildConfigurationId))
      .orderBy(asc(configSets.position))
      .all();
    const { imageDigest, kernelDigest, manifestDigest, ...build } = row;
    const base: SetupBuild["base"] =
      kernelDigest === null || manifestDigest === null
        ? null
        : { architecture: PREBUILD_ARCHITECTURE, imageDigest, kernelDigest, manifestDigest };
    return { ...build, secretSets: secretSetIds, base };
  }

  protected setupOwner(personaId: string): boolean {
    return this.configRow(personaId) !== null;
  }

  protected prebuildBuilding(sessionId: string, now: number): void {
    this.prebuildDb()
      .update(builds)
      .set({ state: "Building", updatedAt: now })
      .where(and(eq(builds.sessionId, sessionId), eq(builds.state, "Dispatched")))
      .run();
  }

  protected publishLayer(
    sessionId: string,
    stored: { storageKey: string; digest: string; sizeBytes: number },
    now: number,
  ): boolean {
    const db = this.prebuildDb();
    const layer = {
      storageKey: stored.storageKey,
      layerDigest: stored.digest,
      layerSizeBytes: stored.sizeBytes,
      finishedAt: iso(now),
    };
    const build = db
      .update(builds)
      .set({ state: "Done", updatedAt: now, details: JSON.stringify({ layer } satisfies PrebuildDetails) })
      .where(and(eq(builds.sessionId, sessionId), inArray(builds.state, RUNNING_BUILD_STATES)))
      .returning()
      .get();
    if (build === undefined) return false;
    const snapshots = this.records
      .presentSession(sessionId)
      .details.snapshots.filter(({ storageKey }) => storageKey !== stored.storageKey);
    this.records.updateSession(sessionId, { details: { snapshots } });
    const older = db
      .select({ prebuildId: builds.prebuildId })
      .from(builds)
      .where(
        and(eq(builds.prebuildConfigurationId, build.prebuildConfigurationId), ne(builds.prebuildId, build.prebuildId)),
      )
      .all()
      .map(({ prebuildId }) => prebuildId);
    this.queueLayerDeletions(older, now);
    if (older.length > 0) db.delete(builds).where(inArray(builds.prebuildId, older)).run();
    this.clearFailure(build.prebuildConfigurationId);
    this.setConfigState(build.prebuildConfigurationId, "Active", 0, now);
    const repository = this.configRow(build.prebuildConfigurationId)?.repository;
    if (repository === undefined) throw new Error(`prebuild ${build.prebuildId} has no configuration`);
    this.appendEvent({ event: "PrebuildDone", prebuildId: build.prebuildId, repository }, now);
    return true;
  }

  protected recordBuildFailure(
    sessionId: string,
    phase: FailurePhase,
    detail: string,
    fault: BuildFault,
    now: number,
  ): boolean {
    const db = this.prebuildDb();
    const build = db
      .select()
      .from(builds)
      .where(and(eq(builds.sessionId, sessionId), inArray(builds.state, RUNNING_BUILD_STATES)))
      .get();
    if (build === undefined) return false;
    const row = this.configRow(build.prebuildConfigurationId);
    if (row === null) throw new Error(`prebuild ${build.prebuildId} has no configuration`);
    const reason = `prebuild ${build.prebuildId} failed in ${phase}: ${detail}`;
    const fix = fault === "Host" ? this.buildAgain(build, now) : this.failConfiguration(build, row, reason, now);
    const failure = { phase, detail: boundedTo(DETAIL_MAX, detail), fix, finishedAt: iso(now) };
    db.update(builds)
      .set({ state: "Failed", updatedAt: now, details: JSON.stringify({ failure } satisfies PrebuildDetails) })
      .where(eq(builds.prebuildId, build.prebuildId))
      .run();
    this.appendEvent({ event: "PrebuildFailed", prebuildId: build.prebuildId, repository: row.repository, phase }, now);
    return true;
  }

  private failConfiguration(build: BuildRow, row: ConfigRow, reason: string, now: number): string {
    const run = failedRun(row.failedBuilds, this.prebuildSettingsOf().failureLimit);
    const key = { inputDigest: build.inputDigest, guestImageDigest: build.guestImageDigest };
    this.writeFailure(row.prebuildConfigurationId, "BuildFailed", reason, key, now);
    this.setConfigState(row.prebuildConfigurationId, run.state, run.run, now);
    return "Read the build log, fix what it names, then set the configuration Active";
  }

  private buildAgain({ prebuildConfigurationId, startedBy }: BuildRow, now: number): string {
    const retryAt = this.countHostFault(prebuildConfigurationId, now);
    if (retryAt === null) return rebuildFix(null, null);
    const newer = this.prebuildDb()
      .delete(keyReads)
      .where(eq(keyReads.prebuildConfigurationId, prebuildConfigurationId))
      .returning()
      .get();
    const dueAt = newer?.dueAt ?? retryAt;
    for (const asked of newer === undefined ? [startedBy] : [startedBy, newer.startedBy]) {
      const by = PrebuildStartedBySchema.parse(JSON.parse(asked));
      this.writeKeyRead(prebuildConfigurationId, by, dueAt, { rebuild: 1 });
    }
    return rebuildFix(iso(dueAt), null);
  }

  private presentPrebuild(tenantId: string, build: BuildRow, repository: string): Prebuild {
    const { layer, failure } = detailsOf(build);
    const status =
      build.state === "Done"
        ? {
            state: "Done",
            layerDigest: layer?.layerDigest,
            layerSizeBytes: layer?.layerSizeBytes,
            finishedAt: layer?.finishedAt,
          }
        : build.state === "Failed"
          ? { state: "Failed", phase: failure?.phase, finishedAt: failure?.finishedAt }
          : { state: build.state };
    return PrebuildSchema.parse({
      prebuildId: build.prebuildId,
      tenantId,
      prebuildConfigurationId: build.prebuildConfigurationId,
      repository,
      branch: build.branch,
      headSha: build.headSha,
      key: { inputDigest: build.inputDigest, guestImageDigest: build.guestImageDigest },
      status,
      startedBy: JSON.parse(build.startedBy),
      startedAt: build.startedAt,
      logUrl: `${apiOriginOf(this.env)}/v1/sessions/${build.sessionId}/transcript`,
      createdAt: build.createdAt,
      updatedAt: build.updatedAt,
    });
  }

  protected listPrebuilds({
    tenantId,
    repository,
    state,
    order = "CreatedDescending",
    limit = 100,
    after,
  }: TenantInput<"listPrebuilds">): TenantResult<"listPrebuilds"> {
    const key = order.startsWith("Created") ? "createdAt" : "updatedAt";
    const column = builds[key];
    const ascending = order.endsWith("Ascending");
    const direction = ascending ? asc : desc;
    const rows = this.prebuildDb()
      .select({ build: builds, repository: configs.repository })
      .from(builds)
      .innerJoin(configs, eq(configs.prebuildConfigurationId, builds.prebuildConfigurationId))
      .where(
        and(
          repository === null ? undefined : eq(configs.repository, repository),
          state === undefined ? undefined : eq(builds.state, state),
          after === undefined ? undefined : pastCursor(after, column, builds.prebuildId, ascending ? gt : lt),
        ),
      )
      .orderBy(direction(column), direction(builds.prebuildId))
      .limit(limit + 1)
      .all();
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      prebuilds: rows.slice(0, limit).map((row) => this.presentPrebuild(tenantId, row.build, row.repository)),
      nextCursor: last === undefined ? null : `${last.build[key]}:${last.build.prebuildId}`,
    };
  }

  protected getPrebuild(tenantId: string, prebuildId: string): Prebuild | null {
    const row = this.prebuildDb()
      .select({ build: builds, repository: configs.repository })
      .from(builds)
      .innerJoin(configs, eq(configs.prebuildConfigurationId, builds.prebuildConfigurationId))
      .where(eq(builds.prebuildId, prebuildId))
      .get();
    return row === undefined ? null : this.presentPrebuild(tenantId, row.build, row.repository);
  }

  protected getPrebuildFailure(tenantId: string, prebuildId: string): PrebuildFailure | null {
    const row = this.prebuildDb().select().from(builds).where(eq(builds.prebuildId, prebuildId)).get();
    const failure = row === undefined ? undefined : detailsOf(row).failure;
    if (failure === undefined) return null;
    const { finishedAt, ...problem } = failure;
    return PrebuildFailureSchema.parse({ prebuildId, tenantId, ...problem, createdAt: Date.parse(finishedAt) });
  }
}
