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

const LegacySessionArchiveMessageSchema = z.object({
  tenantId: z.string(),
  sessionId: z.string(),
  stoppedEventId: z.int().positive(),
});
const DeletionQueueMessageSchema = z.union([SnapshotDeletionMessageSchema, LegacySessionArchiveMessageSchema]);

export const queueSnapshotDeletions = async (
  storage: DurableObjectStorage,
  queue: Queue<SnapshotDeletionMessage>,
  tenantId: string,
  now: number,
): Promise<void> => {
  const db = durableDb(storage, {});
  for (;;) {
    const keys = db
      .select({ storageKey: snapshotDeletions.storageKey })
      .from(snapshotDeletions)
      .where(lte(snapshotDeletions.retryAt, now))
      .orderBy(snapshotDeletions.retryAt, snapshotDeletions.storageKey)
      .limit(QUEUE_BATCH_LIMIT)
      .all()
      .map(({ storageKey }) => storageKey);
    if (keys.length === 0) return;
    await queue.sendBatch(keys.map((storageKey) => ({ body: { tenantId, storageKey } })));
    db.delete(snapshotDeletions).where(inArray(snapshotDeletions.storageKey, keys)).run();
  }
};

export const deleteSnapshots = async (batch: MessageBatch, env: Env): Promise<void> => {
  for (const message of batch.messages) {
    const body = DeletionQueueMessageSchema.parse(message.body);
    if (!("storageKey" in body)) {
      message.ack();
      continue;
    }
    await env.TENANT.getByName(body.tenantId)
      .deleteSnapshot(body)
      .then(
        () => message.ack(),
        (error: unknown) => {
          console.error(
            `deleting snapshot ${body.storageKey} failed on attempt ${message.attempts}, retrying: ${errorOf(error).message}`,
          );
          message.retry({ delaySeconds: backoff(60, message.attempts - 1) });
        },
      );
  }
};
