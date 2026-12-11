import { and, eq, inArray, lt, lte } from "drizzle-orm";
import { z } from "zod";
import { errorOf } from "./backoff.ts";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import type { Env } from "./index";

const QUEUE_BATCH_LIMIT = 100;
const MAX_SEND_ATTEMPTS = 10;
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

export const sendDeletions = async (
  queue: Queue<SnapshotDeletionMessage>,
  bodies: SnapshotDeletionMessage[],
): Promise<void> => {
  for (let at = 0; at < bodies.length; at += QUEUE_BATCH_LIMIT) {
    const messages = bodies.slice(at, at + QUEUE_BATCH_LIMIT).map((body) => ({ body }));
    await queue.sendBatch(messages);
  }
};

export const queueSnapshotDeletions = async (
  storage: DurableObjectStorage,
  queue: Queue<SnapshotDeletionMessage>,
  tenantId: string,
  now: number,
): Promise<void> => {
  const db = durableDb(storage, tenantSchema);
  const deletions = tenantSchema.snapshotDeletions;
  const pending = db
    .select({ storageKey: deletions.storageKey, attempts: deletions.attempts })
    .from(deletions)
    .where(and(lte(deletions.retryAt, now), lt(deletions.attempts, MAX_SEND_ATTEMPTS)))
    .orderBy(deletions.retryAt, deletions.storageKey)
    .limit(QUEUE_BATCH_LIMIT)
    .all();
  if (pending.length === 0) return;
  try {
    await sendDeletions(
      queue,
      pending.map(({ storageKey }) => ({ tenantId, storageKey })),
    );
  } catch (error) {
    storage.transactionSync(() => {
      for (const { storageKey, attempts } of pending) {
        db.update(deletions)
          .set({ attempts: attempts + 1, retryAt: now + RETRY_BASE_MS * 2 ** attempts })
          .where(
            and(
              eq(deletions.storageKey, storageKey),
              lte(deletions.retryAt, now),
              lt(deletions.attempts, MAX_SEND_ATTEMPTS),
            ),
          )
          .run();
      }
    });
    if (pending.some(({ attempts }) => attempts + 1 === MAX_SEND_ATTEMPTS)) {
      throw new Error(`queueing snapshot deletions for tenant ${tenantId} failed after ${MAX_SEND_ATTEMPTS} attempts`, {
        cause: error,
      });
    }
    return;
  }
  const keys = pending.map(({ storageKey }) => storageKey);
  storage.transactionSync(() => {
    db.delete(deletions).where(inArray(deletions.storageKey, keys)).run();
  });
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
