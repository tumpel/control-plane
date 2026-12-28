import type { ScheduleWhenSchema } from "@tumpel/schemas";
import type { z } from "zod";

export type ScheduleWhen = z.infer<typeof ScheduleWhenSchema>;

export type Work = { type: "TriggerDue"; triggerId: string };

export type WorkMessage = { workId: string; tenantId: string; work: Work };

export type ScheduleKey = { tenantId: string; name: string };

export type ScheduleInput = ScheduleKey & { timing: ScheduleWhen; work: Work };

export type Schedule = ScheduleKey & { timing: ScheduleWhen; nextAt: string };

export type ScheduleRefused = { kind: "ScheduleRefused"; detail: string };

export type ScheduleListInput = { tenantId: string; after?: string; limit?: number };

export type SchedulePage = { items: Schedule[]; nextCursor: string | null };
