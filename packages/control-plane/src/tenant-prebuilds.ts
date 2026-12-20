import { PrebuildSchema } from "@tumpel/prebuild-schemas";
import { PrebuildSchema as ListedPrebuildSchema, PrebuildFailureSchema } from "@tumpel/schemas";
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, lt, ne, notExists, or, type SQL } from "drizzle-orm";
import { alias, type SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { containsIgnoringCase, rowId } from "./db/values.ts";
import {
  type GitHubRepository,
  githubRepository,
  notARepository,
  type Permissions,
  REPOSITORY_TOKEN,
  repositoryCredential,
  repositoryUrl,
} from "./github.ts";
import { HARNESS_CATALOG, type HarnessCatalogEntry, pinnedEntry } from "./harness-catalog";
import type { Outcome } from "./hosts";
import { type Refused, refuse } from "./http";
import { newId } from "./id.ts";
import type { StoredPersona } from "./persona-files";
import { type ConfigSource, inputDigest, readDefaultBranch, readInputs } from "./prebuild-inputs.ts";
import { SHIPPED_TEMPLATES } from "./prebuild-templates.ts";
import {
  type ReleaseBaseImage,
  type ReleaseLookup,
  readPublishedRelease,
  readRelease,
  releaseUnreadable,
  rootfsKey,
} from "./releases";
import { placed } from "./sessions.ts";
import { apiOriginOf } from "./settings.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { TenantPushSubscriptions } from "./tenant-push-subscriptions.ts";
import { type FailureReport, type MissedSession, PREBUILD_ARCHITECTURE } from "./tenant-sessions";

export type Prebuild = z.infer<typeof PrebuildSchema>;
export type PrebuildFailure = z.infer<typeof PrebuildFailureSchema>;
type PrebuildStarted = TenantResult<"startPrebuild">["started"];
type StartedBy = Prebuild["startedBy"];

export type ReadToken = { kind: "Token"; token: string } | { kind: "Refused"; detail: string };

export interface PrebuildKey {
  repository: string;
  inputDigest: string;
  guestImageDigest: string;
}

interface PrebuildCommit {
  prebuildId: string;
  personaId: string;
  key: PrebuildKey;
  configSource: ConfigSource;
  defaultBranch: string;
  headSha: string;
  rootfsKey: string;
  logUrl: string;
}

export interface PersonaImage {
  harness: HarnessCatalogEntry["harness"];
  harnessVersion: string;
  image: ReleaseBaseImage;
}

const PREBUILD_MODEL = "prebuild";

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });

export const personaImage = (
  persona: StoredPersona | null,
  personaId: string,
  pins: readonly { harness: string; harnessVersion: string }[],
  release: ReleaseLookup,
): Outcome<PersonaImage> => {
  if (persona === null) {
    return refuse(404, {
      code: "NotFound",
      title: "No such persona",
      detail: `your tenant has no persona ${personaId}`,
      fix: "List your personas and use one of their ids",
    });
  }
  const entry = pinnedEntry(pins, persona.harness);
  if (entry === undefined) {
    return refuse(422, {
      code: "HarnessNotInCatalog",
      title: "Harness not in the catalog",
      detail: `persona ${persona.name} runs ${persona.harness}, of which the catalog has no version your tenant can run; it holds ${HARNESS_CATALOG.map((listed) => `${listed.harness} ${listed.harnessVersion}`).join(", ")}`,
      fix: "Pin a listed version of that harness, or point the persona at a harness the catalog lists",
    });
  }
  if (release.kind === "Unreadable") return refuse(422, releaseUnreadable(release.detail, "start the prebuild again"));
  if (release.kind === "Unpublished") {
    return refuse(409, {
      code: "NoRelease",
      title: "No release published",
      detail: "the release bucket of this stage holds no current.json, so no base image exists to build a prebuild on",
      fix: "Ask the operator to publish a release with the release workflow, then start the prebuild again",
    });
  }
  const base = release.manifest.bases.find((each) => each.architecture === PREBUILD_ARCHITECTURE);
  if (base === undefined) {
    return refuse(422, {
      code: "ImageNotReleased",
      title: "No base image in the current release",
      detail: `release ${release.manifest.releaseVersion} carries no base image for ${PREBUILD_ARCHITECTURE}, the architecture prebuilds build on`,
      fix: `Ask the operator to publish a release with a ${PREBUILD_ARCHITECTURE} base image, then start the prebuild again`,
    });
  }
  return ok({ harness: entry.harness, harnessVersion: entry.harnessVersion, image: base });
};

