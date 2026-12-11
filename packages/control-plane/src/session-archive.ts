import { z } from "zod";
import { errorOf } from "./backoff.ts";
import type { Env } from "./index";

const QUEUE_BATCH_LIMIT = 100;

export const SessionArchiveMessageSchema = z.object({
  tenantId: z.string(),
  sessionId: z.string(),
  stoppedEventId: z.int().positive(),
});
export type SessionArchiveMessage = z.infer<typeof SessionArchiveMessageSchema>;

export const sendArchives = async (
  queue: Queue<SessionArchiveMessage>,
  bodies: SessionArchiveMessage[],
  delaySeconds: number,
): Promise<void> => {
  for (let at = 0; at < bodies.length; at += QUEUE_BATCH_LIMIT) {
    const messages = bodies.slice(at, at + QUEUE_BATCH_LIMIT).map((body) => ({ body }));
    await queue.sendBatch(messages, { delaySeconds });
  }
};

export const archiveStopped = async (batch: MessageBatch, env: Env): Promise<void> => {
  for (const message of batch.messages) {
    const body = SessionArchiveMessageSchema.parse(message.body);
    await env.TENANT.getByName(body.tenantId)
      .archiveStopped(body)
      .then(
        () => message.ack(),
        (error: unknown) => {
          console.error(
            `archiving stopped session ${body.sessionId} failed on attempt ${message.attempts}, retrying: ${errorOf(error).message}`,
          );
          message.retry({ delaySeconds: 60 * 2 ** (message.attempts - 1) });
        },
      );
  }
};
