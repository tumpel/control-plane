import type { ScheduleWhenSchema } from "@tumpel/schemas";
import { CronExpressionParser } from "cron-parser";
import type { z } from "zod";

export type ScheduleWhen = z.infer<typeof ScheduleWhenSchema>;

export const nextScheduleDue = (when: ScheduleWhen, now: number): string => {
  if (when.kind === "At") return new Date(Math.max(Date.parse(when.at), now)).toISOString();
  return CronExpressionParser.parse(when.expression, { currentDate: new Date(now), tz: when.timeZone })
    .next()
    .toDate()
    .toISOString();
};
