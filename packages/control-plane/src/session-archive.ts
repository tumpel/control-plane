import { z } from "zod";
import { errorOf } from "./backoff.ts";
import type { Env } from "./index";

const QUEUE_BATCH_LIMIT = 100;

export const SnapshotDeletionMessageSchema = z.object({
  tenantId: z.string(),
  storageKey: z.string(),
});
export type SnapshotDeletionMessage = z.infer<typeof SnapshotDeletionMessageSchema>;

export const sendDeletions = async (
  queue: Queue<SnapshotDeletionMessage>,
  bodies: SnapshotDeletionMessage[],
): Promise<void> => {
  for (let at = 0; at < bodies.length; at += QUEUE_BATCH_LIMIT) {
    const messages = bodies.slice(at, at + QUEUE_BATCH_LIMIT).map((body) => ({ body }));
    await queue.sendBatch(messages);
  }
};

export const deleteSnapshots = async (batch: MessageBatch, env: Env): Promise<void> => {
  for (const message of batch.messages) {
    const body = SnapshotDeletionMessageSchema.parse(message.body);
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
