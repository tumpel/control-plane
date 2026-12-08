import type {
  DurableObjectState,
  DurableObjectStorage,
  R2Bucket,
  R2ObjectBody,
} from "@cloudflare/workers-types/index.ts";
import { sql as query } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import {
  draftPartObjects,
  indexPacks,
  PackListSchema,
  packList,
  packListKey,
  parsedDraftPart,
  snapshotDraft,
} from "./snapshot-manifests.ts";

export const CLEANUP_DELAY_MS = 10 * 60_000;
export const PACK_GRACE_MS = 60 * 60_000;
const MARK_BYTES = 1024 * 1024;
const MARK_INPUTS = 100;
const DRAFT_BYTES = 4 * 1024 * 1024;
const LOCKED_DRAFT_BYTES = 256 * 1024;
const SWEEP_PAGE = 1000;
const PACK_LIST_ENTRY_BYTES = 67;
const CLEANUP_AT = "pack-cleanup-at";

type Input = { snapshot_id: string; storage_key: string; stored: number };

type Run = {
  startedAt: number;
  inputs: Input[];
  known: Set<string>;
  next: number;
  marked: Set<string>;
  after: string | undefined;
  again: boolean;
  draftEtags: Map<string, string>;
  unmarkedDrafts: string[] | null;
};

type ChangedDraft = { storageKey: string; key: string; draft: R2ObjectBody };

const inputs = (storage: DurableObjectStorage): Input[] =>
  durableDb(storage, {}).all<Input>(query`SELECT snapshot_id, storage_key, 1 AS stored FROM snapshots
    UNION ALL SELECT snapshot_id, storage_key, 0 FROM snapshot_failures WHERE storage_key != ''`);

const held = (storage: DurableObjectStorage, input: Input): boolean =>
  durableDb(storage, {}).get(query`SELECT 1 FROM snapshots WHERE snapshot_id = ${input.snapshot_id}`) !== undefined;

const failedPackList = async (store: R2Bucket, input: Input): Promise<string[]> => {
  const listed = await packList(store, input.storage_key);
  if (listed === null) return [];
  if (listed.kind !== "Read") throw new Error(listed.detail);
  return [...listed.value];
};

const mark = async (
  storage: DurableObjectStorage,
  store: R2Bucket,
  marked: Set<string>,
  input: Input,
): Promise<number> => {
  if (input.stored === 0) {
    const parts = await changedDrafts(store, new Map(), input.storage_key);
    const packs =
      parts.length > 0
        ? (await Promise.all(parts.map(async ({ key, draft }) => parsedDraftPart(key, await draft.text())))).flatMap(
            (part) => part.packs,
          )
        : ((await snapshotDraft(store, input.storage_key))?.packs ?? (await failedPackList(store, input)));
    for (const packDigest of packs) marked.add(packDigest);
    return packs.length * PACK_LIST_ENTRY_BYTES;
  }
  const listed = await store.get(packListKey(input.storage_key));
  if (listed === null) {
    if (!held(storage, input)) return 0;
    if ((await store.head(input.storage_key)) !== null) {
      throw new Error(`snapshot ${input.storage_key} is stored but has no pack list to mark`);
    }
    console.error(
      `SnapshotManifestMissing: pack cleanup skipped stored snapshot ${input.storage_key} because object storage has no root or pack list`,
    );
    const index = await indexPacks(store, input.storage_key);
    for (const packDigest of index?.packs ?? []) marked.add(packDigest);
    let read = index?.size ?? 0;
    for (const { key, draft } of await changedDrafts(store, new Map(), input.storage_key)) {
      for (const packDigest of parsedDraftPart(key, await draft.text()).packs) marked.add(packDigest);
      read += draft.size;
    }
    return read;
  }
  for (const packDigest of PackListSchema.parse(JSON.parse(await listed.text()))) marked.add(packDigest);
  return listed.size;
};

const openRequests = (storage: DurableObjectStorage): string[] =>
  durableDb(storage, {})
    .all<{ storage_key: string }>(query`SELECT storage_key FROM snapshot_requests`)
    .map((request) => request.storage_key);

