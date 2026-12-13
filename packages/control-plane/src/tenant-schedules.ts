import type { ScheduleWhenSchema } from "@tumpel/schemas";
import { CronExpressionParser } from "cron-parser";
import type { z } from "zod";
import { fillPrompt } from "./trigger-match.ts";

export type ScheduleWhen = z.infer<typeof ScheduleWhenSchema>;

export type ScheduleIssue = { title: string; detail: string; fix: string };

export const nextScheduleDue = (when: ScheduleWhen, now: number): string => {
  if (when.kind === "At") return new Date(Math.max(Date.parse(when.at), now)).toISOString();
  return CronExpressionParser.parse(when.expression, { currentDate: new Date(now), tz: when.timeZone })
    .next()
    .toDate()
    .toISOString();
};

export const scheduleIssue = (
  source: { when: ScheduleWhen; repository?: string },
  prompt: string,
  sessionId: string | undefined,
  now: number,
): ScheduleIssue | null => {
  if (sessionId === undefined && source.repository === undefined) {
    return {
      title: "Schedule needs a repository",
      detail: "this Schedule starts a fresh session, which needs a repository to clone",
      fix: "Set source.repository to the GitHub repository the started session runs on",
    };
  }
  if (sessionId !== undefined && source.repository !== undefined) {
    return {
      title: "Wake-up cannot name a repository",
      detail: `this Schedule sends its prompt to existing session ${sessionId}, which already has a repository`,
      fix: "Drop source.repository, or drop sessionId to start a fresh session",
    };
  }
  const { missingFields } = fillPrompt(prompt, {});
  if (missingFields.length > 0) {
    return {
      title: "Schedule prompt has placeholders",
      detail: `a Schedule has no event payload, so its prompt cannot fill ${missingFields.join(", ")}`,
      fix: "Write the prompt as it must be sent, without {{field}} placeholders",
    };
  }
  const { when } = source;
  if (when.kind === "Cron" && when.expression.trim().split(/\s+/).length !== 5) {
    return {
      title: "Invalid cron expression",
      detail: `cron ${when.expression} must have five fields: minute, hour, day of month, month and day of week`,
      fix: "Give five cron fields, such as 0 7 * * 1-5",
    };
  }
  if (when.kind === "Cron" && when.timeZone !== "UTC" && !Intl.supportedValuesOf("timeZone").includes(when.timeZone)) {
    return {
      title: "Unknown time zone",
      detail: `the Schedule names time zone ${when.timeZone}, which this control plane does not know`,
      fix: "Use an IANA time zone name, such as Europe/Amsterdam or UTC",
    };
  }
  try {
    nextScheduleDue(when, now);
    return null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      title: "Schedule has no next run",
      detail: `the Schedule's time cannot produce a next run: ${reason}`,
      fix: "Give a valid five-field cron expression and IANA time zone, or a valid At time",
    };
  }
};