export const devcontainerMissing = (target: GitHubRepository): Refused =>
  refuse(409, {
    code: "DevcontainerMissing",
    title: "No devcontainer.json",
    detail: `${target.owner}/${target.name} holds neither .devcontainer/devcontainer.json nor .devcontainer.json on its default branch, so a prebuild has no commands to run`,
    fix: `Open a pull request with one of the templates ${[...new Set(SHIPPED_TEMPLATES.map((template) => template.prebuildTemplateId))].join(", ")}, or commit a .devcontainer/devcontainer.json, then try again`,
  });

export const repositoryUnreadable = (detail: string): Refused =>
  refuse(409, {
    code: "RepositoryUnreadable",
    title: "Repository unreadable",
    detail,
    fix: "Give the GitHub App installation or the persona's GITHUB_TOKEN read access to the repository, then start the prebuild again",
  });

const refusedStart = ({ status, problem }: Refused): PrebuildStarted => ({ kind: "Refused", status, problem });

const {
  prebuildFailures,
  prebuildLayers,
  prebuildReleaseStarts,
  prebuildSessionMisses,
  prebuildSessions,
  prebuilds,
  sessionLayerAbsences,
  sessionPrebuildLayers,
  sessions,
} = tenantSchema;

type PrebuildRow = {
  prebuild: typeof prebuilds.$inferSelect;
  layer: { digest: string; sizeBytes: number; finishedAt: string } | null;
  failure: { phase: string; finishedAt: string } | null;
  miss: { sessionId: string } | null;
  release: { releaseVersion: string; supersededPrebuildId: string } | null;
  principalId: string | null;
};

const startedByOf = ({ miss, release, principalId }: PrebuildRow): StartedBy | undefined => {
  if (miss !== null) return { kind: "SessionMiss", sessionId: miss.sessionId };
  if (release !== null) return { kind: "BaseImageRelease", ...release };
  if (principalId !== null) return { kind: "Person", principalId };
  return undefined;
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

const prebuildFields = (tenantId: string, row: PrebuildRow) => ({
  prebuildId: row.prebuild.prebuildId,
  tenantId,
  personaId: row.prebuild.personaId,
  repository: row.prebuild.repository,
  inputDigest: row.prebuild.inputDigest,
  guestImageDigest: row.prebuild.guestImageDigest,
  configSource: row.prebuild.configSource,
  status: statusOf(row),
  startedAt: row.prebuild.startedAt,
  logUrl: row.prebuild.logUrl,
  createdAt: row.prebuild.createdAt,
  updatedAt: row.prebuild.updatedAt,
});

const toPrebuild = (tenantId: string, row: PrebuildRow): Prebuild =>
  PrebuildSchema.parse({ ...prebuildFields(tenantId, row), startedBy: startedByOf(row) });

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
      miss: { sessionId: prebuildSessionMisses.sessionId },
      release: {
        releaseVersion: prebuildReleaseStarts.releaseVersion,
        supersededPrebuildId: prebuildReleaseStarts.supersededPrebuildId,
      },
      principalId: sessions.principalId,
    })
    .from(prebuilds)
    .leftJoin(prebuildSessions, eq(prebuildSessions.prebuildId, prebuilds.prebuildId))
    .leftJoin(sessions, eq(sessions.sessionId, prebuildSessions.sessionId))
    .leftJoin(prebuildLayers, eq(prebuildLayers.prebuildId, prebuilds.prebuildId))
    .leftJoin(prebuildFailures, eq(prebuildFailures.prebuildId, prebuilds.prebuildId))
    .leftJoin(prebuildSessionMisses, eq(prebuildSessionMisses.prebuildId, prebuilds.prebuildId))
    .leftJoin(prebuildReleaseStarts, eq(prebuildReleaseStarts.prebuildId, prebuilds.prebuildId));

const newer = alias(prebuilds, "newer");
const current = alias(prebuilds, "current");

