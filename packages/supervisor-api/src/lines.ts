import { waitUntil } from "cloudflare:workers";
import { LineBatchSchema } from "@tumpel/internal";
import type { components } from "@tumpel/supervisor-api/paths";
import { z } from "zod";
import { type EventLines, storeLines, tellFollowers, transcriptOf } from "../../control-plane/src/turn-transcripts.ts";
import type { SignedHost } from "./sign-in.ts";

export interface LinesEnv {
  DB: D1Database;
  STORE: R2Bucket;
  EVENTS: { getByName(tenantId: string): EventLines };
}

const TurnLinesSchema: z.ZodType<components["schemas"]["Tumpel.Channel.TurnLines"]> = LineBatchSchema.pick({
  turnId: true,
  firstLineSeq: true,
  lines: true,
}).extend({
  type: z.literal("TurnLines"),
});

export const storeTurnLines = async (
  env: LinesEnv,
  { hostId, tenantId }: SignedHost,
  body: unknown,
): Promise<object | string | null> => {
  const message = TurnLinesSchema.safeParse(body);
  if (!message.success) return null;
  const { turnId, firstLineSeq, lines } = message.data;
  const row = await transcriptOf(env.DB, turnId);
  if (row === undefined) return null;
  const isOffered = row.hostId === hostId && row.tenantId === tenantId;
  const stored = isOffered ? await storeLines(env, row, { firstLineSeq, texts: lines, now: Date.now() }) : null;
  if (stored === null || stored.kind === "Closed")
    return `host ${hostId} sent TurnLines for turn ${turnId}, which is not offered to it`;
  if (stored.kind === "Gap")
    return `the lines of turn ${turnId} from lineSeq ${firstLineSeq} do not follow on line ${row.lastLineSeq}, the last one stored`;
  if (stored.kind === "Stored") waitUntil(tellFollowers(env.EVENTS.getByName(tenantId), row.harness, stored.read));
  return { type: "MessageStored" };
};
