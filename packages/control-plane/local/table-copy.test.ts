import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";
import type { Migration } from "../src/durable-migrate.ts";
import type { TableCopyList, TableCopyPage } from "../src/table-copy.ts";
import { DELIVERY_CANCELLED } from "../src/turn-failures.ts";

type Migrated = {
  migrate(migrations: Migration[]): Promise<void>;
  completeTurn(turnId: string, now: number): Promise<void>;
  tableCopyList(): Promise<TableCopyList>;
  tableCopyPage(table: string): Promise<TableCopyPage>;
};
type Env = { OBJECT: { getByName(name: string): Migrated } };

const directory = new URL("../migrations/tenant/", import.meta.url);
const local = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name: name.replace(".sql", ""), sql: readFileSync(new URL(name, directory), "utf8") }));

const harness = createTestHarness({
  root: fileURLToPath(new URL("..", import.meta.url)),
  workers: [
    {
      config: {
        name: "table-copy",
        main: "local/migrated-object.ts",
        compatibility_date: "2026-10-01",
        durable_objects: { bindings: [{ name: "OBJECT", class_name: "MigratedObject" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["MigratedObject"] }],
      },
    },
  ],
});
const worker = harness.getWorker();
let objects: Env["OBJECT"];

const copied = async (name: string, change = ""): Promise<Migrated> => {
  const object = objects.getByName(name);
  await object.migrate(migrations.filter((migration) => migration.name < "0165"));
  const storage = await worker.getDurableObjectStorage("OBJECT", { name });
  await storage.exec(local("tenant-rows.sql"));
  await object.migrate(migrations);
  if (change !== "") await storage.exec(change);
  return object;
};

before(async () => {
  await harness.listen();
  objects = (await harness.getWorker<Env>().getEnv()).OBJECT;
});

after(() => harness.close());

test("every table the drop removes is compared, and a copy that nothing touched since differs nowhere", async () => {
  const object = await copied("untouched");
  const names = (await object.tableCopyList()).tables.map(({ table }) => table);
  const dropped = [...local("tenant-records-drop.sql").matchAll(/^DROP TABLE (\w+)/gm)].map(([, name]) => name);

  assert.deepEqual(
    dropped.filter((name) => !names.includes(String(name))),
    [],
  );
  for (const table of names) {
    const { rows, later, different } = await object.tableCopyPage(table);
    assert.ok(rows > 0, `${table} holds no row`);
    assert.deepEqual(different, [], table);
    assert.deepEqual(
      later.map(({ id, reasons }) => ({ id, reasons })),
      table === "turn_cancels" ? [{ id: "a1", reasons: ["ArchivedBeforeCopy"] }] : [],
      table,
    );
  }
});

const LATER = Date.parse("2100-01-01T00:00:00.000Z");
const later = (id: string, reason: string, ...fields: string[]) => ({ later: [{ id, fields, reasons: [reason] }] });
const different = (id: string, ...fields: string[]) => ({ different: [{ id, fields }] });
const missing = (id: string, record: string) => ({ different: [{ id, fields: ["row"], missing: record }] });
const session = (id: string, set: string): string => `UPDATE session_records SET ${set} WHERE session_id = '${id}';`;
const turn = (id: string, set: string): string => `UPDATE turn_records SET ${set} WHERE turn_id = '${id}';`;
const sent = (id: string, after: string, prompt: string): string => `
  INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, unheld_heartbeats, host_id, box_id, line_count, created_at, updated_at, prompt, details)
  SELECT '${id}', session_id, 1, 'Offered', 'Waiting', ${LATER}, 0, host_id, box_id, 0, ${LATER}, ${LATER},
    '${prompt}', json_set(details, '$.previousTurnId', '${after}', '$.handovers', json('[]')) FROM turn_records WHERE turn_id = '${after}';
  UPDATE session_records SET last_turn_at = ${LATER}, details = json_set(details, '$.newestTurnId', '${id}')
    WHERE session_id = (SELECT session_id FROM turn_records WHERE turn_id = '${id}');`;
const handedTo = (hostId: string): string => `details = json_set(details, '$.handovers', json_array(json_object(
  'credentialHandoverId', 'new', 'hostId', '${hostId}', 'variableNames', json('[]'), 'createdAt', ${LATER}, 'repositoryCredentialSource', 'None')))`;

const cases: Record<string, [change: string, table: string, expected: object][]> = {
  "a lost row is reported": [
    ["DELETE FROM turn_records WHERE turn_id = 'r1'", "turns", missing("r1", "turn r1 of session running")],
    [
      "DELETE FROM subscription_records WHERE subscription_id = 'credit'",
      "subscriptions",
      missing("credit", "subscription credit of session idle"),
    ],
    [
      "UPDATE event_pages SET events = json_remove(events, '$[1]') WHERE first_event_id = 5",
      "event_sessions",
      missing("6", "event 6"),
    ],
    [turn("f1", "turn_id = 'new'"), "turn_records", different("new", "row")],
  ],
  "a session with no new row stays open, with its dependent rows, and names the session": [
    ["idle", "sessions", "idle"],
    ["idle", "turn_layered_images", "i1"],
  ].map(([sessionId, table, id]) => [
    `DELETE FROM session_records WHERE session_id = '${sessionId}'`,
    String(table),
    missing(String(id), `session ${sessionId}`),
  ]),
  "a later write explains only the fields it wrote": [
    [
      session("idle", `host_id = 'h9', updated_at = ${LATER}, last_turn_at = ${LATER}`),
      "sessions",
      different("idle", "hostId"),
    ],
    [session("idle", `state = 'Stopped', updated_at = ${LATER}`), "sessions", different("idle", "state")],
    [
      session("idle", `state = 'Stopped', updated_at = ${LATER}, entered_at = ${LATER}`),
      "sessions",
      later("idle", "SessionWentOn+SessionStateChanged", "state", "updatedAt"),
    ],
    [
      `${sent("i4", "i1", "Next")}
       ${session("idle", "host_id = 'h9', box_id = 'b9'")}
       ${turn("i4", "host_id = 'h9', box_id = 'b9'")}`,
      "sessions",
      different("idle", "hostId", "boxId"),
    ],
    [
      `${sent("i4", "i1", "Next")}
       ${session("idle", "host_id = 'h9', box_id = 'b9'")}
       ${turn("i4", `host_id = 'h9', box_id = 'b9', ${handedTo("h9")}`)}`,
      "sessions",
      later("idle", "BoxPlaced+TurnSent", "hostId", "boxId", "newestTurnId"),
    ],
    [
      session("running", `details = json_set(details, '$.tags', json('["pr-123"]')), updated_at = ${LATER}`),
      "session_tags",
      different("running", "row"),
    ],
    [
      turn("r3", `state = 'Completed', phase = 'Ended', phase_at = ${LATER}, updated_at = ${LATER}`),
      "turns",
      later("r3", "TurnRanOn", "state", "updatedAt"),
    ],
    [turn("r1", `prompt = 'Other', updated_at = ${LATER}`), "turns", different("r1", "prompt", "updatedAt")],
  ],
  "a session's open turns must stay the copied ones in their order": [
    [
      session("running", `details = json_set(details, '$.openTurnIds', json('["r2"]')), last_turn_at = ${LATER}`),
      "sessions",
      different("running", "openTurnIds"),
    ],
    [
      `${session("running", `details = json_set(details, '$.openTurnIds', json('["r2"]'))`)} ${turn("r3", "is_open = 0")}`,
      "sessions",
      different("running", "openTurnIds"),
    ],
    [turn("r3", "is_open = 0"), "turns", different("r3", "isOpen")],
    [
      session("running", "details = json_set(details, '$.openTurnIds', json('[\"r2\",\"r3\"]'))"),
      "sessions",
      different("running", "openTurnIds"),
    ],
    [session("idle", "is_open = 0"), "sessions", different("idle", "isOpen")],
  ],
  "a missing wake is explained only by a record with its id": [
    [
      `DELETE FROM wake_triggers WHERE trigger_id = 'hook'; ${sent("r4", "r3", "Checks ran")}`,
      "trigger_session_targets",
      missing("hook", "wake hook of session running"),
    ],
    [
      "DELETE FROM wake_schedules WHERE trigger_id = 'at'",
      "trigger_handovers",
      missing("at", "wake at of session idle"),
    ],
    [
      `DELETE FROM wake_schedules WHERE trigger_id = 'at';
       INSERT INTO trigger_firings VALUES ('at', '2026-12-23T08:00:00.000Z')`,
      "trigger_handovers",
      later("at", "WakeFired", "row"),
    ],
    [
      `${sent("i4", "i1", "Next")} ${session("idle", "details = json_set(details, '$.rateLimitWakes', json('[]'))")}`,
      "rate_limit_wake_retries",
      different("idle", "row"),
    ],
  ],
  "a lost delivery is explained only by its recorded cancellation": [
    [
      `${turn("r3", "details = json_remove(details, '$.subscription')")}
       UPDATE subscription_records SET updated_at = ${LATER} WHERE subscription_id = 'active'`,
      "subscription_turns",
      different("r3", "row"),
    ],
    [
      turn(
        "r3",
        `state = 'Failed', phase = 'Ended', details = json_set(json_remove(details, '$.subscription'), '$.failure',
          json_object('reason', 'Cancelled', 'detail', '${DELIVERY_CANCELLED}', 'failedAt', '', 'createdAt', ${LATER}, 'offered', json('false')))`,
      ),
      "subscription_turns",
      later("r3", "DeliveryCancelled", "row"),
    ],
  ],
  "a turn sent after the copy must follow the newest turn from before it": [
    [sent("i4", "i3", "Next"), "turn_records", later("i4", "WrittenAfterCopy", "row")],
    [sent("i4", "i1", "Next"), "turn_records", different("i4", "row")],
    ...["gone", "i4", "r4"].map((previous): [string, string, object] => [
      `${sent("r4", "r2", "Next")} ${sent("i4", "i3", "Next")}
       ${turn("i4", `details = json_set(details, '$.previousTurnId', '${previous}')`)}`,
      "turn_records",
      { ...later("r4", "WrittenAfterCopy", "row"), ...different("i4", "row") },
    ]),
  ],
  "an event past its retention is expired": [
    [
      `DELETE FROM event_pages WHERE first_event_id > 5;
       UPDATE event_pages SET last_event_id = 5, created_at = ${LATER}, events = json_array(json_extract(events, '$[0]'))`,
      "event_sessions",
      { later: ["6", "7"].map((id) => ({ id, fields: ["row"], reasons: ["EventExpired"] })) },
    ],
  ],
};

for (const [name, changes] of Object.entries(cases))
  test(name, async () => {
    for (const [at, [change, table, expected]] of changes.entries()) {
      const page = await (await copied(`${name} ${at}`, change)).tableCopyPage(table);
      const found = {
        later: page.later.map(({ id, fields, reasons }) => ({ id, fields, reasons: [reasons.join("+")] })),
        different: page.different.map(({ row, ...finding }) => finding),
      };
      assert.deepEqual(found, { later: [], different: [], ...expected }, change);
    }
  });

test("a turn that ends after the copy explains its own change and its session's open turns", async () => {
  const object = await copied("completed");
  await object.completeTurn("r3", LATER);
  const reasons = async (table: string) => {
    const { later, different } = await object.tableCopyPage(table);
    assert.deepEqual(different, [], table);
    return later.map(({ id, fields, reasons }) => ({ id, fields, reasons }));
  };

  assert.deepEqual(await reasons("sessions"), [
    { id: "running", fields: ["openTurnIds"], reasons: ["TurnsOpenedOrClosed"] },
  ]);
  assert.deepEqual(await reasons("turns"), [
    { id: "r3", fields: ["state", "updatedAt", "isOpen"], reasons: ["TurnRanOn", "TurnClosed"] },
  ]);
});
