import type { ResolvedSessionLifecycleTimeoutsSchema, SessionLifecycleTimeoutsSchema } from "@tumpel/schemas";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { DurableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";

export type LifecycleTimeouts = z.infer<typeof SessionLifecycleTimeoutsSchema>;
export type ResolvedLifecycle = z.infer<typeof ResolvedSessionLifecycleTimeoutsSchema>;
export type LifecycleStep = "Suspend" | "Stop" | "Archive";

type TimeoutColumns = { idleSeconds: number | null; suspendedSeconds: number | null; stoppedSeconds: number | null };
type TenantDb = DurableDb<typeof tenantSchema>;

const { personaSessionLifecycle, sessionLifecycleTimeouts } = tenantSchema;

export const NEXT_STEP: Readonly<Record<string, { step: LifecycleStep; timeout: keyof ResolvedLifecycle }>> = {
  Idle: { step: "Suspend", timeout: "idleSeconds" },
  Suspended: { step: "Stop", timeout: "suspendedSeconds" },
  Stopped: { step: "Archive", timeout: "stoppedSeconds" },
};

export const STEP_FROM: Readonly<Record<LifecycleStep, string>> = {
  Suspend: "Idle",
  Stop: "Suspended",
  Archive: "Stopped",
};

export const stepDue = (
  step: LifecycleStep,
  session: { state: string; turnInFlight: boolean; subscribed: boolean },
): boolean =>
  session.state === STEP_FROM[step] && !session.turnInFlight && !(step === "Archive" && session.subscribed);

export const isLifecycleStep = (step: string): step is LifecycleStep => Object.hasOwn(STEP_FROM, step);

const timeoutsOf = (row: TimeoutColumns | undefined): LifecycleTimeouts => {
  if (row === undefined) return {};
  return {
    ...(row.idleSeconds === null ? {} : { idleSeconds: row.idleSeconds }),
    ...(row.suspendedSeconds === null ? {} : { suspendedSeconds: row.suspendedSeconds }),
    ...(row.stoppedSeconds === null ? {} : { stoppedSeconds: row.stoppedSeconds }),
  };
};

const columnsOf = (timeouts: LifecycleTimeouts): TimeoutColumns => ({
  idleSeconds: timeouts.idleSeconds ?? null,
  suspendedSeconds: timeouts.suspendedSeconds ?? null,
  stoppedSeconds: timeouts.stoppedSeconds ?? null,
});

export const resolveLifecycle = (defaults: ResolvedLifecycle, ...layers: LifecycleTimeouts[]): ResolvedLifecycle =>
  layers.reduce<ResolvedLifecycle>(
    (resolved, layer) => ({
      idleSeconds: layer.idleSeconds ?? resolved.idleSeconds,
      suspendedSeconds: layer.suspendedSeconds ?? resolved.suspendedSeconds,
      stoppedSeconds: layer.stoppedSeconds ?? resolved.stoppedSeconds,
    }),
    defaults,
  );

export const sameTimeouts = (left: LifecycleTimeouts, right: LifecycleTimeouts): boolean =>
  left.idleSeconds === right.idleSeconds &&
  left.suspendedSeconds === right.suspendedSeconds &&
  left.stoppedSeconds === right.stoppedSeconds;

export const tenantTimeouts = (db: TenantDb): LifecycleTimeouts =>
  timeoutsOf(
    db
      .select({
        idleSeconds: sessionLifecycleTimeouts.idleSeconds,
        suspendedSeconds: sessionLifecycleTimeouts.suspendedSeconds,
        stoppedSeconds: sessionLifecycleTimeouts.stoppedSeconds,
      })
      .from(sessionLifecycleTimeouts)
      .get(),
  );

export const writeTenantTimeouts = (db: TenantDb, timeouts: LifecycleTimeouts): void => {
  const columns = columnsOf(timeouts);
  db.insert(sessionLifecycleTimeouts)
    .values({ singleton: 1, ...columns })
    .onConflictDoUpdate({ target: sessionLifecycleTimeouts.singleton, set: columns })
    .run();
};

export const personaTimeouts = (db: TenantDb, personaId: string): LifecycleTimeouts =>
  timeoutsOf(
    db
      .select({
        idleSeconds: personaSessionLifecycle.idleSeconds,
        suspendedSeconds: personaSessionLifecycle.suspendedSeconds,
        stoppedSeconds: personaSessionLifecycle.stoppedSeconds,
      })
      .from(personaSessionLifecycle)
      .where(eq(personaSessionLifecycle.personaId, personaId))
      .get(),
  );

export const writePersonaTimeouts = (db: TenantDb, personaId: string, timeouts: LifecycleTimeouts): void => {
  if (sameTimeouts(timeouts, {})) {
    db.delete(personaSessionLifecycle).where(eq(personaSessionLifecycle.personaId, personaId)).run();
    return;
  }
  const columns = columnsOf(timeouts);
  db.insert(personaSessionLifecycle)
    .values({ personaId, ...columns })
    .onConflictDoUpdate({ target: personaSessionLifecycle.personaId, set: columns })
    .run();
};
