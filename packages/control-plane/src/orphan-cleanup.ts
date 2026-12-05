import { sql as query } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import { markPacks, type SnapshotInput, snapshotInputs } from "./pack-cleanup.ts";
import { draftKey, indexKey, packListKey } from "./snapshot-manifests.ts";

const ORPHAN_PAGE = 1000;
const MARK_INPUTS = 100;
const MARK_BYTES = 1024 * 1024;

export type Tally = { count: number; bytes: number };
export type OrphanTally = { deleted: Tally; kept: Tally };
export type OrphanPage = OrphanTally & { truncated: boolean; last: string };

type Listed = { key: string; size: number; uploaded: Date };

type Marking = {
  passStart: number;
  inputs: SnapshotInput[];
  next: number;
  known: Set<string>;
  marked: Set<string>;
};

export const tallied = (objects: { size: number }[]): Tally => ({
  count: objects.length,
  bytes: objects.reduce((bytes, object) => bytes + object.size, 0),
});

const NO_OBJECTS: OrphanTally = { deleted: tallied([]), kept: tallied([]) };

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

const uploadsOpen = (storage: DurableObjectStorage): boolean =>
  durableDb(storage, {}).get(query`SELECT 1 FROM snapshot_requests LIMIT 1`) !== undefined;

const enqueued = (storage: DurableObjectStorage, marking: Marking): void => {
  for (const input of snapshotInputs(storage)) {
    if (marking.known.has(input.snapshot_id)) continue;
    marking.inputs.push(input);
    marking.known.add(input.snapshot_id);
  }
};

const caughtUp = (marking: Marking): boolean => marking.next >= marking.inputs.length;

export class OrphanCleanup {
  private marking: Marking | null = null;

  private async marked(storage: DurableObjectStorage, store: R2Bucket, passStart: number): Promise<Marking | null> {
    if (this.marking?.passStart !== passStart) {
      this.marking = { passStart, inputs: [], next: 0, known: new Set(), marked: new Set() };
    }
    const marking = this.marking;
    enqueued(storage, marking);
    const last = marking.next + MARK_INPUTS;
    for (let read = 0; marking.next < Math.min(marking.inputs.length, last) && read < MARK_BYTES; marking.next += 1) {
      const input = marking.inputs[marking.next];
      if (input !== undefined) read += await markPacks(storage, store, marking.marked, input);
    }
    return caughtUp(marking) ? marking : null;
  }

  private keeper(
    storage: DurableObjectStorage,
    prefix: string,
    marking: Marking,
    objects: Listed[],
  ): ((key: string) => boolean) | null {
    enqueued(storage, marking);
    if (!caughtUp(marking) && objects.some((object) => object.key.startsWith(`${prefix}packs/`))) return null;
    const live = liveSessions(storage);
    const named = namedSnapshotKeys(storage);
    const open = uploadsOpen(storage);
    return (key) => {
      const [family = "", second = ""] = key.slice(prefix.length).split("/");
      if (family === "persona-files") return true;
      if (family === "packs") return open || marking.marked.has(second);
      if (family === "transcripts") return live.has(second);
      return live.has(family) || named.has(key);
    };
  }

  async page(
    ctx: DurableObjectState,
    store: R2Bucket,
    tenantId: string,
    passStart: number,
    startAfter: string,
  ): Promise<OrphanPage> {
    const marking = await this.marked(ctx.storage, store, passStart);
    if (marking === null) return { ...NO_OBJECTS, truncated: true, last: startAfter };
    const prefix = `${tenantId}/`;
    const listed = await store.list({ prefix, startAfter, limit: ORPHAN_PAGE });
    const tally = await ctx.blockConcurrencyWhile(async (): Promise<OrphanTally | null> => {
      const kept = this.keeper(ctx.storage, prefix, marking, listed.objects);
      if (kept === null) return null;
      const doomed: Listed[] = [];
      const survivors: Listed[] = [];
      for (const object of listed.objects) {
        (object.uploaded.getTime() < passStart && !kept(object.key) ? doomed : survivors).push(object);
      }
      if (doomed.length > 0) await store.delete(doomed.map((object) => object.key));
      return { deleted: tallied(doomed), kept: tallied(survivors) };
    });
    if (tally === null) return { ...NO_OBJECTS, truncated: true, last: startAfter };
    const last = listed.objects.at(-1)?.key ?? startAfter;
    if (listed.truncated && last === startAfter) {
      throw new Error(
        `R2 marked an empty listing page as incomplete for ${prefix} after ${startAfter}. Check the bucket listing and publish the release again.`,
      );
    }
    return { ...tally, truncated: listed.truncated, last };
  }
}
