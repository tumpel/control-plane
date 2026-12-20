import { SupervisorUpdateLatestFailureSchema, SupervisorUpdateLatestStepSchema } from "@tumpel/schemas";
import { and, eq, exists, inArray } from "drizzle-orm";
import type { z } from "zod";
import type { HostMessage } from "./channel/protocol.ts";
import { type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { earlierInstant, jsonValues } from "./db/values.ts";

export type SupervisorUpdateMessage = Extract<HostMessage, { type: "SupervisorUpdateStep" | "SupervisorUpdateFailed" }>;
type LatestStep = z.infer<typeof SupervisorUpdateLatestStepSchema>;
type LatestFailure = z.infer<typeof SupervisorUpdateLatestFailureSchema>;
export type SupervisorUpdates = { supervisorUpdateStep: LatestStep; supervisorUpdateFailure: LatestFailure };

export const isSupervisorUpdate = (message: HostMessage): message is SupervisorUpdateMessage =>
  message.type === "SupervisorUpdateStep" || message.type === "SupervisorUpdateFailed";

const { supervisorUpdateLatestFailures: failures, supervisorUpdateLatestSteps: steps } = tenantSchema;

const NOT_REPORTED = { state: "NotReported" } as const;

export const NO_SUPERVISOR_UPDATES: SupervisorUpdates = {
  supervisorUpdateStep: NOT_REPORTED,
  supervisorUpdateFailure: NOT_REPORTED,
};

export const recordSupervisorUpdate = (
  storage: DurableStorage,
  hostId: string,
  message: SupervisorUpdateMessage,
): void => {
  const db = durableDb(storage, tenantSchema);
  if (message.type === "SupervisorUpdateStep") {
    const step = {
      fromSha256: message.fromSha256,
      toSha256: message.toSha256,
      releaseVersion: message.releaseVersion,
      boxesRunning: message.boxesRunning,
      phase: message.phase,
      at: message.at,
    };
    db.insert(steps).values({ hostId, ...step }).onConflictDoUpdate({ target: steps.hostId, set: step }).run();
    return;
  }
  const failure = {
    fromSha256: message.fromSha256,
    toSha256: message.toSha256,
    reason: message.reason,
    detail: message.detail,
    outputTail: JSON.stringify(message.outputTail),
    failedAt: message.failedAt,
  };
  db.insert(failures)
    .values({ hostId, ...failure })
    .onConflictDoUpdate({ target: failures.hostId, set: failure })
    .run();
};

export const supervisorUpdatesByHost = (
  storage: DurableStorage,
  hostIds: string[],
): Record<string, SupervisorUpdates> => {
  const db = durableDb(storage, tenantSchema);
  const byHost: Record<string, SupervisorUpdates> = {};
  const of = (hostId: string): SupervisorUpdates => {
    byHost[hostId] ??= { ...NO_SUPERVISOR_UPDATES };
    return byHost[hostId];
  };
  for (const row of db.select().from(steps).where(inArray(steps.hostId, jsonValues(hostIds))).all()) {
    of(row.hostId).supervisorUpdateStep = SupervisorUpdateLatestStepSchema.parse({
      state: "Reported",
      step: {
        fromSha256: row.fromSha256,
        toSha256: row.toSha256,
        releaseVersion: row.releaseVersion,
        boxesRunning: row.boxesRunning,
        phase: row.phase,
        at: row.at,
      },
    });
  }
  for (const row of db.select().from(failures).where(inArray(failures.hostId, jsonValues(hostIds))).all()) {
    of(row.hostId).supervisorUpdateFailure = SupervisorUpdateLatestFailureSchema.parse({
      state: "Reported",
      failure: {
        fromSha256: row.fromSha256,
        toSha256: row.toSha256,
        reason: row.reason,
        detail: row.detail,
        outputTail: JSON.parse(row.outputTail),
        failedAt: row.failedAt,
      },
    });
  }
  return byHost;
};

export const clearSupersededFailure = (storage: DurableStorage, hostId: string): void => {
  const db = durableDb(storage, tenantSchema);
  db.delete(failures)
    .where(
      and(
        eq(failures.hostId, hostId),
        exists(
          db
            .select({ hostId: steps.hostId })
            .from(steps)
            .where(
              and(
                eq(steps.hostId, hostId),
                eq(steps.phase, "Restarting"),
                earlierInstant(failures.failedAt, steps.at),
              ),
            ),
        ),
      ),
    )
    .run();
};

export const forgetSupervisorUpdates = (storage: DurableStorage, hostId: string): void => {
  const db = durableDb(storage, tenantSchema);
  db.delete(steps).where(eq(steps.hostId, hostId)).run();
  db.delete(failures).where(eq(failures.hostId, hostId)).run();
};
