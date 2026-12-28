import { ConditionUnsureSchema, type ConditionVerdictSchema, type SmartConditionSchema } from "@tumpel/schemas";
import { RE2JS } from "re2js";
import type { z } from "zod";
import { errorOf } from "./backoff.ts";
import { boundedTo } from "./bounded-detail.ts";

export type SmartCondition = z.infer<typeof SmartConditionSchema>;
export type ConditionVerdict = z.infer<typeof ConditionVerdictSchema>;
type Condition<Judge extends SmartCondition["judge"]> = Extract<SmartCondition, { judge: Judge }>;
type Answer = { verdict: "Yes" | "No" } | { verdict: "Unsure"; detail: string };

type Prompt = { prompt: string; goal?: string | undefined };
export type JudgedTurn = { asked: Prompt[][]; transcript: string; lastAnswer: string };
type ArbiterAnswer =
  | { kind: "Ruled"; ruling: { pick: string; probabilities: { key: string; probability: number }[] } }
  | { kind: "NotFound" }
  | { kind: "CredentialMissing" | "Declined" | "ProviderFailed"; detail: string };
export type AskArbiter = (
  arbiterId: string,
  asked: { question: string; state: string; choices: { key: string; description: string }[] },
) => Promise<ArbiterAnswer>;

export const JUDGED_QUESTION = "Does this condition hold at the end of the transcript? ";
const LEAST_PERCENT = 85;
const CHOICES = [
  { key: "Yes", description: "The condition holds" },
  { key: "No", description: "The condition does not hold" },
];

const STATE_CHARS = 100_000;
const ANSWER_CHARS = 20_000;
export const MOST_PATTERN_STEPS = 5_000;
const PROMPTS = [
  "The whole job: it is finished and its goal is met only once all of this is done, also what must wait or is left for later",
  "What only its last turn was asked to do",
];

const asText = ({ prompt, goal }: Prompt): string => (goal === undefined ? prompt : `Goal: ${goal}\n${prompt}`);

export const stateOf = ({ asked, transcript }: Pick<JudgedTurn, "asked" | "transcript">): string => {
  const share = STATE_CHARS / 2 / asked.length;
  const prompts = asked.map((turn, at) => boundedTo(share, `${PROMPTS[at]}:\n${turn.map(asText).join("\n")}`));
  const above = `${prompts.join("\n\n")}\n\nThe end of its transcript:\n`;
  return `${above}${transcript.slice(above.length - STATE_CHARS)}`.toWellFormed();
};

const unsure = (detail: string): Answer => ({
  verdict: "Unsure",
  detail: boundedTo(ConditionUnsureSchema.shape.detail.maxLength, detail),
});

const byArbiter = async (
  { arbiterId, condition }: Condition<"Arbiter">,
  turn: JudgedTurn,
  askArbiter: AskArbiter,
): Promise<Answer> => {
  const question = `${JUDGED_QUESTION}${condition}`;
  const asked = await askArbiter(arbiterId, { question, state: stateOf(turn), choices: CHOICES });
  if (asked.kind === "NotFound") return unsure("The arbiter of this condition was deleted.");
  if (asked.kind !== "Ruled") return unsure(asked.detail);
  const { pick, probabilities } = asked.ruling;
  const picked = probabilities.find(({ key }) => key === pick);
  if (picked === undefined) throw new Error(`the ruling of arbiter ${arbiterId} gives its pick ${pick} no probability`);
  const percent = Math.round(picked.probability * 100);
  if (percent < LEAST_PERCENT)
    return unsure(`The arbiter leaned to ${pick.toLowerCase()}, but it was only ${percent} percent sure.`);
  return { verdict: pick === "Yes" ? "Yes" : "No" };
};

const byRegex = ({ pattern }: Condition<"Regex">, { lastAnswer }: JudgedTurn): Answer => ({
  verdict: RE2JS.compile(pattern).test(lastAnswer.slice(-ANSWER_CHARS)) ? "Yes" : "No",
});

const answerOf = (condition: SmartCondition, turn: JudgedTurn, askArbiter: AskArbiter): Answer | Promise<Answer> => {
  switch (condition.judge) {
    case "Arbiter":
      return byArbiter(condition, turn, askArbiter);
    case "Regex":
      return byRegex(condition, turn);
  }
};

export const judge = async (
  condition: SmartCondition,
  turn: Promise<JudgedTurn>,
  askArbiter: AskArbiter,
): Promise<ConditionVerdict> => {
  const answer = await turn
    .then((read) => answerOf(condition, read, askArbiter))
    .catch((error: unknown) => unsure(errorOf(error).message));
  return { ...answer, condition };
};

export const unjudged = (conditions: readonly SmartCondition[], detail: string): ConditionVerdict[] =>
  conditions.map((condition) => ({ ...unsure(detail), condition }));

export const patternSteps = (pattern: string): { steps: number } | { fault: string } => {
  try {
    return { steps: RE2JS.compile(pattern).programSize() };
  } catch (error) {
    return { fault: errorOf(error).message };
  }
};
