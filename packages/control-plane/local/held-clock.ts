import type { Clock, DueWork } from "../src/work.ts";

type Due = { work: DueWork; dueAt: string };

const held = new Map<string, Map<string, Due>>();

export const heldClock = (
  tenantId: string,
): Clock & { ringDue(take: (work: DueWork, dueAt: string) => Promise<void>): Promise<void> } => {
  const waiting = held.get(tenantId) ?? new Map<string, Due>();
  held.set(tenantId, waiting);
  return {
    schedule: async ({ name, timing, work, dueAt }) => {
      waiting.set(name, { work: work as DueWork, dueAt });
      return { tenantId, name, timing, nextAt: dueAt };
    },
    cancel: async ({ name }) => {
      waiting.delete(name);
    },
    ringDue: async (take) => {
      for (const [name, due] of [...waiting].filter(([, { dueAt }]) => Date.parse(dueAt) <= Date.now())) {
        await take(due.work, due.dueAt);
        if (waiting.get(name) === due) waiting.delete(name);
      }
    },
  };
};
