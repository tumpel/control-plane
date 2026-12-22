import { DurableObject } from "cloudflare:workers";
import { durableDb } from "../src/db/client.ts";
import * as schema from "../src/db/tenant-schema.ts";
import { type Migration, migrateDurableObject } from "../src/durable-migrate.ts";
import { type TableCopyList, type TableCopyPage, tableCopyList, tableCopyPage } from "../src/table-copy.ts";

export class ComparedObject extends DurableObject {
  migrate(migrations: Migration[]): Promise<void> {
    return this.ctx.blockConcurrencyWhile(() => migrateDurableObject(this.ctx.storage, migrations));
  }

  list(): TableCopyList {
    return tableCopyList(durableDb(this.ctx.storage, schema));
  }

  page(table: string): TableCopyPage | null {
    return tableCopyPage(durableDb(this.ctx.storage, schema), table, "");
  }
}

export default { fetch: () => new Response(null, { status: 404 }) } satisfies ExportedHandler;
