import { sql as query } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import { markPacks, type SnapshotInput, snapshotInputs } from "./pack-cleanup.ts";
import { draftKey, indexKey, packListKey } from "./snapshot-manifests.ts";

const ORPHAN_PAGE = 1000;
const MARK_INPUTS = 100;
const MARK_BYTES = 1024 * 1024;

export type Tally = { count: number; bytes: number };
export type OrphanTally = { deleted: Tally; kept: Tally };
export type OrphanPage = OrphanTally & ({ truncated: true; last: string } | { truncated: false });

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

const namedPersonaFiles = (storage: DurableObjectStorage): Set<string> =>
  new Set(
    durableDb(storage, {})
      .all<{ digest: string }>(query`SELECT digest FROM persona_files`)
      .map((row) => row.digest),
  );

const uploadsOpen = (storage: DurableObjectStorage): boolean =>
  durableDb(storage, {}).get(query`SELECT 1 FROM snapshot_requests LIMIT 1`) !== undefined;

export class OrphanCleanup {
  private marking: Marking | null = null;

  private async marked(storage: DurableObjectStorage, store: R2Bucket, passStart: number): Promise<Marking | null> {
    if (this.marking?.passStart !== passStart) {
      const inputs = snapshotInputs(storage);
      this.marking = {
        passStart,
        inputs,
        next: 0,
        known: new Set(inputs.map((input) => input.snapshot_id)),
        marked: new Set(),
      };
    }
    const marking = this.marking;
    const last = marking.next + MARK_INPUTS;
    for (let read = 0; marking.next < Math.min(marking.inputs.length, last) && read < MARK_BYTES; marking.next += 1) {
      const input = marking.inputs[marking.next];
      if (input !== undefined) read += await markPacks(storage, store, marking.marked, input);
    }
    return marking.next < marking.inputs.length ? null : marking;
  }

  private async keeper(
    storage: DurableObjectStorage,
    store: R2Bucket,
    prefix: string,
    marking: Marking,
  ): Promise<(key: string) => boolean> {
    for (const input of snapshotInputs(storage)) {
      if (marking.known.has(input.snapshot_id)) continue;
      await markPacks(storage, store, marking.marked, input);
      marking.known.add(input.snapshot_id);
    }
    const live = liveSessions(storage);
    const named = namedSnapshotKeys(storage);
    const personaFiles = namedPersonaFiles(storage);
    const open = uploadsOpen(storage);
    return (key) => {
      const [family = "", second = ""] = key.slice(prefix.length).split("/");
      if (family === "persona-files") return personaFiles.has(second);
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
    const tally = await ctx.blockConcurrencyWhile(async (): Promise<OrphanTally> => {
      const kept = await this.keeper(ctx.storage, store, prefix, marking);
      const doomed: Listed[] = [];
      const survivors: Listed[] = [];
      for (const object of listed.objects) {
        (object.uploaded.getTime() < passStart && !kept(object.key) ? doomed : survivors).push(object);
      }
      const overwritten = await this.overwritten(store, prefix, passStart, doomed);
      const deleted = doomed.filter((object) => !overwritten.has(object.key));
      if (deleted.length > 0) await store.delete(deleted.map((object) => object.key));
      return {
        deleted: tallied(deleted),
        kept: tallied([...survivors, ...doomed.filter((o) => overwritten.has(o.key))]),
      };
    });
    if (!listed.truncated) return { ...tally, truncated: false };
    const last = listed.objects.at(-1)?.key;
    if (last === undefined) {
      throw new Error(
        `R2 marked an empty listing page as incomplete for ${prefix} after ${startAfter}. Check the bucket listing and publish the release again.`,
      );
    }
    return { ...tally, truncated: true, last };
  }

  private async overwritten(
    store: R2Bucket,
    prefix: string,
    passStart: number,
    doomed: Listed[],
  ): Promise<Set<string>> {
    const personaFiles = doomed.filter((object) => object.key.startsWith(`${prefix}persona-files/`));
    const heads = await Promise.all(personaFiles.map((object) => store.head(object.key)));
    return new Set(heads.flatMap((head) => (head !== null && head.uploaded.getTime() >= passStart ? [head.key] : [])));
  }
}
