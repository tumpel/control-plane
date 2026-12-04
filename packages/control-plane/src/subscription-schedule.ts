import type { SubscriptionScheduleSchema } from "@tumpel/schemas";
import { Cron } from "croner";
import type { z } from "zod";

export type Schedule = z.infer<typeof SubscriptionScheduleSchema>;

const cronOf = (schedule: Schedule): Cron =>
  new Cron(schedule.cron, { timezone: schedule.timeZone, mode: "5-part", paused: true });

export const tickAfter = (schedule: Schedule, after: number, expiresAt: string): number | null => {
  const next = cronOf(schedule).nextRun(new Date(after))?.getTime();
  if (next === undefined || next >= Date.parse(expiresAt)) return null;
  return next;
};

export const scheduleRefusal = (schedule: Schedule): string | null => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: schedule.timeZone });
  } catch {
    return `time zone ${schedule.timeZone} is not an IANA time zone the control plane knows`;
  }
  try {
    cronOf(schedule);
  } catch (error) {
    return `cron ${schedule.cron} has a value out of range: ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
};
