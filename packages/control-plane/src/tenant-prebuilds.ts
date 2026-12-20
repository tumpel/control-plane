import { PrebuildFailureSchema, PrebuildSchema } from "@tumpel/schemas";
import { and, asc, desc, eq, gt, inArray, lt, ne, notExists, or, sql as query, type SQL } from "drizzle-orm";
import { alias, type SQLiteTable } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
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
  personaId: string;
  key: PrebuildKey;
  configSource: ConfigSource;
  defaultBranch: string;
  headSha: string;
  rootfsKey: string;
  logUrl: string;
}

const { prebuildFailures, prebuildLayers, prebuildSessions, prebuilds } = tenantSchema;

const rowid = (table: SQLiteTable) => query`${table}.${query.identifier("rowid")}`;

const PREBUILD_COLUMNS = {
  prebuildId: prebuilds.prebuildId,
  personaId: prebuilds.personaId,
  repository: prebuilds.repository,
  inputDigest: prebuilds.inputDigest,
  guestImageDigest: prebuilds.guestImageDigest,
  configSource: prebuilds.configSource,
  state: prebuilds.state,
  startedAt: prebuilds.startedAt,
  logUrl: prebuilds.logUrl,
  createdAt: prebuilds.createdAt,
  updatedAt: prebuilds.updatedAt,
  layerDigest: prebuildLayers.layerDigest,
  layerSizeBytes: prebuildLayers.layerSizeBytes,
  layerFinishedAt: prebuildLayers.finishedAt,
  failurePhase: prebuildFailures.phase,
  failureFinishedAt: prebuildFailures.finishedAt,
};

type PrebuildRow = {
  prebuildId: string;
  personaId: string;
  repository: string;
  inputDigest: string;
  guestImageDigest: string;
  configSource: string;
  state: string;
  startedAt: string;
  logUrl: string;
  createdAt: number;
  updatedAt: number;
  layerDigest: string | null;
  layerSizeBytes: number | null;
  layerFinishedAt: string | null;
  failurePhase: string | null;
  failureFinishedAt: string | null;
};

const statusOf = (row: PrebuildRow): unknown => {
  if (row.state === "Done") {
    return {
      state: row.state,
      layerDigest: row.layerDigest,
      layerSizeBytes: row.layerSizeBytes,
      finishedAt: row.layerFinishedAt,
    };
  }
  if (row.state === "Failed") {
    return { state: row.state, phase: row.failurePhase, finishedAt: row.failureFinishedAt };
  }
  return { state: row.state };
};

