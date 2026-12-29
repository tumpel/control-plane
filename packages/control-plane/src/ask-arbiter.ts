import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
import type { MetricBatchSchema, RulingSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { errorOf } from "./backoff.ts";
import { sha256Hex } from "./crypto.ts";
import { newId } from "./id.ts";
import { askSystemOne, systemOneBaseOf } from "./system-one.ts";
import { type TenantInput, type TenantNamespace, tenantApi } from "./tenant-api.ts";
import { fromStore } from "./turn-transcripts.ts";
import { within } from "./within.ts";

export const TENANT_MS = 30_000;

type Ruling = z.infer<typeof RulingSchema>;
type MetricBatch = z.infer<typeof MetricBatchSchema>;
type SamplePoint = MetricBatch["samples"][number];

type MetricsEnv = {
  TENANT_METRICS: { getByName(tenantId: string): { recordBuiltIn(batch: MetricBatch): Promise<unknown> } };
};

export type ArbiterEnv = MetricsEnv & {
  TENANT: TenantNamespace;
  STORE: Pick<R2Bucket, "put" | "delete">;
  SYSTEM_ONE_BASE: unknown;
  ARBITER_CALL_SECONDS: number;
};

const RULING_INSTRUMENTS: MetricBatch["instruments"] = [
  { metric: "arbiter.ruling.latency", unit: "s", kind: "Sample", description: "How long the provider took to rule" },
  {
    metric: "arbiter.ruling.confidence",
    unit: "1",
    kind: "Sample",
    description: "The confidence of the ruling's pick",
  },
  { metric: "arbiter.ruling.cost", unit: "uUSD", kind: "Sample", description: "What the provider billed for a ruling" },
  { metric: "arbiter.ruling.tokens", unit: "{token}", kind: "Sample", description: "The tokens a ruling used" },
  { metric: "arbiter.ruling.failed", unit: "1", kind: "Sample", description: "A ruling that failed, by reason" },
  {
    metric: "arbiter.ruling.outcome",
    unit: "1",
    kind: "Sample",
    description: "An outcome recorded on a ruling, by verdict and result",
  },
];

export const recordPoints = async (env: MetricsEnv, tenantId: string, samples: SamplePoint[]): Promise<void> => {
  const batch = { instruments: RULING_INSTRUMENTS, samples, turns: [] };
  const sent = env.TENANT_METRICS.getByName(tenantId).recordBuiltIn(batch);
  await within(TENANT_MS, "the metrics store", sent).catch((error: unknown) => {
    console.error(
      `RulingMetricsFailed: the metrics store refused ${samples.map(({ metric }) => metric).join(", ")} for tenant ${tenantId}, and the ruling's answer stands: ${errorOf(error).message}`,
    );
  });
};

type RulingFailure = { detail: string; fix: string };
type AskedArbiter =
  | { kind: "Ruled"; ruling: Ruling }
  | { kind: "NotFound" }
  | ({ kind: "CredentialMissing" | "Declined" | "ProviderFailed" } & RulingFailure);

type ArbiterQuestion = {
  tenantId: string;
  principalId: string;
  origin: TenantInput<"recordRuling">["ruling"]["caller"];
  arbiterId: string;
  question: string;
  state: string;
  choices: Ruling["choices"];
  documentPrefix: string;
};

export const judgedRulingsPrefix = (tenantId: string, sessionId: string): string =>
  `${tenantId}/judged-rulings/${sessionId}/`;

export const askArbiter = async (
  env: ArbiterEnv,
  { tenantId, principalId, origin, arbiterId, question, state, choices, documentPrefix }: ArbiterQuestion,
): Promise<AskedArbiter> => {
  const tenant = tenantApi(env.TENANT, tenantId);
  const { found } = await within(TENANT_MS, "the tenant", tenant.call("arbiterKey", { tenantId, arbiterId }));
  if (found.kind === "NotFound") return found;
  const { arbiter } = found;
  const dimensions = { arbiterId, provider: arbiter.provider, model: arbiter.model, callerKind: origin.kind };
  const failed = async (
    kind: Exclude<AskedArbiter["kind"], "Ruled" | "NotFound">,
    { detail, fix }: RulingFailure,
  ): Promise<AskedArbiter> => {
    const at = new Date().toISOString();
    await recordPoints(env, tenantId, [
      { metric: "arbiter.ruling.failed", at, value: 1, dimensions: { ...dimensions, reason: kind } },
    ]);
    return { kind, detail, fix };
  };
  if (found.kind === "CredentialMissing") {
    return failed("CredentialMissing", {
      detail: `arbiter ${arbiter.name} reads secret set ${found.secretSetName} (${arbiter.secretSetId}), which holds no ApiKey for ${arbiter.provider}`,
      fix: `Write an ApiKey for ${arbiter.provider} into secret set ${found.secretSetName} from the dashboard or the CLI's --stdin${arbiter.provider === "OpenRouter" ? ", or sign in to OpenRouter with that set" : ""}, then ask again`,
    });
  }
  const started = Date.now();
  const answered = await askSystemOne(
    (url, init) => fetch(url, init),
    {
      base: systemOneBaseOf(env)[arbiter.provider],
      provider: arbiter.provider,
      model: arbiter.model,
      key: found.key,
      question,
      state,
      choices,
    },
    env.ARBITER_CALL_SECONDS,
  );
  const now = Date.now();
  if (answered.kind !== "Ruled") return failed(answered.kind, answered);
  const { ruling: answer } = answered;
  const rulingId = newId();
  const document = JSON.stringify({ state, choices, probabilities: answer.probabilities, answer: answer.answer });
  const documentKey = `${documentPrefix}${rulingId}.json`;
  await fromStore(env.STORE.put(documentKey, document));
  const metadata = {
    rulingId,
    arbiterId,
    provider: arbiter.provider,
    model: answer.model,
    caller: origin,
    question,
    pick: answer.pick,
    confidence: answer.confidence,
    inputTokens: answer.inputTokens,
    outputTokens: answer.outputTokens,
    cost: answer.cost,
    latencyMilliseconds: now - started,
    createdAt: now,
  };
  const recording = tenant.call("recordRuling", {
    tenantId,
    ruling: {
      ...metadata,
      principalId,
      arbiterModel: arbiter.model,
      document: {
        key: documentKey,
        digest: await sha256Hex(document),
        size: new TextEncoder().encode(document).byteLength,
      },
    },
  });
  const { recorded } = await within(TENANT_MS, "the tenant", recording);
  const ruling: Ruling = {
    ...metadata,
    tenantId,
    state,
    choices,
    probabilities: answer.probabilities,
    outcome: { kind: "Pending" },
  };
  const at = new Date(now).toISOString();
  const picked = { ...dimensions, pick: ruling.pick };
  await recordPoints(env, tenantId, [
    { metric: "arbiter.ruling.latency", at, value: ruling.latencyMilliseconds / 1000, dimensions: picked },
    { metric: "arbiter.ruling.confidence", at, value: ruling.confidence, dimensions: picked },
    ...(ruling.cost.costBasis === "Billed"
      ? [{ metric: "arbiter.ruling.cost", at, value: ruling.cost.costMicroUsd, dimensions }]
      : []),
    {
      metric: "arbiter.ruling.tokens",
      at,
      value: ruling.inputTokens,
      dimensions: { ...dimensions, tokenKind: "Input" },
    },
    {
      metric: "arbiter.ruling.tokens",
      at,
      value: ruling.outputTokens,
      dimensions: { ...dimensions, tokenKind: "Output" },
    },
  ]);
  if (!recorded) {
    await fromStore(env.STORE.delete(documentKey));
    return { kind: "NotFound" };
  }
  return { kind: "Ruled", ruling };
};