const changedDrafts = async (
  store: R2Bucket,
  etags: Map<string, string>,
  storageKey: string,
): Promise<ChangedDraft[]> => {
  const changed = (await draftPartObjects(store, storageKey)).filter(({ key, etag }) => etags.get(key) !== etag);
  const read = await Promise.all(changed.map(async ({ key }) => ({ storageKey, key, draft: await store.get(key) })));
  return read.flatMap(({ draft, ...part }) => (draft === null ? [] : [{ ...part, draft }]));
};

const markDraft = async (run: Run, changed: ChangedDraft): Promise<void> => {
  for (const packDigest of parsedDraftPart(changed.key, await changed.draft.text()).packs) run.marked.add(packDigest);
  run.draftEtags.set(changed.key, changed.draft.etag);
};

export class PackCleanup {
  private run: Run | null = null;

  async dueAt(storage: DurableObjectStorage): Promise<number | null> {
    return (await storage.get<number | null>(CLEANUP_AT)) ?? null;
  }

  async request(storage: DurableObjectStorage, now: number): Promise<void> {
    if (this.run !== null) {
      this.run.again = true;
      return;
    }
    const requested = await this.dueAt(storage);
    const due = Math.min(requested ?? Infinity, now + CLEANUP_DELAY_MS);
    if (requested !== due) await storage.put(CLEANUP_AT, due);
    const armed = await storage.getAlarm();
    if (armed === null || armed > due) await storage.setAlarm(due);
  }

  async step(ctx: DurableObjectState, store: R2Bucket, tenantId: string, now: number): Promise<void> {
    const run = this.run;
    if (run === null) {
      const found = inputs(ctx.storage);
      this.run = {
        startedAt: now,
        inputs: found,
        known: new Set(found.map((input) => input.snapshot_id)),
        next: 0,
        marked: new Set(),
        after: undefined,
        again: false,
        draftEtags: new Map(),
        unmarkedDrafts: null,
      };
      return;
    }
    if (run.next < run.inputs.length) {
      const last = run.next + MARK_INPUTS;
      for (let read = 0; run.next < Math.min(run.inputs.length, last) && read < MARK_BYTES; run.next += 1) {
        const input = run.inputs[run.next];
        if (input !== undefined) read += await mark(ctx.storage, store, run.marked, input);
      }
      return;
    }
    run.unmarkedDrafts ??= openRequests(ctx.storage);
    if (run.unmarkedDrafts.length > 0) {
      for (let read = 0; read < DRAFT_BYTES; ) {
        const storageKey = run.unmarkedDrafts.pop();
        if (storageKey === undefined) break;
        for (const changed of await changedDrafts(store, run.draftEtags, storageKey)) {
          read += changed.draft.size;
          await markDraft(run, changed);
        }
      }
      return;
    }
    const prefix = `${tenantId}/packs/`;
    const listed = await store.list({ prefix, startAfter: run.after, limit: SWEEP_PAGE });
    const swept = await ctx.blockConcurrencyWhile(async () => {
      for (const input of inputs(ctx.storage)) {
        if (run.known.has(input.snapshot_id)) continue;
        await mark(ctx.storage, store, run.marked, input);
        run.known.add(input.snapshot_id);
      }
      const changed = (
        await Promise.all(openRequests(ctx.storage).map((key) => changedDrafts(store, run.draftEtags, key)))
      ).flat();
      if (changed.reduce((bytes, { draft }) => bytes + draft.size, 0) > LOCKED_DRAFT_BYTES) {
        run.unmarkedDrafts = [...new Set(changed.map(({ storageKey }) => storageKey))];
        return false;
      }
      for (const draft of changed) await markDraft(run, draft);
      const doomed = listed.objects
        .filter((object) => object.uploaded.getTime() < run.startedAt - PACK_GRACE_MS)
        .filter((object) => !run.marked.has(object.key.slice(prefix.length)))
        .map((object) => object.key);
      if (doomed.length > 0) await store.delete(doomed);
      return true;
    });
    if (!swept) return;
    run.unmarkedDrafts = null;
    run.after = listed.objects.at(-1)?.key ?? run.after;
    if (listed.truncated) return;
    this.run = null;
    await ctx.storage.put(CLEANUP_AT, run.again ? now + CLEANUP_DELAY_MS : null);
  }
}
