import { inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { backoff, errorOf } from "./backoff.ts";
import { durableDb } from "./db/client.ts";
import { snapshotDeletions } from "./db/tenant-schema.ts";
import type { Env } from "./index";
import { type CopyLane, CopyMessageSchema, takeCopyWork } from "./old-transcripts.ts";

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
const DeletionQueueMessageSchema = z.union([
  SnapshotDeletionMessageSchema,
  LegacySessionArchiveMessageSchema,
  CopyMessageSchema,
]);

export const queueSnapshotDeletions = async (
  storage: DurableObjectStorage,
  queue: Queue<SnapshotDeletionMessage>,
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

export const deleteSnapshots = async (batch: MessageBatch, env: Env, copier: CopyLane): Promise<void> => {
  const copies: Promise<void>[] = [];
  for (const message of batch.messages) {
    const body = DeletionQueueMessageSchema.parse(message.body);
    if ("work" in body) {
      copies.push(
        takeCopyWork(env, copier, body, message.attempts).then(
          () => message.ack(),
          (error: unknown) => {
            console.error(
              `CopyFailed: try ${message.attempts} of ${body.work.type} for turn ${body.work.turn?.turnId ?? "to start with"} of tenant ${body.tenantId}: ${errorOf(error).message}`,
            );
            message.retry({ delaySeconds: backoff(5, message.attempts - 1) });
          },
        ),
      );
      continue;
    }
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
  await Promise.all(copies);
};
