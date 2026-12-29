import { type ArbiterEnv, askArbiter, judgedRulingsPrefix, TENANT_MS } from "../../control-plane/src/ask-arbiter.ts";
import { compactorOf } from "../../control-plane/src/compact.ts";
import { judge } from "../../control-plane/src/judges.ts";
import { tenantApi } from "../../control-plane/src/tenant-api.ts";
import { readEnd } from "../../control-plane/src/transcript.ts";
import type { TranscriptStores } from "../../control-plane/src/turn-transcripts.ts";
import { within } from "../../control-plane/src/within.ts";
import type { Judgement, Verdicts } from "../../control-plane/src/work.ts";

export type JudgeEnv = ArbiterEnv & TranscriptStores;

export const verdictsOf = async (
  env: JudgeEnv,
  tenantId: string,
  turnId: string,
  { sessionId, principalId, harness, conditions, asked }: Judgement,
): Promise<Verdicts["verdicts"]> => {
  const tenant = tenantApi(env.TENANT, tenantId);
  const reading = tenant.call("transcriptCursor", { tenantId, sessionId, after: 0, turnId });
  const { cursor } = await within(TENANT_MS, "the tenant", reading);
  if (cursor?.kind !== "Lines") throw new Error(`session ${sessionId} has no transcript of turn ${turnId}`);
  const end = await readEnd(env, { tenantId, sessionId }, compactorOf(harness), {
    turnId,
    lastLineSeq: cursor.lastLineSeq,
  });
  return Promise.all(
    conditions.map((condition) =>
      judge(condition, { asked, ...end }, (arbiterId, question) =>
        askArbiter(env, {
          tenantId,
          principalId,
          origin: { kind: "Turn", sessionId, turnId },
          arbiterId,
          documentPrefix: judgedRulingsPrefix(tenantId, sessionId),
          ...question,
        }),
      ),
    ),
  );
};
