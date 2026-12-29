import { JudgingFailedSchema, WorkMessageSchema } from "@tumpel/internal";
import { backoff, errorOf } from "../../control-plane/src/backoff.ts";
import { boundedTo } from "../../control-plane/src/bounded-detail.ts";
import { within } from "../../control-plane/src/within.ts";
import {
  type CallEnd,
  type JudgeTurn,
  type OutsideCall,
  type TenantWork,
  taken,
  type Work,
} from "../../control-plane/src/work.ts";
import { type JudgeEnv, verdictsOf } from "./judge.ts";

interface Env extends JudgeEnv {
  TENANT: { getByName(tenantId: string): TenantWork & ReturnType<JudgeEnv["TENANT"]["getByName"]> };
  TRIES: number;
}

const FIRST_RETRY_SECONDS = 5;
const CALL_TIMEOUT_MS = 10_000;
const TENANT_TIMEOUT_MS = 30_000;

const post = async ({ url, headers, body }: OutsideCall): Promise<CallEnd> => {
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const response = await fetch(url, { method: "POST", headers, body, signal }).catch((error: unknown) =>
    signal.aborted ? new Error("no answer within 10 seconds") : errorOf(error),
  );
  if (response instanceof Error) return { kind: "Unanswered", detail: response.message };
  await response.body?.cancel();
  return { kind: "Answered", status: response.status };
};

const judgeTurn = async (env: Env, tenantId: string, work: JudgeTurn, lastTry: boolean): Promise<void> => {
  const { turnId } = work;
  const tenant = env.TENANT.getByName(tenantId);
  try {
    const judgement = await within(TENANT_TIMEOUT_MS, "the tenant", tenant.judgement(work));
    if (judgement.kind === "NothingToDo") return;
    const verdicts = await verdictsOf(env, tenantId, turnId, judgement);
    await within(TENANT_TIMEOUT_MS, "the tenant", tenant.judged({ turnId, verdicts }));
  } catch (error: unknown) {
    if (!lastTry) throw error;
    const detail = boundedTo(JudgingFailedSchema.shape.detail.maxLength, errorOf(error).message);
    await within(TENANT_TIMEOUT_MS, "the tenant", tenant.judgingFailed({ turnId, detail }));
  }
};

const perform = async (env: Env, tenantId: string, workId: string, work: Work, lastTry: boolean): Promise<void> => {
  if (work.type === "JudgeTurn") return judgeTurn(env, tenantId, work, lastTry);
  const tenant = env.TENANT.getByName(tenantId);
  if (work.type === "WakeSubscription") return within(TENANT_TIMEOUT_MS, "the tenant", tenant.wakeSubscription(work));
  if (work.type === "RecordMetrics") return within(TENANT_TIMEOUT_MS, "the tenant", tenant.recordMetrics(work));
  if (work.type !== "CallWebhook" && work.type !== "SendPush")
    return within(
      TENANT_TIMEOUT_MS,
      "the tenant",
      tenant.due(work, workId.slice(workId.lastIndexOf("/") + 1), lastTry),
    );
  const call = await within(TENANT_TIMEOUT_MS, "the tenant", tenant.outsideCall(work));
  if (call.kind === "NothingToDo") return;
  const end = await post(call);
  await within(TENANT_TIMEOUT_MS, "the tenant", tenant.outsideCallEnded({ work, end, lastTry }));
  if (!taken(end)) throw new Error(end.kind === "Answered" ? `the call got HTTP ${end.status}` : end.detail);
};

export default {
  async queue({ messages }, env): Promise<void> {
    for (const message of messages) {
      const { workId, tenantId, work } = WorkMessageSchema.parse(message.body);
      try {
        await perform(env, tenantId, workId, work, message.attempts >= env.TRIES);
        message.ack();
      } catch (error: unknown) {
        console.error(
          `WorkFailed: try ${message.attempts} of ${env.TRIES} of ${work.type} ${workId} of tenant ${tenantId}: ${errorOf(error).message}`,
        );
        message.retry({ delaySeconds: backoff(FIRST_RETRY_SECONDS, message.attempts - 1) });
      }
    }
  },
} satisfies ExportedHandler<Env>;
