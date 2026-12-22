import { DurableObject } from "cloudflare:workers";
import { durableDb } from "../src/db/client.ts";
import * as schema from "../src/db/tenant-schema.ts";
import { type Migration, migrateDurableObject } from "../src/durable-migrate.ts";
import { type Boot, recoveryBoot, type StartOutcome, startRun } from "../src/recovery.ts";
import { type TableCopyList, type TableCopyPage, tableCopyList, tableCopyPage } from "../src/table-copy.ts";
import { TenantRecords } from "../src/tenant-records.ts";

type Env = { OBJECT: DurableObjectNamespace<MigratedObject>; STORE: R2Bucket };

export class MigratedObject extends DurableObject<Env> {
  migrate(migrations: Migration[]): Promise<void> {
    return this.ctx.blockConcurrencyWhile(() => migrateDurableObject(this.ctx.storage, migrations));
  }

  completeTurn(turnId: string, now: number): void {
    new TenantRecords(() => this.ctx.storage).updateTurn(turnId, {
      state: "Completed",
      updatedAt: now,
      details: { snapshotRequests: [] },
    });
  }

  tableCopyList(): TableCopyList {
    return tableCopyList(durableDb(this.ctx.storage, schema));
  }

  tableCopyPage(table: string): TableCopyPage | null {
    return tableCopyPage(durableDb(this.ctx.storage, schema), table, "");
  }
}

export class RecoveredObject extends MigratedObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    Object.assign(ctx.storage, {
      getCurrentBookmark: async () => ctx.id.name,
      getBookmarkForTime: async (time: Date) => `${ctx.id.name} at ${time.toISOString()}`,
      onNextSessionRestoreBookmark: async (bookmark: string) => bookmark,
    });
  }

  start(at: string): Promise<StartOutcome> {
    return startRun(this.ctx.storage, this.env.STORE, "tenant", at, "None", new Date());
  }

  boot(): Promise<Boot> {
    return recoveryBoot(this.ctx.storage, this.env.STORE, "tenant");
  }
}

export default {
  async fetch(request, env) {
    const { object, migrations } = await request.json<{ object: string; migrations: Migration[] }>();
    const failure = await env.OBJECT.getByName(object)
      .migrate(migrations)
      .then(() => "", String);
    return new Response(failure);
  },
} satisfies ExportedHandler<Env>;
