import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
import { z } from "zod";
import type { DeliveredEvent } from "./tenant-records.ts";
import { within } from "./within.ts";

const PromptTextSchema = z.object({ prompt: z.string(), goal: z.string().optional() });

export type PromptText = z.infer<typeof PromptTextSchema>;
export type StoredPrompt = PromptText & { promptId: string };
type NoDelivery = { lastEventId?: undefined };
type WrittenDelivery = { lastEventId: number; events: DeliveredEvent[] };
export type WrittenText = PromptText & (NoDelivery | WrittenDelivery);
export type Texts = ReadonlyMap<string, WrittenText>;
export type Shown = PromptText & { promptFile?: string };

export const PromptMoveSchema = z.object({
  workId: z.string(),
  tenantId: z.string(),
  work: z.object({ afterTurnId: z.string() }),
});
export type PromptMove = z.infer<typeof PromptMoveSchema>;
export type MovePrompts = PromptMove["work"];

const CALL_MS = 10_000;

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

export const storePrompt = async (store: R2Bucket, storageKey: string, text: PromptText): Promise<void> => {
  await putPrompt(store, storageKey, text);
  const { prompt, goal } = await promptText(store, storageKey, { prompt: "" });
  if (prompt !== text.prompt || goal !== text.goal)
    throw new Error(`prompt file ${storageKey} does not read back as its row`);
};

export const shownText = (prompt: string, promptFile: string): Shown =>
  prompt === "" ? { prompt: promptFile, promptFile } : { prompt };

export const readPrompt = async (store: R2Bucket, shown: Shown): Promise<void> => {
  const { promptFile } = shown;
  if (promptFile === undefined) return;
  Object.assign(shown, await promptText(store, promptFile, { prompt: "" }));
  delete shown.promptFile;
};
