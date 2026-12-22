import { DurableObject } from "cloudflare:workers";
import { durableDb } from "../src/db/client.ts";
import * as schema from "../src/db/tenant-schema.ts";
import { type Migration, migrateDurableObject } from "../src/durable-migrate.ts";
import { type TableCopyList, type TableCopyPage, tableCopyList, tableCopyPage } from "../src/table-copy.ts";
import { TenantRecords } from "../src/tenant-records.ts";

type Env = { OBJECT: DurableObjectNamespace<MigratedObject> };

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

export default {
  async fetch(request, env) {
    const { object, migrations } = await request.json<{ object: string; migrations: Migration[] }>();
    const failure = await env.OBJECT.getByName(object)
      .migrate(migrations)
      .then(() => "", String);
    return new Response(failure);
  },
} satisfies ExportedHandler<Env>;
