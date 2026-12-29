import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import { and, type Column, eq, inArray, ne, notExists, type SQL, sql } from "drizzle-orm";
import type { DurableDb } from "./db/client.ts";
import type * as tenantSchema from "./db/tenant-schema.ts";
import { prebuildKeyReads, prebuildRecords, sessionRecords } from "./db/tenant-schema.ts";
import { RUNNING_BUILD_STATES } from "./prebuild-rules.ts";

export const PLATFORM_ALARM_RETRY_LIMIT = 6;

export const epochMillis = (column: Column): SQL<number> =>
  sql<number>`cast((julianday(${column}) - 2440587.5) * 86400000 + 0.5 as integer)`;

export const noBuildRuns = (db: DurableDb<typeof tenantSchema>): SQL =>
  notExists(
    db
      .select({ prebuildId: prebuildRecords.prebuildId })
      .from(prebuildRecords)
      .innerJoin(sessionRecords, eq(sessionRecords.sessionId, prebuildRecords.sessionId))
      .where(
        and(
          eq(prebuildRecords.prebuildConfigurationId, prebuildKeyReads.prebuildConfigurationId),
          inArray(prebuildRecords.state, RUNNING_BUILD_STATES),
          ne(sessionRecords.state, "Stopped"),
        ),
      ),
  );

export const ringTenantAlarm = (storage: Pick<DurableObjectStorage, "setAlarm">, at: number): Promise<void> =>
  storage.setAlarm(at);
