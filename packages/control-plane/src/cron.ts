import type { CronScheduleSchema } from "@tumpel/schemas";
import { CronExpressionParser } from "cron-parser";
import type { z } from "zod";

export const nextCronMoment = ({ expression, timeZone }: z.infer<typeof CronScheduleSchema>, after: number): string =>
  CronExpressionParser.parse(expression, { currentDate: new Date(after), tz: timeZone })
    .next()
    .toDate()
    .toISOString();
