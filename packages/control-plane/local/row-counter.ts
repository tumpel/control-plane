import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type TenantStorage = { exec(statement: string): Promise<Record<string, unknown>[]> };

const watched: Record<string, { inserted: string; updated: string; deleted?: string }> = {
  session_records: { inserted: "NEW.session_id", updated: "NEW.session_id" },
  session_record_names: { inserted: "NEW.session_id", updated: "NEW.session_id" },
  session_record_tags: { inserted: "NEW.session_id", updated: "NEW.session_id" },
  turn_records: { inserted: "NEW.session_id", updated: "NEW.session_id" },
  session_disk_images: { inserted: "NEW.session_id", updated: "NEW.session_id", deleted: "OLD.session_id" },
  queued_starts: { inserted: "NEW.session_id", updated: "NEW.session_id" },
  event_pages: { inserted: "NEW.events", updated: "substr(NEW.events, length(OLD.events))" },
};

const WATCH = [
  "CREATE TABLE IF NOT EXISTS row_writes (write_id INTEGER PRIMARY KEY, written TEXT NOT NULL, owner TEXT NOT NULL);",
  ...Object.entries(watched).flatMap(([table, { inserted, updated, deleted }]) =>
    [
      { on: "INSERT", owner: inserted },
      { on: "UPDATE", owner: updated },
      ...(deleted === undefined ? [] : [{ on: "DELETE", owner: deleted }]),
    ].map(
      ({ on, owner }) =>
        `CREATE TRIGGER IF NOT EXISTS ${table}_${on} AFTER ${on} ON ${table} BEGIN
          INSERT INTO row_writes (written, owner) VALUES ('${table}', ${owner});
        END;`,
    ),
  ),
].join("\n");

export const listenRowCounter = async (tenant: (tenantId: string) => Promise<TenantStorage>): Promise<string> => {
  const server = createServer(async (incoming, outgoing) => {
    const { searchParams } = new URL(incoming.url ?? "/", "http://localhost");
    const sessionId = searchParams.get("sessionId") ?? "";
    const storage = await tenant(searchParams.get("tenantId") ?? "");
    await storage.exec(WATCH);
    const rows = await storage.exec("SELECT write_id, written, owner FROM row_writes ORDER BY write_id");
    const mine = rows.filter(({ owner }) => String(owner).includes(sessionId));
    await storage.exec(`DELETE FROM row_writes WHERE write_id IN (${mine.map(({ write_id }) => write_id).join(", ")})`);
    outgoing.end(JSON.stringify(mine.map(({ written }) => written)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
