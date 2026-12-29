import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
import { z } from "zod";
import { within } from "./within.ts";

const PromptTextSchema = z.object({ prompt: z.string(), goal: z.string().optional() });

export type PromptText = z.infer<typeof PromptTextSchema>;
export type Texts = ReadonlyMap<string, PromptText>;
export type Shown = PromptText & { promptFile?: string };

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

export const shownText = (prompt: string, promptFile: string): Shown =>
  prompt === "" ? { prompt: promptFile, promptFile } : { prompt };

export const readPrompt = async (store: R2Bucket, shown: Shown): Promise<void> => {
  const { promptFile } = shown;
  if (promptFile === undefined) return;
  Object.assign(shown, await promptText(store, promptFile, { prompt: "" }));
  delete shown.promptFile;
};
