import { and, eq, inArray, lt, lte } from "drizzle-orm";
import { z } from "zod";
import { errorOf } from "./backoff.ts";
import { durableDb } from "./db/client.ts";
import { snapshotDeletions } from "./db/tenant-schema.ts";
import type { Env } from "./index";
import { MAX_DELETION_SEND_ATTEMPTS } from "./tenant-alarm.ts";

const QUEUE_BATCH_LIMIT = 100;
const RETRY_BASE_MS = 60_000;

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
): Promise<boolean> => {
  const db = durableDb(storage, {});
  const pending = db
    .select({ storageKey: snapshotDeletions.storageKey, attempts: snapshotDeletions.attempts })
    .from(snapshotDeletions)
    .where(and(lte(snapshotDeletions.retryAt, now), lt(snapshotDeletions.attempts, MAX_DELETION_SEND_ATTEMPTS)))
    .orderBy(snapshotDeletions.retryAt, snapshotDeletions.storageKey)
    .limit(QUEUE_BATCH_LIMIT)
    .all();
  if (pending.length === 0) return false;
  const messages = pending.map(({ storageKey }) => ({ body: { tenantId, storageKey } }));
  const sent = await queue.sendBatch(messages).then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (!sent.ok) {
    storage.transactionSync(() => {
      for (const { storageKey, attempts } of pending) {
        db.update(snapshotDeletions)
          .set({ attempts: attempts + 1, retryAt: now + RETRY_BASE_MS * 2 ** attempts })
          .where(
            and(
              eq(snapshotDeletions.storageKey, storageKey),
              lte(snapshotDeletions.retryAt, now),
              lt(snapshotDeletions.attempts, MAX_DELETION_SEND_ATTEMPTS),
            ),
          )
          .run();
      }
    });
    if (pending.some(({ attempts }) => attempts + 1 === MAX_DELETION_SEND_ATTEMPTS)) {
      throw new Error(
        `queueing snapshot deletions for tenant ${tenantId} failed after ${MAX_DELETION_SEND_ATTEMPTS} attempts`,
        { cause: sent.error },
      );
    }
    return true;
  }
  const keys = pending.map(({ storageKey }) => storageKey);
  storage.transactionSync(() => {
    db.delete(snapshotDeletions).where(inArray(snapshotDeletions.storageKey, keys)).run();
  });
  return true;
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
          message.retry({ delaySeconds: 60 * 2 ** (message.attempts - 1) });
        },
      );
  }
};
