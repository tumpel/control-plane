import { BulkSessionEditResultSchema, type BulkSessionEditSchema } from "@tumpel/schemas";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import initialMigration from "../migrations/0001_init.sql";
import tierMigration from "../migrations/0025_tenant_tier.sql";
import limitsMigration from "../migrations/0027_tenant_limits.sql";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";

export { EventChannel } from "./event-channel.ts";

import { newId } from "./id.ts";
import { personCaller } from "./identity.ts";
import { type Env, turnRefusal } from "./index.ts";
import { meteredState } from "./metered-state.ts";
import { admitCaller, rateLimited, type WriteRateRefusal } from "./rate-limit.ts";
import type { RateLimitWaker } from "./rate-limit-wake.ts";
import { handleSessions } from "./sessions.ts";
import { Tenant } from "./tenant.ts";
import type { TenantRequest, TenantResponse } from "./tenant-api.ts";
import type { Rows } from "./usage-meter.ts";

export class SessionEditBaseline extends Tenant {
  private readonly baselineRows: Rows[] = [];
  private requestWrites = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx = meteredState(this.ctx, this.baselineRows);
  }

  seed(snapshot = false): string {
    const now = Date.now();
    const sessionId = newId();
    const hostId = newId();
    const boxId = newId();
    const turnId = newId();
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.insert(tenantSchema.sessions)
      .values({
        sessionId,
        principalId: newId(),
        hostId,
        boxId,
        personaId: newId(),
        repository: "example/project",
        harness: "ClaudeCode",
        harnessVersion: "1.0.0",
        model: "sonnet",
        state: "Stopped",
        lastLineSeq: 0,
        endpoint: "",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(tenantSchema.turns)
      .values({
        turnId,
        sessionId,
        hostId,
        boxId,
        prompt: "Review the release",
        state: "Completed",
        lineCount: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(tenantSchema.sessionTags).values({ sessionId, tag: "release" }).run();
    if (snapshot) {
      const snapshotId = newId();
      db.insert(tenantSchema.snapshots)
        .values({
          snapshotId,
          sessionId,
          boxId,
          turnId,
          snapshotSeq: 1,
          storageKey: `${this.ctx.id.name}/${sessionId}/work/00000001-${snapshotId}`,
          sizeBytes: 10,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    return sessionId;
  }

  override async handleForTenant(
    request: TenantRequest,
    writes: number,
    waker: RateLimitWaker | null = null,
  ): Promise<TenantResponse | WriteRateRefusal> {
    this.requestWrites += writes;
    return super.handleForTenant(request, writes, waker);
  }

  takeMeasurements(): { rows: number; writes: number } {
    const rows = this.baselineRows.splice(0).reduce((total, cursor) => total + cursor.rowsWritten, 0);
    const writes = this.requestWrites;
    this.requestWrites = 0;
    return { rows, writes };
  }

  snapshotCount(sessionId: string): number {
    const { snapshots } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ snapshotId: snapshots.snapshotId })
      .from(snapshots)
      .where(eq(snapshots.sessionId, sessionId))
      .all().length;
  }

  override async fetch(): Promise<Response> {
    const tenantId = this.ctx.id.name;
    if (tenantId === undefined) throw new Error("The scenario tenant needs a name");
    const sessionId = this.seed();
    const now = Date.now();
    this.takeMeasurements();
    const tagged = this.setSessionTags(tenantId, sessionId, ["release", "review"], now + 1);
    const { rows: tagRows } = this.takeMeasurements();

    const archived = await this.archiveSession(tenantId, sessionId, now + 2);
    const { rows: archiveRows } = this.takeMeasurements();
    return Response.json({ tagged, tagRows, archived, archiveRows });
  }
}

type ScenarioEnv = Env & { TENANT: DurableObjectNamespace<SessionEditBaseline> };

const measureBulkEdits = async (env: ScenarioEnv, tenantId: string): Promise<Response> => {
  const statements = [initialMigration, tierMigration, limitsMigration]
    .map((migration) => migration.replaceAll(/^--.*$/gm, ""))
    .flatMap((migration) =>
      migration
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean),
    );
  await env.DB.batch(statements.map((statement) => env.DB.prepare(statement)));
  const baseline: DurableObjectNamespace<SessionEditBaseline> = env.TENANT;
  const tenant = baseline.getByName(tenantId);
  const first = await tenant.seed(true);
  const second = await tenant.seed();
  const missing = newId();
  const caller = {
    ...personCaller(tenantId, newId(), "Member"),
    origin: { kind: "Turn" as const, turnId: newId(), sessionId: newId() },
  };
  const submit = async (edit: z.infer<typeof BulkSessionEditSchema>["edit"]) => {
    await tenant.takeMeasurements();
    const request = new Request("https://baseline.test/v1/sessions/bulk-edit", {
      method: "POST",
      body: JSON.stringify({ sessionIds: [first, missing, second, first], edit }),
    });
    const limited = rateLimited(env, undefined);
    const response = await handleSessions(request, new URL(request.url), limited, async () => {
      const refusal = turnRefusal(caller, request);
      if (refusal !== null) return refusal;
      await admitCaller(limited, caller, request);
      return caller;
    });
    if (response?.status !== 200) throw new Error(`Bulk edit failed: ${await response?.text()}`);
    return {
      result: BulkSessionEditResultSchema.parse(await response.json()),
      ...(await tenant.takeMeasurements()),
    };
  };
  const tagged = await submit({ kind: "SetTags", tags: ["release", "review"] });
  const archived = await submit({ kind: "Archive" });
  const snapshots = await tenant.snapshotCount(first);
  return Response.json({ first, second, missing, tagged, archived, snapshots });
};

export default {
  fetch(request, env): Promise<Response> {
    const tenantId = newId();
    if (new URL(request.url).pathname === "/bulk") return measureBulkEdits(env, tenantId);
    return env.TENANT.getByName(tenantId).fetch(request);
  },
} satisfies ExportedHandler<ScenarioEnv>;