const newerPrebuild = (db: DurableDb<typeof tenantSchema>) =>
  db
    .select({ prebuildId: newer.prebuildId })
    .from(newer)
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
      prebuilds: rows.slice(0, limit).map((row) => ListedPrebuildSchema.parse(prebuildFields(tenantId, row))),
      nextCursor: last === undefined ? null : `${last.prebuild[key]}:${last.prebuild.prebuildId}`,
    };
  }

  protected getPrebuild(tenantId: string, prebuildId: string): TenantResult<"getPrebuild">["prebuild"] {
    const row = selectPrebuilds(durableDb(this.ctx.storage, tenantSchema))
      .where(eq(prebuilds.prebuildId, prebuildId))
      .get();
    if (row === undefined) return null;
    const startedBy = startedByOf(row);
    const fields = prebuildFields(tenantId, row);
    return startedBy === undefined
      ? ListedPrebuildSchema.parse(fields)
      : PrebuildSchema.parse({ ...fields, startedBy });
  }

  private heldPrebuild(tenantId: string, key: PrebuildKey, failedToo: boolean): Prebuild | null {
    const row = selectPrebuilds(durableDb(this.ctx.storage, tenantSchema))
      .where(
        and(
          eq(prebuilds.repository, key.repository),
          eq(prebuilds.inputDigest, key.inputDigest),
          eq(prebuilds.guestImageDigest, key.guestImageDigest),
          isNotNull(sessions.principalId),
          failedToo ? undefined : ne(prebuilds.state, "Failed"),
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

  protected abstract getPersona(tenantId: string, personaId: string): StoredPersona | null;

  protected abstract listPins(): readonly { harness: string; harnessVersion: string }[];

  protected async startPrebuild(
    {
      tenantId,
      principalId,
      personaId,
      repository: target,
      startedBy,
      reuse,
      apiOrigin,
      now,
    }: TenantInput<"startPrebuild">,
    release: ReleaseLookup,
  ): Promise<PrebuildStarted> {
    const repository = repositoryUrl(target);
    const harness = personaImage(this.getPersona(tenantId, personaId), personaId, this.listPins(), release);
    if (!harness.ok) return refusedStart(harness);
    const entry = harness.value;
    const token = await this.repositoryReadToken(tenantId, personaId, target, now, { contents: "read" });
    if (token.kind === "Refused") return refusedStart(repositoryUnreadable(token.detail));
    const fetcher = (url: string, init: RequestInit) => fetch(url, init);
    const described = await readDefaultBranch(fetcher, this.env.GITHUB_API_ORIGIN, target, token.token);
    if (described.kind === "Unreadable") return refusedStart(repositoryUnreadable(described.detail));
    const inputs = await readInputs(fetcher, this.env.GITHUB_API_ORIGIN, target, token.token, described.branch);
    if (inputs.kind === "Unreadable") return refusedStart(repositoryUnreadable(inputs.detail));
    const key = { repository, inputDigest: await inputDigest(inputs.files), guestImageDigest: entry.image.imageDigest };
    const held = (): Prebuild | null =>
      reuse === "None" ? null : this.heldPrebuild(tenantId, key, reuse === "Attempted");
    const stored = held();
    if (stored !== null) return { kind: "Held", prebuild: stored };
    if (inputs.configSource === "Default") return refusedStart(devcontainerMissing(target));
    const prebuildId = newId();
    const commit = {
      prebuildId,
      personaId,
      key,
      configSource: inputs.configSource,
      defaultBranch: described.branch,
      headSha: inputs.headSha,
      rootfsKey: rootfsKey(entry.image),
    };
    const session = {
      principalId,
      startedBy: { kind: "Person" as const, principalId },
      harness: entry.harness,
      harnessVersion: entry.harnessVersion,
      endpoint: apiOrigin,
      start: {
        personaId,
        repository,
        model: PREBUILD_MODEL,
        prompt: `Run the setup step of ${repository} at ${inputs.headSha} for prebuild ${prebuildId}`,
      },
    };
    const begun = await this.begin(tenantId, session, now, {
      architectures: [PREBUILD_ARCHITECTURE],
      held,
      record: (sessionId) => {
        this.writePrebuildCommit(
          { ...commit, logUrl: `${apiOrigin}/v1/sessions/${sessionId}/transcript` },
          "Dispatched",
          now,
        );
        const db = durableDb(this.ctx.storage, tenantSchema);
        db.insert(prebuildSessions).values({ prebuildId, sessionId, createdAt: now }).run();
        if (startedBy.kind === "SessionMiss") {
          db.insert(prebuildSessionMisses).values({ prebuildId, sessionId: startedBy.sessionId, createdAt: now }).run();
        }
        if (startedBy.kind === "BaseImageRelease") {
          db.insert(prebuildReleaseStarts)
            .values({
              prebuildId,
              releaseVersion: startedBy.releaseVersion,
              supersededPrebuildId: startedBy.supersededPrebuildId,
              createdAt: now,
            })
            .run();
        }
      },
    });
    if (begun.kind === "Held") return { kind: "Held", prebuild: begun.held };
    if (begun.kind === "TagsOverLimit") {
      throw new Error(`prebuild ${prebuildId} would carry ${begun.tagCount} tags, and a prebuild inherits none`);
    }
    if (begun.kind !== "Started") {
      const reply = placed(begun, entry.harness);
      if (reply.ok) throw new Error(`prebuild ${prebuildId} was refused as ${begun.kind} and then read as placed`);
      return refusedStart(reply);
    }
    const started = this.getPrebuild(tenantId, prebuildId);
    if (started === null) throw new Error(`prebuild ${prebuildId} was written and then not found`);
    return { kind: "Started", started: PrebuildSchema.parse(started) };
  }

  protected async prebuildMissed(tenantId: string, session: MissedSession, now: number): Promise<void> {
    const target = githubRepository(session.repository);
    const started =
      target === null
        ? refusedStart(refuse(422, notARepository(session.repository)))
        : await this.startPrebuild(
            {
              tenantId,
              principalId: session.principalId,
              personaId: session.personaId,
              repository: target,
              startedBy: { kind: "SessionMiss", sessionId: session.sessionId },
              reuse: "Attempted",
              apiOrigin: session.endpoint,
              now,
            },
            await readRelease(this.env.RELEASES, now),
          );
    if (started.kind !== "Refused") return;
    durableDb(this.ctx.storage, tenantSchema)
      .update(sessionLayerAbsences)
      .set({ detail: `${started.problem.detail}; ${started.problem.fix}` })
      .where(eq(sessionLayerAbsences.sessionId, session.sessionId))
      .run();
  }

  protected async baseImageReleased({
    tenantId,
    releaseVersion,
    imageDigest,
    now,
  }: TenantInput<"baseImageReleased">): Promise<void> {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const used = db
      .select({
        prebuildId: prebuilds.prebuildId,
        personaId: prebuilds.personaId,
        repository: prebuilds.repository,
        principalId: sessions.principalId,
      })
      .from(prebuilds)
      .innerJoin(prebuildSessions, eq(prebuildSessions.prebuildId, prebuilds.prebuildId))
      .innerJoin(sessions, eq(sessions.sessionId, prebuildSessions.sessionId))
      .where(
        and(
          eq(prebuilds.state, "Done"),
          ne(prebuilds.guestImageDigest, imageDigest),
          exists(
            db
              .select({ sessionId: sessionPrebuildLayers.sessionId })
              .from(sessionPrebuildLayers)
              .where(eq(sessionPrebuildLayers.prebuildId, prebuilds.prebuildId)),
          ),
          notExists(
            db
              .select({ prebuildId: newer.prebuildId })
              .from(newer)
              .where(
                and(
                  eq(newer.repository, prebuilds.repository),
                  eq(newer.state, "Done"),
                  or(
                    gt(newer.createdAt, prebuilds.createdAt),
                    and(eq(newer.createdAt, prebuilds.createdAt), gt(rowId(newer), rowId(prebuilds))),
                  ),
                ),
              ),
          ),
          notExists(
            db
              .select({ prebuildId: current.prebuildId })
              .from(current)
              .where(
                and(
                  eq(current.repository, prebuilds.repository),
                  eq(current.guestImageDigest, imageDigest),
                  ne(current.state, "Failed"),
                ),
              ),
          ),
        ),
      )
      .all();
    const release = await readPublishedRelease(this.env.RELEASES);
    for (const superseded of used) {
      const target = githubRepository(superseded.repository);
      if (target === null) {
        throw new Error(`prebuild ${superseded.prebuildId} holds ${superseded.repository}, which is not a GitHub URL`);
      }
      const startedBy = {
        kind: "BaseImageRelease" as const,
        releaseVersion,
        supersededPrebuildId: superseded.prebuildId,
      };
      const started = await this.startPrebuild(
        {
          tenantId,
          principalId: superseded.principalId,
          personaId: superseded.personaId,
          repository: target,
          startedBy,
          reuse: "Attempted",
          apiOrigin: apiOriginOf(this.env),
          now,
        },
        release,
      );
      if (started.kind !== "Refused") continue;
      this.appendEvent(
        {
          event: "PrebuildStartRefused",
          repository: superseded.repository,
          startedBy,
          refusal: { code: started.problem.code, detail: started.problem.detail },
        },
        now,
      );
    }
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
