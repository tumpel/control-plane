import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import type { D1Database, R2Bucket, R2ListOptions } from "@cloudflare/workers-types/index.ts";
import { type DurableStorage, durableDb } from "../src/db/client.ts";
import * as schema from "../src/db/tenant-schema.ts";
import { type TableCopyPage, type TableCopySource, tableCopyList, tableCopyPage } from "../src/table-copy.ts";
import { TenantRecords } from "../src/tenant-records.ts";

const migrations = new URL("../migrations/tenant/", import.meta.url);
const COPY = "0165_tenant_records.sql";
const COPIED_AT = 10_000;
const local = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");

const storageOf = (db: DatabaseSync): DurableStorage => {
  const exec = (query: string, ...params: SQLInputValue[]) => {
    const statement = db.prepare(query);
    const toArray = () => statement.all(...params);
    const raw = () => {
      statement.setReturnArrays(true);
      return { toArray };
    };
    return { toArray, raw, next: () => ({ value: statement.get(...params) }) };
  };
  return { sql: { exec }, transactionSync: (run: () => unknown) => run() } as unknown as DurableStorage;
};

const copied = (transcripts: string[] = []): { db: DatabaseSync; source: TableCopySource } => {
  const db = new DatabaseSync(":memory:");
  const files = readdirSync(migrations).filter((name) => name.endsWith(".sql") && name <= COPY);
  for (const file of files.sort()) {
    if (file === COPY) db.exec(local("tenant-rows.sql"));
    db.exec(readFileSync(new URL(file, migrations), "utf8"));
  }
  db.exec("CREATE TABLE __migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
  db.prepare("INSERT INTO __migrations VALUES (?, ?)").run("0165_tenant_records", COPIED_AT);
  const storage = storageOf(db);
  const list = async ({ prefix = "" }: R2ListOptions = {}) => ({
    objects: transcripts.filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
  });
  return {
    db,
    source: {
      tenantId: "t",
      db: durableDb(storage, schema),
      central: null as unknown as D1Database,
      store: { list } as unknown as R2Bucket,
      records: new TenantRecords(() => storage),
      now: Date.parse("2026-12-22T09:02:00.000Z"),
    },
  };
};

const pageOf = async (source: TableCopySource, table: string): Promise<TableCopyPage> => {
  const page = await tableCopyPage(source, table, "");
  assert.ok(page, table);
  return page;
};

test("every table the drop removes is compared, and a copy that nothing touched since differs nowhere", async () => {
  const { source } = copied();
  const { tables } = tableCopyList(source);
  const names = tables.map(({ table }) => table);
  const dropped = [...local("tenant-records-drop.sql").matchAll(/^DROP TABLE (\w+)/gm)].map(([, name]) => name);

  assert.deepEqual(
    dropped.filter((name) => !names.includes(String(name))),
    [],
  );
  for (const table of names) {
    const { rows, later, different } = await pageOf(source, table);
    assert.ok(rows > 0, `${table} holds no row`);
    assert.deepEqual(different, [], table);
    assert.deepEqual(
      later.map(({ id, reasons }) => ({ id, reasons })),
      table === "turn_cancels" ? [{ id: "a1", reasons: ["ArchivedBeforeCopy"] }] : [],
      table,
    );
  }
});

test("a change made after the copy is told apart from a row that was lost or copied wrong", async () => {
  const WEEK_LATER = 8 * 24 * 60 * 60 * 1000;
  const later = (id: string, reason: string, ...fields: string[]) => ({ later: [{ id, fields, reasons: [reason] }] });
  const different = (id: string, ...fields: string[]) => ({ different: [{ id, fields }] });
  const cases: [change: string, table: string, expected: object, transcripts?: string[]][] = [
    ["DELETE FROM turn_records WHERE turn_id = 'r1'", "turns", different("r1", "row")],
    [
      "DELETE FROM session_records WHERE session_id = 'suspended'",
      "sessions",
      later("suspended", "SessionDeleted", "row"),
    ],
    [
      "DELETE FROM session_records WHERE session_id = 'suspended'",
      "sessions",
      different("suspended", "row"),
      ["t/transcripts/suspended/1.jsonl"],
    ],
    ["UPDATE session_records SET host_id = 'h9' WHERE session_id = 'idle'", "sessions", different("idle", "hostId")],
    [
      "UPDATE session_records SET host_id = 'h9', updated_at = 20000 WHERE session_id = 'idle'",
      "sessions",
      later("idle", "SessionWentOn", "hostId", "updatedAt"),
    ],
    [
      "UPDATE session_records SET last_line_seq = 1, updated_at = 20000 WHERE session_id = 'idle'",
      "sessions",
      different("idle", "lastLineSeq"),
    ],
    [
      "UPDATE session_records SET state = 'Idle', updated_at = 20000 WHERE session_id = 'archived'",
      "sessions",
      different("archived", "state"),
    ],
    [
      "UPDATE turn_records SET state = 'Completed', phase = 'Ended', updated_at = 20000 WHERE turn_id = 'r3'",
      "turns",
      later("r3", "TurnWentOn", "state", "updatedAt"),
    ],
    [
      "UPDATE turn_records SET prompt = 'Other', updated_at = 20000 WHERE turn_id = 'r1'",
      "turns",
      different("r1", "prompt", "updatedAt"),
    ],
    [
      "UPDATE turn_steers SET delivered = 1 WHERE steer_id = 'st2'",
      "steers",
      later("r3", "SteerDelivered", "delivered"),
    ],
    ["UPDATE turn_steers SET delivered = 0 WHERE steer_id = 'st1'", "steers", different("r3", "delivered")],
    ["DELETE FROM subscription_records WHERE subscription_id = 'credit'", "subscriptions", different("credit", "row")],
    ["DELETE FROM wake_triggers WHERE trigger_id = 'linear'", "trigger_session_targets", different("linear", "row")],
    [
      "DELETE FROM wake_triggers WHERE trigger_id = 'linear'; INSERT INTO trigger_firings VALUES ('linear', 'd')",
      "trigger_session_targets",
      later("linear", "WakeFired", "row"),
    ],
    [
      `DELETE FROM event_pages WHERE first_event_id > 5;
       UPDATE event_pages SET last_event_id = 6, created_at = ${WEEK_LATER}, events = json_array(json_extract(events, '$[0]'))`,
      "event_sessions",
      { later: ["6", "7"].map((id) => ({ id, fields: ["row"], reasons: ["EventExpired"] })) },
    ],
    [
      "UPDATE event_pages SET events = json_remove(events, '$[1]') WHERE first_event_id = 5",
      "event_sessions",
      different("6", "row"),
    ],
    [
      "UPDATE turn_records SET turn_id = 'new', updated_at = 20000 WHERE turn_id = 'f1'",
      "turn_records",
      later("new", "WrittenAfterCopy", "row"),
    ],
    ["UPDATE turn_records SET turn_id = 'new' WHERE turn_id = 'f1'", "turn_records", different("new", "row")],
  ];
  const stored: string[] = [];
  const { db, source } = copied(stored);
  for (const [change, table, expected, transcripts = []] of cases) {
    stored.splice(0, stored.length, ...transcripts);
    db.exec(`BEGIN; ${change}`);
    const page = await pageOf(source, table);
    db.exec("ROLLBACK");
    const withoutRows = <Finding extends { row: string }>(findings: Finding[]) =>
      findings.map(({ row, ...finding }) => finding);
    assert.deepEqual(
      { later: withoutRows(page.later), different: withoutRows(page.different) },
      { later: [], different: [], ...expected },
      change,
    );
  }
});
