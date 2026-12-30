import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
import { readPrompt, type Shown } from "./prompts.ts";
import type { TenantOperation, TenantResult } from "./tenant-api.ts";

type Answer = {
  kind?: string;
  started?: Answer;
  session?: { lastTurn: Shown };
  turn?: Shown;
  subscription?: Shown;
  trigger?: Shown;
};
type Held = Shown | null | undefined;

const heldBy = ({ started, session, turn, subscription, trigger }: Answer): Held[] => [
  ...(started === undefined ? [] : heldBy(started)),
  session?.lastTurn,
  turn,
  subscription,
  trigger,
];

const PROMPTS_OF: { [O in TenantOperation]?: (result: TenantResult<O>) => Held[] } = {
  listConfigResources: ({ triggers }) => triggers,
  applyConfig: ({ applied }) => (applied.kind === "Applied" ? applied.projectedTriggers : []),
  startSession: ({ started }) => heldBy(started),
  startSessionFromIssue: ({ started }) => heldBy(started),
  sendTurn: ({ sent }) => heldBy(sent),
  stopSession: ({ stopped }) => heldBy(stopped),
  cancelTurn: ({ cancelled }) => heldBy(cancelled),
  archiveSession: ({ archived }) => heldBy(archived),
  archiveBulkSessions: ({ results }) => results.flatMap(({ archived }) => heldBy(archived)),
  createSubscription: ({ created }) => heldBy(created),
  getSubscription: ({ subscription }) => [subscription],
  pauseSubscription: ({ paused }) => heldBy(paused),
  resumeSubscription: ({ resumed }) => heldBy(resumed),
  completeSubscription: ({ completed }) => heldBy(completed),
  reportSubscription: ({ reported }) => heldBy(reported),
  createTrigger: ({ created }) => heldBy(created),
  getTrigger: ({ trigger }) => [trigger],
  pauseTrigger: ({ trigger }) => [trigger],
  resumeTrigger: ({ trigger }) => [trigger],
  updateTrigger: ({ updated }) => heldBy(updated),
  triggerFired: ({ fired }) => heldBy(fired),
  setBulkSessionTags: ({ results }) => results.flatMap(({ tagged }) => heldBy(tagged)),
  setSessionTitle: ({ titled }) => heldBy(titled),
  patchSession: ({ patched }) => heldBy(patched),
  patchSessionTags: ({ tagged }) => heldBy(tagged),
  getSession: ({ session }) => [session?.lastTurn],
  getBulkSessions: ({ sessions }) => sessions.map(({ lastTurn }) => lastTurn),
  getTurn: ({ turn }) => [turn],
};

export const readPrompts = async (store: R2Bucket, operation: string, result: unknown): Promise<void> => {
  const promptsOf = PROMPTS_OF[operation as TenantOperation] as ((result: unknown) => Held[]) | undefined;
  const held = promptsOf?.(result) ?? [];
  await Promise.all(held.map(async (shown) => shown && readPrompt(store, shown)));
};
