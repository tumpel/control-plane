export type PromptFragment = { turnId: string; source: string; prompt: string; goal: string | null };

export type FoldCandidate = { fragment: PromptFragment; accept: () => void };

const FRAGMENT_RULE = "\n\n---\n\n";

export const withGoal = ({ prompt, goal }: PromptFragment): string =>
  goal === null ? prompt : `${prompt}\nGoal of this prompt: ${goal}`;

const section = (fragment: PromptFragment): string =>
  `Prompt from ${fragment.source}, turn ${fragment.turnId}:\n${withGoal(fragment)}`;

export const foldPrompts = (
  head: PromptFragment,
  next: () => FoldCandidate | null,
  finish: (prompt: string) => string,
  limit: number,
): string => {
  const room = limit - finish("").length;
  let body: string | null = null;
  for (let candidate = next(); candidate !== null; candidate = next()) {
    const longer: string = `${body ?? section({ ...head, goal: null })}${FRAGMENT_RULE}${section(candidate.fragment)}`;
    if (longer.length > room) break;
    candidate.accept();
    body = longer;
  }
  return finish(body ?? head.prompt);
};
