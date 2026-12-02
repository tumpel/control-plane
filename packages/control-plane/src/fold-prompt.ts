export type PromptFragment = { turnId: string; source: string; prompt: string; goal: string | null };

export type FoldedPrompt = { prompt: string; folded: PromptFragment[] };

const FRAGMENT_RULE = "\n\n---\n\n";

const section = (fragment: PromptFragment): string =>
  [
    `Prompt from ${fragment.source}, turn ${fragment.turnId}:`,
    fragment.prompt,
    ...(fragment.goal === null ? [] : [`Goal of this prompt: ${fragment.goal}`]),
  ].join("\n");

export const foldPrompts = (
  head: PromptFragment,
  queued: PromptFragment[],
  finish: (prompt: string) => string,
  limit: number,
): FoldedPrompt => {
  let result: FoldedPrompt = { prompt: finish(head.prompt), folded: [] };
  for (const fragment of queued) {
    const folded = [...result.folded, fragment];
    const prompt = finish([{ ...head, goal: null }, ...folded].map(section).join(FRAGMENT_RULE));
    if (prompt.length > limit) return result;
    result = { prompt, folded };
  }
  return result;
};