const toPrebuild = (tenantId: string, row: PrebuildRow): Prebuild =>
  PrebuildSchema.parse({
    prebuildId: row.prebuildId,
    tenantId,
    personaId: row.personaId,
    repository: row.repository,
    inputDigest: row.inputDigest,
    guestImageDigest: row.guestImageDigest,
    configSource: row.configSource,
    status: statusOf(row),
    startedAt: row.startedAt,
    logUrl: row.logUrl,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

export abstract class TenantPrebuilds extends TenantPushSubscriptions {
  private prebuildDb(): DurableDb<typeof tenantSchema> {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  private selectPrebuilds() {
    return this.prebuildDb()
      .select(PREBUILD_COLUMNS)
      .from(prebuilds)
      .leftJoin(prebuildLayers, eq(prebuildLayers.prebuildId, prebuilds.prebuildId))
      .leftJoin(prebuildFailures, eq(prebuildFailures.prebuildId, prebuilds.prebuildId));
  }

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
    const beyond = ascending ? gt : lt;
    const predicates: (SQL | undefined)[] = [];
    if (latest) {
      const newer = alias(prebuilds, "newer");
      predicates.push(
        notExists(
          this.prebuildDb()
            .select({ prebuildId: newer.prebuildId })
            .from(newer)
            .where(
              and(
                eq(newer.repository, prebuilds.repository),
                or(
                  gt(newer.createdAt, prebuilds.createdAt),
                  and(eq(newer.createdAt, prebuilds.createdAt), gt(rowid(newer), rowid(prebuilds))),
                ),
              ),
            ),
        ),
      );
    }
    if (repository !== null) predicates.push(eq(prebuilds.repository, repository));
    if (personaId !== undefined) predicates.push(eq(prebuilds.personaId, personaId));
    if (state !== undefined) predicates.push(eq(prebuilds.state, state));
    if (search !== undefined) {
      predicates.push(gt(query`instr(lower(${prebuilds.repository}), ${search.toLowerCase()})`, 0));
    }
    if (after !== undefined) {
      const separator = after.indexOf(":");
      const value = Number(after.slice(0, separator));
      const prebuildId = after.slice(separator + 1);
      predicates.push(
        or(beyond(column, value), and(eq(column, value), beyond(prebuilds.prebuildId, prebuildId))),
      );
    }
    const rows = this.selectPrebuilds()
      .where(and(...predicates))
      .orderBy(direction(column), direction(prebuilds.prebuildId))
      .limit(limit + 1)
      .all();
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      prebuilds: rows.slice(0, limit).map((row) => toPrebuild(tenantId, row)),
      nextCursor: last === undefined ? null : `${last[key]}:${last.prebuildId}`,
    };
  }

  protected getPrebuild(tenantId: string, prebuildId: string): Prebuild | null {
    const row = this.selectPrebuilds().where(eq(prebuilds.prebuildId, prebuildId)).get();
    return row === undefined ? null : toPrebuild(tenantId, row);
  }

  protected heldPrebuild(tenantId: string, key: PrebuildKey): Prebuild | null {
    const row = this.selectPrebuilds()
      .where(
        and(
          eq(prebuilds.repository, key.repository),
          eq(prebuilds.inputDigest, key.inputDigest),
          eq(prebuilds.guestImageDigest, key.guestImageDigest),
          ne(prebuilds.state, "Failed"),
        ),
      )
      .orderBy(desc(prebuilds.createdAt), desc(rowid(prebuilds)))
      .limit(1)
      .get();
    return row === undefined ? null : toPrebuild(tenantId, row);
  }

  private writePrebuildCommit(commit: PrebuildCommit, state: string, now: number): void {
    this.prebuildDb()
      .insert(prebuilds)
      .values({
        prebuildId: commit.prebuildId,
        personaId: commit.personaId,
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
    const failed = this.ctx.storage.transactionSync(() => {
      const db = this.prebuildDb();
      const moved = db
        .update(prebuilds)
        .set({ state: "Failed", updatedAt: now, logUrl })
        .where(and(eq(prebuilds.prebuildId, prebuildId), inArray(prebuilds.state, [...from])))
        .returning({ prebuildId: prebuilds.prebuildId })
        .all();
      if (moved.length === 0) return false;
      this.appendEvent(
        { event: "PrebuildFailed", prebuildId, repository: this.prebuildRepository(prebuildId), phase: report.phase },
        now,
      );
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
    return failed;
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
      this.prebuildDb()
        .insert(prebuildSessions)
        .values({ prebuildId: commit.prebuildId, sessionId, createdAt: now })
        .run();
    });
    if (begun.kind === "TagsOverLimit") {
      throw new Error(`prebuild ${commit.prebuildId} would carry ${begun.tagCount} tags, and a prebuild inherits none`);
    }
    if (begun.kind !== "Started") return begun;
    return { kind: "Started", started: this.prebuildOf(tenantId, commit.prebuildId) };
  }

  private prebuildOf(tenantId: string, prebuildId: string): Prebuild {
    const prebuild = this.getPrebuild(tenantId, prebuildId);
    if (prebuild === null) throw new Error(`prebuild ${prebuildId} is gone; this start wrote it a moment ago`);
    return prebuild;
  }

  protected getPrebuildFailure(tenantId: string, prebuildId: string): PrebuildFailure | null {
    const row = this.prebuildDb()
      .select({
        prebuildId: prebuildFailures.prebuildId,
        phase: prebuildFailures.phase,
        detail: prebuildFailures.detail,
        fix: prebuildFailures.fix,
        createdAt: prebuildFailures.createdAt,
      })
      .from(prebuildFailures)
      .where(eq(prebuildFailures.prebuildId, prebuildId))
      .get();
    if (row === undefined) return null;
    return PrebuildFailureSchema.parse({ ...row, tenantId });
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
