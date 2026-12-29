import { and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { DurableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { type PromptText, promptKey, turnPromptKey } from "./prompts.ts";
import { PROMPT_ON_HOST } from "./tenant-line.ts";

const { subscriptionRecords, triggers, turnRecords, turnSteers, wakeSchedules, wakeTriggers } = tenantSchema;
const TEXTS_AT_ONCE = 20;

type TextInRow = { storageKey: string; text: PromptText; turnId?: string; empty: () => { id: string }[] };

export const textsInRows = (db: DurableDb<typeof tenantSchema>, tenantId: string, afterTurnId: string): TextInRow[] => {
  const turns = (): TextInRow[] => {
    const { turnId, prompt, details } = turnRecords;
    return db
      .select({ turnId, prompt, goal: sql<string | null>`json_extract(${details}, '$.goal')` })
      .from(turnRecords)
      .where(
        and(
          gt(turnId, afterTurnId),
          eq(turnRecords.isOpen, 0),
          ne(prompt, ""),
          sql`instr(${prompt}, ${PROMPT_ON_HOST}) != 1`,
        ),
      )
      .orderBy(asc(turnId))
      .limit(TEXTS_AT_ONCE)
      .all()
      .map((turn) => ({
        turnId: turn.turnId,
        storageKey: turnPromptKey(tenantId, turn.turnId),
        text: { prompt: turn.prompt, goal: turn.goal ?? undefined },
        empty: () =>
          db
            .update(turnRecords)
            .set({ prompt: "", details: sql`json_remove(${details}, '$.goal')` })
            .where(eq(turnId, turn.turnId))
            .returning({ id: turnId })
            .all(),
      }));
  };
  const steers = (): TextInRow[] => {
    const { turnId, steerId, prompt } = turnSteers;
    return db
      .select({ turnId, steerId, prompt })
      .from(turnSteers)
      .where(ne(prompt, ""))
      .limit(TEXTS_AT_ONCE)
      .all()
      .map((steer) => ({
        storageKey: promptKey(tenantId, steer.turnId, steer.steerId),
        text: { prompt: steer.prompt },
        empty: () =>
          db
            .update(turnSteers)
            .set({ prompt: "" })
            .where(and(eq(turnId, steer.turnId), eq(steerId, steer.steerId)))
            .returning({ id: steerId })
            .all(),
      }));
  };
  const starts = (): TextInRow[] =>
    db
      .select({ id: triggers.triggerId, prompt: triggers.prompt })
      .from(triggers)
      .where(ne(triggers.prompt, ""))
      .limit(TEXTS_AT_ONCE)
      .all()
      .map(({ id, prompt }) => ({
        storageKey: promptKey(tenantId, id, id),
        text: { prompt },
        empty: () =>
          db
            .update(triggers)
            .set({ prompt: "", promptId: id })
            .where(and(eq(triggers.triggerId, id), inArray(triggers.promptId, ["", id])))
            .returning({ id: triggers.triggerId })
            .all(),
      }));
  const wakes = (table: typeof wakeTriggers | typeof wakeSchedules) => (): TextInRow[] => {
    const prompt = sql<string>`json_extract(${table.details}, '$.prompt')`;
    const promptId = sql<string>`coalesce(json_extract(${table.details}, '$.promptId'), '')`;
    return db
      .select({ id: table.triggerId, prompt })
      .from(table)
      .where(ne(prompt, ""))
      .limit(TEXTS_AT_ONCE)
      .all()
      .map((wake) => ({
        storageKey: promptKey(tenantId, wake.id, wake.id),
        text: { prompt: wake.prompt },
        empty: () =>
          db
            .update(table)
            .set({ details: sql`json_set(${table.details}, '$.prompt', '', '$.promptId', ${wake.id})` })
            .where(and(eq(table.triggerId, wake.id), inArray(promptId, ["", wake.id])))
            .returning({ id: table.triggerId })
            .all(),
      }));
  };
  const plans = (): TextInRow[] => {
    const { subscriptionId, prompt, goal, promptId } = subscriptionRecords;
    return db
      .select({ id: subscriptionId, prompt, goal })
      .from(subscriptionRecords)
      .where(ne(prompt, ""))
      .limit(TEXTS_AT_ONCE)
      .all()
      .map(({ id, ...text }) => ({
        storageKey: promptKey(tenantId, id, id),
        text,
        empty: () =>
          db
            .update(subscriptionRecords)
            .set({ prompt: "", goal: "", promptId: id })
            .where(and(eq(subscriptionId, id), inArray(promptId, ["", id])))
            .returning({ id: subscriptionId })
            .all(),
      }));
  };
  for (const inRows of [turns, steers, starts, wakes(wakeTriggers), wakes(wakeSchedules), plans]) {
    const texts = inRows();
    if (texts.length > 0) return texts;
  }
  return [];
};
