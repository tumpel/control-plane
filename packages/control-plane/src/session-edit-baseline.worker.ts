import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { newId } from "./id.ts";
import type { Env } from "./index.ts";
import { meteredState } from "./metered-state.ts";
import { Tenant } from "./tenant.ts";
import type { Rows } from "./usage-meter.ts";

export class SessionEditBaseline extends Tenant {
  private readonly baselineRows: Rows[];

  constructor(ctx: DurableObjectState, env: Env) {
    const rows: Rows[] = [];
    super(meteredState(ctx, rows), env);
    this.baselineRows = rows;
  }

  override async fetch(): Promise<Response> {
    const tenantId = this.ctx.id.name;
    if (tenantId === undefined) throw new Error("The scenario tenant needs a name");
    const now = Date.now();
    const sessionId = newId();
    const hostId = newId();
    const boxId = newId();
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
        turnId: newId(),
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

    this.baselineRows.length = 0;
    const tagged = this.setSessionTags(tenantId, sessionId, ["release", "review"], now + 1);
    const tagRows = this.baselineRows.reduce((total, cursor) => total + cursor.rowsWritten, 0);

    this.baselineRows.length = 0;
    const archived = await this.archiveSession(tenantId, sessionId, now + 2);
    const archiveRows = this.baselineRows.reduce((total, cursor) => total + cursor.rowsWritten, 0);
    return Response.json({ tagged, tagRows, archived, archiveRows });
  }
}

export default {
  fetch(request, env): Promise<Response> {
    return env.TENANT.getByName(newId()).fetch(request);
  },
} satisfies ExportedHandler<Env>;
