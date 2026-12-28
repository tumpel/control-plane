import {
  type ArbiterChoiceSchema,
  ArbiterProviderSchema,
  type ChoiceProbabilitySchema,
  type RulingCostSchema,
  RulingSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { type Fetch, parseJson } from "./github.ts";
import { withTimeout } from "./http.ts";
import { errorText } from "./openrouter-oauth.ts";

export type ArbiterProvider = z.infer<typeof ArbiterProviderSchema>;
type ArbiterChoice = z.infer<typeof ArbiterChoiceSchema>;
type ChoiceProbability = z.infer<typeof ChoiceProbabilitySchema>;
type RulingCost = z.infer<typeof RulingCostSchema>;

const SystemOneBaseSchema = z.record(ArbiterProviderSchema, z.url());

export const systemOneBaseOf = (env: { SYSTEM_ONE_BASE: unknown }): Record<ArbiterProvider, string> => {
  const parsed = SystemOneBaseSchema.safeParse(env.SYSTEM_ONE_BASE);
  if (parsed.success) return parsed.data;
  throw new Error(
    `SYSTEM_ONE_BASE does not map every arbiter provider to a URL: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "SYSTEM_ONE_BASE"}: ${issue.message}`).join("; ")}; fix the vars in wrangler.jsonc`,
  );
};

const QUESTION = "ruling";
const MICRO_USD_PER_CREDIT = 1_000_000;

const ProbabilitySchema = z.number().min(0).max(1);

const AnswerSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("choice"),
    choice: z.string().min(1),
    confidence: ProbabilitySchema,
    probabilities: z.record(z.string(), ProbabilitySchema),
  }),
  z.object({ type: z.literal("refusal") }),
]);

const SystemOneResponseSchema = z.object({
  id: z.string().optional(),
  model: RulingSchema.shape.model,
  provider: z.string().optional(),
  answers: z.object({ [QUESTION]: AnswerSchema }),
  annotations: z
    .array(z.object({ type: z.literal("url_citation"), url_citation: z.object({ url: z.string() }) }))
    .optional(),
  usage: z.object({
    input_tokens: z.int().min(0),
    output_tokens: z.int().min(0),
    cost: z.number().min(0).optional(),
  }),
});

export type SystemOneCall = {
  base: string;
  provider: ArbiterProvider;
  model: string;
  key: string;
  question: string;
  state: string;
  choices: ArbiterChoice[];
};

export type SystemOneRuling = {
  model: string;
  pick: string;
  confidence: number;
  probabilities: ChoiceProbability[];
  inputTokens: number;
  outputTokens: number;
  cost: RulingCost;
  answer: unknown;
};

export type SystemOneResult =
  | { kind: "Ruled"; ruling: SystemOneRuling }
  | { kind: "Declined"; detail: string; fix: string }
  | { kind: "ProviderFailed"; detail: string; fix: string };

const failed = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

const unanswered = (error: Error, timeoutSeconds: number, detail: string): string =>
  error.name === "TimeoutError"
    ? `The arbiter gave no answer within ${timeoutSeconds} seconds.`
    : `${detail}: ${error.message}`;

const REDACTED = "[the arbiter's key]";

export const askSystemOne = async (
  fetcher: Fetch,
  call: SystemOneCall,
  timeoutSeconds: number,
): Promise<SystemOneResult> => {
  const result = await withTimeout(timeoutSeconds * 1000, (signal) => ask(fetcher, call, timeoutSeconds, signal));
  if (result.kind === "Ruled") return result;
  const redact = (text: string): string => text.replaceAll(call.key, REDACTED);
  return { ...result, detail: redact(result.detail), fix: redact(result.fix) };
};

const ask = async (
  fetcher: Fetch,
  call: SystemOneCall,
  timeoutSeconds: number,
  signal: AbortSignal,
): Promise<SystemOneResult> => {
  const url = `${call.base}/v1/systemone`;
  const asked = `${call.provider} model ${call.model}`;
  const response = await fetcher(url, {
    method: "POST",
    headers: { authorization: `Bearer ${call.key}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      model: call.model,
      state: call.state,
      questions: {
        [QUESTION]: {
          type: "choice",
          instructions: call.question,
          criteria: Object.fromEntries(call.choices.map((choice) => [choice.key, choice.description])),
        },
      },
    }),
    redirect: "manual",
    signal,
  }).catch(failed);
  if (response instanceof Error) {
    return {
      kind: "ProviderFailed",
      detail: unanswered(response, timeoutSeconds, `${asked} did not answer POST ${url} within ${timeoutSeconds} s`),
      fix: `ask again once ${call.provider} answers; arbiterCallSeconds in TUMPEL_SETTINGS bounds the call`,
    };
  }
  const text = await response.text().catch(failed);
  if (text instanceof Error) {
    return {
      kind: "ProviderFailed",
      detail: unanswered(
        text,
        timeoutSeconds,
        `${asked} answered POST ${url} with ${response.status} but its body did not arrive within ${timeoutSeconds} s`,
      ),
      fix: `ask again once ${call.provider} answers; arbiterCallSeconds in TUMPEL_SETTINGS bounds the call`,
    };
  }
  if (response.status >= 300 && response.status < 400) {
    return {
      kind: "ProviderFailed",
      detail: `${asked} answered POST ${url} with redirect ${response.status} to ${response.headers.get("location") ?? "no location"}, which the control plane does not follow`,
      fix: `check that ${call.provider} still serves System One at ${url}, then ask again`,
    };
  }
  if (response.status === 402) {
    return {
      kind: "ProviderFailed",
      detail: `${asked} answered 402: ${errorText(text)}`,
      fix: `add credits to the ${call.provider} account that owns the arbiter's key, then ask again`,
    };
  }
  if (!response.ok) {
    return {
      kind: "ProviderFailed",
      detail: `${asked} answered ${response.status}: ${errorText(text)}`,
      fix: `fix what ${call.provider}'s message names, such as the arbiter's model, its key or the choices, then ask again`,
    };
  }
  const json = parseJson(text);
  const parsed = SystemOneResponseSchema.safeParse(json);
  if (!parsed.success) {
    return {
      kind: "ProviderFailed",
      detail: `${asked} answered with no valid System One choice answer: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")}`,
      fix: `check that ${call.model} is a System One decision model at ${call.provider}, then ask again`,
    };
  }
  const { model, answers, usage } = parsed.data;
  const answer = answers[QUESTION];
  if (answer.type === "refusal") {
    return {
      kind: "Declined",
      detail: `${call.provider} model ${model} declined to answer the question`,
      fix: "reword the question or the state, or decide without the arbiter",
    };
  }
  const keys = new Set(call.choices.map((choice) => choice.key));
  const probabilities = Object.entries(answer.probabilities).map(([key, probability]) => ({ key, probability }));
  const outside = [answer.choice, ...probabilities.map((entry) => entry.key)].filter((key) => !keys.has(key));
  if (outside.length > 0) {
    return {
      kind: "ProviderFailed",
      detail: `${call.provider} model ${model} answered with ${outside.map((key) => JSON.stringify(key)).join(", ")}, outside the keys sent: ${[...keys].join(", ")}`,
      fix: `ask again, or pick another model for the arbiter if ${call.model} keeps answering outside the choices`,
    };
  }
  const unscored = [...keys].filter((key) => !Object.hasOwn(answer.probabilities, key));
  if (unscored.length > 0) {
    return {
      kind: "ProviderFailed",
      detail: `${call.provider} model ${model} answered with no probability for ${unscored.map((key) => JSON.stringify(key)).join(", ")}`,
      fix: `ask again, or pick another model for the arbiter if ${call.model} keeps leaving choices unscored`,
    };
  }
  return {
    kind: "Ruled",
    ruling: {
      model,
      pick: answer.choice,
      confidence: answer.confidence,
      probabilities,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cost:
        usage.cost === undefined
          ? { costBasis: "NotReported" }
          : { costBasis: "Billed", costMicroUsd: Math.round(usage.cost * MICRO_USD_PER_CREDIT) },
      answer: json,
    },
  };
};
