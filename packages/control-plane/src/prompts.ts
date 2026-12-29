import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
import { z } from "zod";
import { within } from "./within.ts";

const PromptTextSchema = z.object({ prompt: z.string(), goal: z.string().optional() });

export type PromptText = z.infer<typeof PromptTextSchema>;
export type StoredPrompt = PromptText & { promptId: string };
export type Texts = ReadonlyMap<string, PromptText & { lastEventId?: number }>;

const CALL_MS = 10_000;

export const PROMPT_IN_FILE = "This prompt is in its file";

export const turnPromptKey = (tenantId: string, turnId: string): string => `${tenantId}/prompts/${turnId}.json`;

export const promptKey = (tenantId: string, ownerId: string, promptId: string): string =>
  `${tenantId}/prompts/${ownerId}/${promptId}.json`;

export const promptText = async (store: R2Bucket, storageKey: string, column: PromptText): Promise<PromptText> => {
  if (column.prompt !== "") return column;
  const read = store.get(storageKey).then((object) => object?.text());
  const text = await within(CALL_MS, "the prompt store", read);
  if (text === undefined) throw new Error(`prompt file ${storageKey} is missing from the store`);
  return PromptTextSchema.parse(JSON.parse(text));
};

export const putPrompt = async (
  store: R2Bucket,
  storageKey: string,
  { prompt, goal }: PromptText,
): Promise<Partial<PromptText>> => {
  await within(CALL_MS, "the prompt store", store.put(storageKey, JSON.stringify({ prompt, goal })));
  return { prompt: "", goal: undefined };
};

export type Unread = {
  prompt: string;
  turnId?: string;
  triggerId?: string;
  subscriptionId?: string;
  promptId?: string;
};

export const unreadIn = (answer: unknown): Unread[] => {
  if (typeof answer !== "object" || answer === null) return [];
  const { prompt } = answer as Unread;
  const unread = prompt === "" || prompt === PROMPT_IN_FILE ? [answer as Unread] : [];
  return [...unread, ...Object.values(answer).flatMap(unreadIn)];
};
