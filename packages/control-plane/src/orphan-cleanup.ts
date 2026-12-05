import { sql as query } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import { markPacks, snapshotInputs } from "./pack-cleanup.ts";
import { draftKey, indexKey, packListKey } from "./snapshot-manifests.ts";

const ORPHAN_PAGE = 1000;

export type Tally = { count: number; bytes: number };
export type OrphanTally = { deleted: Tally; kept: Tally };
export type OrphanPage = OrphanTally & ({ truncated: true; last: string } | { truncated: false });

type Listed = { key: string; size: number; uploaded: Date };

export const tallied = (objects: { size: number }[]): Tally => ({
  count: objects.length,
  bytes: objects.reduce((bytes, object) => bytes + object.size, 0),
});

const liveSessions = (storage: DurableObjectStorage): Set<string> =>
  new Set(
    durableDb(storage, {})
      .all<{ session_id: string }>(
        query`SELECT session_id FROM sessions WHERE state IN ('Starting', 'Running', 'Idle', 'Stopping', 'Stopped')`,
      )
      .map((row) => row.session_id),
  );

const namedSnapshotKeys = (storage: DurableObjectStorage): Set<string> =>
  new Set(
    durableDb(storage, {})
      .all<{ storage_key: string }>(query`SELECT storage_key FROM snapshots
        UNION ALL SELECT storage_key FROM snapshot_failures WHERE storage_key != ''
        UNION ALL SELECT storage_key FROM snapshot_requests`)
      .flatMap(({ storage_key }) => [
        storage_key,
        packListKey(storage_key),
        draftKey(storage_key),
        indexKey(storage_key),
      ]),
  );

const namedPersonaFiles = (storage: DurableObjectStorage): Set<string> =>
  new Set(
    durableDb(storage, {})
      .all<{ digest: string }>(query`SELECT digest FROM persona_files`)
      .map((row) => row.digest),
  );

const uploadsOpen = (storage: DurableObjectStorage): boolean =>
  durableDb(storage, {}).get(query`SELECT 1 FROM snapshot_requests LIMIT 1`) !== undefined;

const markedPacks = async (storage: DurableObjectStorage, store: R2Bucket): Promise<Set<string>> => {
  const marked = new Set<string>();
  await Promise.all(snapshotInputs(storage).map((input) => markPacks(storage, store, marked, input)));
  return marked;
};

const keeper = async (
  storage: DurableObjectStorage,
  store: R2Bucket,
  prefix: string,
  objects: Listed[],
): Promise<(key: string) => boolean> => {
  const live = liveSessions(storage);
  const named = namedSnapshotKeys(storage);
  const personaFiles = namedPersonaFiles(storage);
  const packPrefix = `${prefix}packs/`;
  const open = uploadsOpen(storage);
  const listsPacks = objects.some((object) => object.key.startsWith(packPrefix));
  const marked = listsPacks && !open ? await markedPacks(storage, store) : new Set<string>();
  return (key) => {
    const [family = "", second = ""] = key.slice(prefix.length).split("/");
    if (family === "persona-files") return personaFiles.has(second);
    if (family === "packs") return open || marked.has(key.slice(packPrefix.length));
    if (family === "transcripts") return live.has(second);
    return live.has(family) || named.has(key);
  };
};

export const cleanOrphanPage = async (
  ctx: DurableObjectState,
  store: R2Bucket,
  tenantId: string,
  passStart: number,
  startAfter: string,
): Promise<OrphanPage> => {
  const prefix = `${tenantId}/`;
  const listed = await store.list({ prefix, startAfter, limit: ORPHAN_PAGE });
  const tally = await ctx.blockConcurrencyWhile(async (): Promise<OrphanTally> => {
    const kept = await keeper(ctx.storage, store, prefix, listed.objects);
    const doomed: Listed[] = [];
    const survivors: Listed[] = [];
    for (const object of listed.objects) {
      (object.uploaded.getTime() < passStart && !kept(object.key) ? doomed : survivors).push(object);
    }
    if (doomed.length > 0) await store.delete(doomed.map((object) => object.key));
    return { deleted: tallied(doomed), kept: tallied(survivors) };
  });
  if (!listed.truncated) return { ...tally, truncated: false };
  const last = listed.objects.at(-1)?.key;
  if (last === undefined)
    throw new Error(
      `R2 marked an empty listing page as incomplete for ${prefix} after ${startAfter}. Check the bucket listing and publish the release again.`,
    );
  return { ...tally, truncated: true, last };
};
