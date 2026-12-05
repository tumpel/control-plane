import { z } from "zod";
import type { Env } from "./index";
import { type OrphanPage, type Tally, tallied } from "./orphan-cleanup.ts";
import { pruneReleases, RELEASES_KEPT } from "./release-prune";
import { CURRENT_RELEASE_KEY, parseRelease } from "./releases";

export const ORPHAN_CLEANUP_KEY = "r2-orphan-cleanup.json";

const TallySchema = z.object({ count: z.number(), bytes: z.number() });
const BucketTallySchema = z.object({ bucket: z.string(), deleted: TallySchema, kept: TallySchema });
const PassSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("Running"),
    startedAt: z.iso.datetime(),
    tenant: z.string(),
    after: z.string(),
    sessionObjects: BucketTallySchema,
    releaseArtifacts: BucketTallySchema,
  }),
  z.object({
    state: z.literal("Finished"),
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime(),
    sessionObjects: BucketTallySchema,
    releaseArtifacts: BucketTallySchema,
  }),
]);

const ObjectEventSchema = z.object({ object: z.object({ key: z.string() }) });

const keyOf = (body: unknown): string => {
  const parsed = ObjectEventSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      `a release bucket event carries no object key: ${JSON.stringify(body)}; check the event notification of the release bucket in the tumpel/infra repository`,
    );
  }
  return parsed.data.object.key;
};

const enrolledHosts = async (db: D1Database): Promise<string[]> => {
  const { results } = await db.prepare("SELECT host_id FROM hosts WHERE state != 'Revoked'").all<{ host_id: string }>();
  return results.map((row) => row.host_id);
};

const tenantPrefixes = async (store: R2Bucket): Promise<string[]> => {
  const prefixes: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list(cursor === undefined ? { delimiter: "/" } : { delimiter: "/", cursor });
    prefixes.push(...page.delimitedPrefixes);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return prefixes;
};

type Pass = z.infer<typeof PassSchema>;
type Running = Extract<Pass, { state: "Running" }>;

const savedPass = async (bucket: R2Bucket): Promise<Pass | null> => {
  const object = await bucket.get(ORPHAN_CLEANUP_KEY);
  if (object === null) return null;
  const parsed = PassSchema.safeParse(JSON.parse(await object.text()));
  if (!parsed.success) {
    throw new Error(
      `${ORPHAN_CLEANUP_KEY} in the release bucket does not match the cleanup pass record: ${parsed.error.message}; delete it to start the pass again`,
    );
  }
  return parsed.data;
};

const added = (a: Tally, b: Tally): Tally => ({ count: a.count + b.count, bytes: a.bytes + b.bytes });

const cleanSessions = async (env: Env, prefixes: string[], started: Running): Promise<Running> => {
  let pass = started;
  const passStart = Date.parse(pass.startedAt);
  for (const prefix of prefixes) {
    const name = prefix.slice(0, -1);
    if (name < pass.tenant) continue;
    const tenant = env.TENANT.getByName(name);
    let after = name === pass.tenant ? pass.after : prefix;
    for (let more = true; more; ) {
      const page: OrphanPage = await tenant.cleanOrphans(passStart, after);
      const { sessionObjects } = pass;
      pass = {
        ...pass,
        tenant: name,
        after: page.last,
        sessionObjects: {
          bucket: sessionObjects.bucket,
          deleted: added(sessionObjects.deleted, page.deleted),
          kept: added(sessionObjects.kept, page.kept),
        },
      };
      await env.RELEASES.put(ORPHAN_CLEANUP_KEY, JSON.stringify(pass));
      after = page.last;
      more = page.truncated;
    }
  }
  return pass;
};

export const noticeRelease = async (env: Env, bodies: unknown[], now: number): Promise<void> => {
  if (!bodies.map(keyOf).includes(CURRENT_RELEASE_KEY)) return;
  const object = await env.RELEASES.get(CURRENT_RELEASE_KEY);
  if (object === null) {
    throw new Error(`the release bucket announced ${CURRENT_RELEASE_KEY} and holds none; publish the release again`);
  }
  const stored = await object.text();
  const release = parseRelease(stored);
  if (!release.ok) throw new Error(`${release.detail}; publish the release again`);
  const { releaseVersion } = release.manifest;
  const hosts = await enrolledHosts(env.DB);
  await Promise.all(hosts.map((hostId) => env.HOST.get(env.HOST.idFromName(hostId)).releasePublished(releaseVersion)));
  const cleaning = env.R2_ORPHAN_CLEANUP;
  const pruned = await pruneReleases(env.RELEASES, release.manifest, stored, now, cleaning ? 1 : RELEASES_KEPT);
  if (!cleaning) return;
  const saved = await savedPass(env.RELEASES);
  if (saved?.state === "Finished") return;
  const prefixes = await tenantPrefixes(env.STORE);
  const releaseArtifacts = {
    bucket: env.RELEASES_BUCKET_NAME,
    deleted: added(saved?.releaseArtifacts.deleted ?? tallied([]), tallied(pruned.deleted)),
    kept: tallied(pruned.kept),
  };
  const first = prefixes[0] ?? "/";
  const started: Running = saved ?? {
    state: "Running",
    startedAt: new Date(now).toISOString(),
    tenant: first.slice(0, -1),
    after: first,
    sessionObjects: { bucket: env.R2_BUCKET_NAME, deleted: tallied([]), kept: tallied([]) },
    releaseArtifacts,
  };
  const cleaned = await cleanSessions(env, prefixes, { ...started, releaseArtifacts });
  const record: Pass = {
    state: "Finished",
    startedAt: cleaned.startedAt,
    finishedAt: new Date().toISOString(),
    sessionObjects: cleaned.sessionObjects,
    releaseArtifacts,
  };
  console.log(`R2 orphan cleanup totals: ${JSON.stringify(record)}`);
  await env.RELEASES.put(ORPHAN_CLEANUP_KEY, JSON.stringify(record));
};
