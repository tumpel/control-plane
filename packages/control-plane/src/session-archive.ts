import { inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { backoff, errorOf } from "./backoff.ts";
import { durableDb } from "./db/client.ts";
import { snapshotDeletions } from "./db/tenant-schema.ts";
import type { Env } from "./index";

const QUEUE_BATCH_LIMIT = 100;

export const SnapshotDeletionMessageSchema = z.object({
  tenantId: z.string(),
  storageKey: z.string(),
});
export type SnapshotDeletionMessage = z.infer<typeof SnapshotDeletionMessageSchema>;

const PromptMoveSchema = z.object({ tenantId: z.string(), afterTurnId: z.string() });
export type PromptMove = z.infer<typeof PromptMoveSchema>;

const ArchiveMessageSchema = z.union([SnapshotDeletionMessageSchema, PromptMoveSchema]);
export type ArchiveMessage = z.infer<typeof ArchiveMessageSchema>;

const movePrompts = async (env: Env, { tenantId, afterTurnId }: PromptMove): Promise<void> => {
  const next = await env.TENANT.getByName(tenantId).movePrompts(afterTurnId);
  if (next !== null) await env.SESSION_ARCHIVE.send({ tenantId, afterTurnId: next });
};

export const queueSnapshotDeletions = async (
  storage: DurableObjectStorage,
  queue: Queue<ArchiveMessage>,
  tenantId: string,
  now: number,
  dueBy = now,
): Promise<void> => {
  const db = durableDb(storage, {});
  for (;;) {
    const deletions = db
      .select({ storageKey: snapshotDeletions.storageKey, retryAt: snapshotDeletions.retryAt })
      .from(snapshotDeletions)
      .where(lte(snapshotDeletions.retryAt, dueBy))
      .orderBy(snapshotDeletions.retryAt, snapshotDeletions.storageKey)
      .limit(QUEUE_BATCH_LIMIT)
      .all();
    if (deletions.length === 0) return;
    await queue.sendBatch(
      deletions.map(({ storageKey, retryAt }) => ({
        body: { tenantId, storageKey },
        delaySeconds: Math.max(0, Math.ceil((retryAt - now) / 1000)),
      })),
    );
    const keys = deletions.map(({ storageKey }) => storageKey);
    db.delete(snapshotDeletions).where(inArray(snapshotDeletions.storageKey, keys)).run();
  }
};

export const takeArchiveWork = async (batch: MessageBatch, env: Env): Promise<void> => {
  for (const message of batch.messages) {
    const work = ArchiveMessageSchema.parse(message.body);
    const isDeletion = "storageKey" in work;
    const does = isDeletion ? `deleting snapshot ${work.storageKey}` : `moving the prompts of tenant ${work.tenantId}`;
    await (isDeletion ? env.TENANT.getByName(work.tenantId).deleteSnapshot(work) : movePrompts(env, work)).then(
      () => message.ack(),
      (error: unknown) => {
        console.error(`${does} failed on attempt ${message.attempts}, retrying: ${errorOf(error).message}`);
        message.retry({ delaySeconds: backoff(60, message.attempts - 1) });
      },
    );
  }
};
