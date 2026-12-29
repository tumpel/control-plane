import type {
  ScheduleInputSchema,
  ScheduleKeySchema,
  ScheduleListInputSchema,
  SchedulePageSchema,
  ScheduleRefusedSchema,
  ScheduleSchema,
  ScheduleWhenSchema,
  WorkMessageSchema,
} from "@tumpel/internal";
import type { z } from "zod";

export type Schedule = z.infer<typeof ScheduleSchema>;
type Change = { change: string };
export type ScheduleKey = z.infer<typeof ScheduleKeySchema>;
export type ScheduleInput = z.infer<typeof ScheduleInputSchema> & Change & { dueAt: string };
export type CancelInput = ScheduleKey & Change;
export type ScheduleListInput = z.infer<typeof ScheduleListInputSchema>;
export type SchedulePage = z.infer<typeof SchedulePageSchema>;
export type ScheduleRefused = z.infer<typeof ScheduleRefusedSchema>;
export type ScheduleWhen = z.infer<typeof ScheduleWhenSchema>;
export type WorkMessage = z.infer<typeof WorkMessageSchema>;
