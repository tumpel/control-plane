import { HostRecordSchema } from "@tumpel/schemas";
import type { z } from "zod";
import type { hosts } from "./db/central-schema.ts";

export { HostRecordSchema };
export type HostRecord = z.infer<typeof HostRecordSchema>;
export const HostEntrySchema = HostRecordSchema.omit({ reportedHealth: true, reportedHealthDetail: true });
export type HostEntry = z.infer<typeof HostEntrySchema>;

export const toHost = (row: typeof hosts.$inferSelect): HostEntry =>
  HostEntrySchema.parse({
    ...row,
    health: "Healthy",
    labels: JSON.parse(row.labels),
    runtime: row.runtime === "{}" ? undefined : JSON.parse(row.runtime),
  });
