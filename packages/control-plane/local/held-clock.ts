import type { Clock, DueWork } from "../src/work.ts";

type Due = { work: DueWork; dueAt: string };

const held = new Map<string, Map<string, Due>>();

export const heldClock = (tenantId: string): Clock & { takeDue(): Due[] } => {
  const waiting = held.get(tenantId) ?? new Map<string, Due>();
  held.set(tenantId, waiting);
  return {
    schedule: async ({ name, timing, work, dueAt }) => {
      waiting.set(name, { work, dueAt });
      return { tenantId, name, timing, nextAt: dueAt };
    },
    cancel: async ({ name }) => {
      waiting.delete(name);
    },
    takeDue: () => {
      const due = [...waiting].filter(([, { dueAt }]) => Date.parse(dueAt) <= Date.now());
      for (const [name] of due) waiting.delete(name);
      return due.map(([, each]) => each);
    },
  };
};
