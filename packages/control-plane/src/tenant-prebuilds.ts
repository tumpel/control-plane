import { PrebuildFailureSchema, PrebuildSchema } from "@tumpel/schemas";
import { and, asc, desc, eq, gt, inArray, lt, ne, notExists, or, type SQL } from "drizzle-orm";
import { alias, type SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { containsIgnoringCase, rowId } from "./db/values.ts";
import { type GitHubRepository, type Permissions, REPOSITORY_TOKEN, repositoryCredential } from "./github.ts";
import type { ConfigSource } from "./prebuild-inputs.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { TenantPushSubscriptions } from "./tenant-push-subscriptions.ts";
import { type FailureReport, type NewSession, PREBUILD_ARCHITECTURE, type Started } from "./tenant-sessions";

export type Prebuild = z.infer<typeof PrebuildSchema>;
export type PrebuildFailure = z.infer<typeof PrebuildFailureSchema>;

export type ReadToken = { kind: "Token"; token: string } | { kind: "Refused"; detail: string };

export interface PrebuildKey {
  repository: string;
  inputDigest: string;
  guestImageDigest: string;
}

export interface PrebuildCommit {
  prebuildId: string;
  personaId?: string;
  key: PrebuildKey;
  configSource: ConfigSource;
  defaultBranch: string;
  headSha: string;
  committedAt: string;
  rootfsKey: string;
  logUrl: string;
}

const { prebuildFailures, prebuildLayers, prebuildSessions, prebuilds, sessions } = tenantSchema;

type PrebuildRow = {
  prebuild: typeof prebuilds.$inferSelect;
  layer: { digest: string; sizeBytes: number; finishedAt: string } | null;
  failure: { phase: string; finishedAt: string } | null;
  principalId: string;
};

const statusOf = ({ prebuild, layer, failure }: PrebuildRow): unknown => {
  if (prebuild.state === "Done") {
    return {
      state: prebuild.state,
      layerDigest: layer?.digest,
      layerSizeBytes: layer?.sizeBytes,
      finishedAt: layer?.finishedAt,
    };
  }
  if (prebuild.state === "Failed") {
    return { state: prebuild.state, phase: failure?.phase, finishedAt: failure?.finishedAt };
  }
  return { state: prebuild.state };
};

const toPrebuild = (tenantId: string, row: PrebuildRow): Prebuild =>
  PrebuildSchema.parse({
    prebuildId: row.prebuild.prebuildId,
    tenantId,
    personaId: row.prebuild.personaId,
    repository: row.prebuild.repository,
    inputDigest: row.prebuild.inputDigest,
    guestImageDigest: row.prebuild.guestImageDigest,
    configSource: row.prebuild.configSource,
    status: statusOf(row),
    startedBy: { kind: "Person", principalId: row.principalId },
    startedAt: row.prebuild.startedAt,
    logUrl: row.prebuild.logUrl,
    createdAt: row.prebuild.createdAt,
    updatedAt: row.prebuild.updatedAt,
  });

const selectPrebuilds = (db: DurableDb<typeof tenantSchema>) =>
  db
    .select({
      prebuild: prebuilds,
      layer: {
        digest: prebuildLayers.layerDigest,
        sizeBytes: prebuildLayers.layerSizeBytes,
        finishedAt: prebuildLayers.finishedAt,
      },
      failure: { phase: prebuildFailures.phase, finishedAt: prebuildFailures.finishedAt },
      principalId: sessions.principalId,
    })
    .from(prebuilds)
    .leftJoin(prebuildLayers, eq(prebuildLayers.prebuildId, prebuilds.prebuildId))
    .leftJoin(prebuildFailures, eq(prebuildFailures.prebuildId, prebuilds.prebuildId))
    .innerJoin(prebuildSessions, eq(prebuildSessions.prebuildId, prebuilds.prebuildId))
    .innerJoin(sessions, eq(sessions.sessionId, prebuildSessions.sessionId));

const newer = alias(prebuilds, "newer");
const newerBuild = alias(prebuildSessions, "newer_build");
const newerSession = alias(sessions, "newer_session");

const newerPrebuild = (db: DurableDb<typeof tenantSchema>) =>
  db
    .select({ prebuildId: newer.prebuildId })
    .from(newer)
    .innerJoin(newerBuild, eq(newerBuild.prebuildId, newer.prebuildId))
    .innerJoin(newerSession, eq(newerSession.sessionId, newerBuild.sessionId))
    .where(
      and(
        eq(newer.repository, prebuilds.repository),
        or(
          gt(newer.createdAt, prebuilds.createdAt),
          and(eq(newer.createdAt, prebuilds.createdAt), gt(rowId(newer), rowId(prebuilds))),
        ),
      ),
    );

const pastCursor = (after: string, column: SQLiteColumn, beyond: typeof gt): SQL | undefined => {
  const separator = after.indexOf(":");
  const at = Number(after.slice(0, separator));
  return or(beyond(column, at), and(eq(column, at), beyond(prebuilds.prebuildId, after.slice(separator + 1))));
};

export abstract class TenantPrebuilds extends TenantPushSubscriptions {
  protected listPrebuilds(
    {
      tenantId,
      repository,
      personaId,
      state,
      search,
      order = "CreatedDescending",
      limit = 100,
      after,
    }: TenantInput<"listPrebuilds">,
    latest = false,
  ): TenantResult<"listPrebuilds"> {
    const key = order.startsWith("Created") ? "createdAt" : "updatedAt";
    const column = prebuilds[key];
    const ascending = order.endsWith("Ascending");
    const direction = ascending ? asc : desc;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const rows = selectPrebuilds(db)
      .where(
        and(
          latest ? notExists(newerPrebuild(db)) : undefined,
          repository === null ? undefined : eq(prebuilds.repository, repository),
          personaId === undefined ? undefined : eq(prebuilds.personaId, personaId),
          state === undefined ? undefined : eq(prebuilds.state, state),
          search === undefined ? undefined : containsIgnoringCase(prebuilds.repository, search),
          after === undefined ? undefined : pastCursor(after, column, ascending ? gt : lt),
        ),
      )
      .orderBy(direction(column), direction(prebuilds.prebuildId))
      .limit(limit + 1)
      .all();
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      prebuilds: rows.slice(0, limit).map((row) => toPrebuild(tenantId, row)),
      nextCursor: last === undefined ? null : `${last.prebuild[key]}:${last.prebuild.prebuildId}`,
    };
  }

  protected getPrebuild(tenantId: string, prebuildId: string): Prebuild | null {
    const row = selectPrebuilds(durableDb(this.ctx.storage, tenantSchema))
      .where(eq(prebuilds.prebuildId, prebuildId))
      .get();
    return row === undefined ? null : toPrebuild(tenantId, row);
  }

  protected heldPrebuild(tenantId: string, key: PrebuildKey): Prebuild | null {
    const row = selectPrebuilds(durableDb(this.ctx.storage, tenantSchema))
      .where(
        and(
          eq(prebuilds.repository, key.repository),
          eq(prebuilds.inputDigest, key.inputDigest),
          eq(prebuilds.guestImageDigest, key.guestImageDigest),
          ne(prebuilds.state, "Failed"),
        ),
      )
      .orderBy(desc(prebuilds.createdAt), desc(rowId(prebuilds)))
      .limit(1)
      .get();
    return row === undefined ? null : toPrebuild(tenantId, row);
  }

  private writePrebuildCommit(commit: PrebuildCommit, state: string, now: number): void {
    durableDb(this.ctx.storage, tenantSchema)
      .insert(prebuilds)
      .values({
        prebuildId: commit.prebuildId,
        personaId: commit.personaId ?? "",
        repository: commit.key.repository,
        defaultBranch: commit.defaultBranch,
        inputDigest: commit.key.inputDigest,
        guestImageDigest: commit.key.guestImageDigest,
        configSource: commit.configSource,
        headSha: commit.headSha,
        rootfsKey: commit.rootfsKey,
        state,
        startedAt: new Date(now).toISOString(),
        logUrl: commit.logUrl,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  protected async failPrebuild(
    prebuildId: string,
    from: readonly string[],
    report: FailureReport,
    logUrl: string,
    now: number,
  ): Promise<boolean> {
    const db = durableDb(this.ctx.storage, tenantSchema);
    return this.ctx.storage.transactionSync(() => {
      const moved = db
        .update(prebuilds)
        .set({ state: "Failed", updatedAt: now, logUrl })
        .where(and(eq(prebuilds.prebuildId, prebuildId), inArray(prebuilds.state, [...from])))
        .returning({ repository: prebuilds.repository })
        .get();
      if (moved === undefined) return false;
      this.appendEvent({ event: "PrebuildFailed", prebuildId, repository: moved.repository, phase: report.phase }, now);
      db.insert(prebuildFailures)
        .values({
          prebuildId,
          phase: report.phase,
          detail: report.detail,
          fix: report.fix,
          finishedAt: new Date(now).toISOString(),
          createdAt: now,
        })
        .run();
      return true;
    });
  }

  protected async startHostPrebuild(
    tenantId: string,
    commit: Omit<PrebuildCommit, "logUrl">,
    input: NewSession,
    apiOrigin: string,
    now: number,
  ): Promise<Started<Prebuild>> {
    const hosts = input.hosts.filter((host) => host.architecture === PREBUILD_ARCHITECTURE);
    const begun = await this.begin(tenantId, { ...input, hosts }, now, (sessionId) => {
      this.writePrebuildCommit(
        { ...commit, logUrl: `${apiOrigin}/v1/sessions/${sessionId}/transcript` },
        "Dispatched",
        now,
      );
      durableDb(this.ctx.storage, tenantSchema)
        .insert(prebuildSessions)
        .values({ prebuildId: commit.prebuildId, sessionId, createdAt: now })
        .run();
    });
    if (begun.kind === "TagsOverLimit") {
      throw new Error(`prebuild ${commit.prebuildId} would carry ${begun.tagCount} tags, and a prebuild inherits none`);
    }
    if (begun.kind !== "Started") return begun;
    const started = this.getPrebuild(tenantId, commit.prebuildId);
    if (started === null) throw new Error(`prebuild ${commit.prebuildId} was written and then not found`);
    return { kind: "Started", started };
  }

  protected getPrebuildFailure(tenantId: string, prebuildId: string): PrebuildFailure | null {
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(prebuildFailures)
      .where(eq(prebuildFailures.prebuildId, prebuildId))
      .get();
    if (row === undefined) return null;
    return PrebuildFailureSchema.parse({
      prebuildId: row.prebuildId,
      tenantId,
      phase: row.phase,
      detail: row.detail,
      fix: row.fix,
      createdAt: row.createdAt,
    });
  }

  protected async repositoryReadToken(
    tenantId: string,
    personaId: string,
    repository: GitHubRepository,
    now: number,
    permissions: Permissions,
  ): Promise<ReadToken> {
    const persona = this.personaRow(personaId);
    if (persona === null) throw new Error(`persona ${personaId} is gone; the start checked it a moment ago`);
    const minted = await this.repositoryToken(tenantId, repository, now, { kind: "Exact", permissions });
    if (minted.kind === "Minted") return { kind: "Token", token: minted.token };
    if (minted.kind === "Refused") return minted;
    const sets = this.personaSecretSets(personaId);
    const union = this.secretUnion(sets);
    if (union.kind !== "Resolved") return { kind: "Refused", detail: union.detail };
    const members = union.members.filter(({ row }) => row.kind === "Variable" && row.name === REPOSITORY_TOKEN);
    const variables = (await this.unsealMembers(members)).map(({ name, value }) => ({ name, value }));
    const credential = repositoryCredential(variables, minted);
    if (credential.kind === "Refused") return credential;
    const token = credential.variables.find((variable) => variable.name === REPOSITORY_TOKEN)?.value;
    if (token === undefined) {
      return {
        kind: "Refused",
        detail: `no token reads ${repository.owner}/${repository.name}: the tenant has no GitHub App installation for it and the persona's secret set holds no ${REPOSITORY_TOKEN}; connect GitHub for ${repository.owner}, or add a ${REPOSITORY_TOKEN} that reads the repository to the persona's secret set`,
      };
    }
    return { kind: "Token", token };
  }
}
