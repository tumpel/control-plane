import { z } from "zod";
import type { Env } from "./index";
import { type OrphanPage, type OrphanTally, tallied } from "./orphan-cleanup.ts";
import { pruneReleases, RELEASES_KEPT } from "./release-prune";
import { CURRENT_RELEASE_KEY, parseRelease } from "./releases";

export const ORPHAN_CLEANUP_KEY = "r2-orphan-cleanup.json";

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

const cleanSessions = async (env: Env, passStart: number): Promise<OrphanTally> => {
  const total: OrphanTally = { deleted: { count: 0, bytes: 0 }, kept: { count: 0, bytes: 0 } };
  for (const prefix of await tenantPrefixes(env.STORE)) {
    const tenant = env.TENANT.getByName(prefix.slice(0, -1));
    let after: string | null = prefix;
    while (after !== null) {
      const page: OrphanPage = await tenant.cleanOrphans(passStart, after);
      after = page.truncated ? page.last : null;
      for (const side of ["deleted", "kept"] as const) {
        total[side] = { count: total[side].count + page[side].count, bytes: total[side].bytes + page[side].bytes };
      }
    }
  }
  return total;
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
  if (!cleaning || (await env.RELEASES.head(ORPHAN_CLEANUP_KEY)) !== null) return;
  const sessions = await cleanSessions(env, now);
  const record = {
    startedAt: new Date(now).toISOString(),
    finishedAt: new Date().toISOString(),
    sessionObjects: { bucket: env.R2_BUCKET_NAME, ...sessions },
    releaseArtifacts: {
      bucket: env.RELEASES_BUCKET_NAME,
      deleted: tallied(pruned.deleted),
      kept: tallied(pruned.kept),
    },
  };
  console.log(`R2 orphan cleanup totals: ${JSON.stringify(record)}`);
  await env.RELEASES.put(ORPHAN_CLEANUP_KEY, JSON.stringify(record));
};
