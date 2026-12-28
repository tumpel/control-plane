import type { CronScheduleSchema } from "@tumpel/schemas";
import type { z } from "zod";

export type ClockTiming = { kind: "Once"; at: string } | z.infer<typeof CronScheduleSchema>;

export type Work = { type: "EventHappened"; eventId: number } | { type: "TriggerDue"; triggerId: string };

export type WorkMessage = { workId: string; tenantId: string; work: Work };

export type ScheduleKey = { tenantId: string; name: string };

export type ScheduleInput = ScheduleKey & { timing: ClockTiming; work: Work };

export type Schedule = ScheduleKey & { timing: ClockTiming; nextAt: string };

export type ScheduleRefused = { kind: "ScheduleRefused"; detail: string };

export type ScheduleListInput = { tenantId: string; after?: string; limit?: number };

export type SchedulePage = { items: Schedule[]; nextCursor: string | null };
