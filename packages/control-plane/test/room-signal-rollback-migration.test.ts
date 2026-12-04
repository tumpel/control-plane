import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migratedDatabase } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);

// fe8fe36 statements, verbatim: the room wait insert from routeRefusal, UNSIGNALED_ROOM_WAITS and the
// CapacityAvailable signal insert from appendEvent, and the cursor update plus wait delete from acknowledgeDelivery.
const UNSIGNALED_ROOM_WAITS = `FROM subscription_room_waits AS w
  WHERE NOT EXISTS (SELECT 1 FROM subscription_room_signals AS s WHERE s.subscription_id = w.subscription_id)`;
const SIGNAL = `INSERT INTO subscription_room_signals (subscription_id, signal_event_id)
          SELECT w.subscription_id, ? ${UNSIGNALED_ROOM_WAITS}
          RETURNING subscription_id, EXISTS (SELECT 1 FROM subscription_actives AS a
            WHERE a.subscription_id = subscription_room_signals.subscription_id) AS active`;
const WAIT = `
        INSERT INTO subscription_room_waits (subscription_id)
        VALUES (?) ON CONFLICT (subscription_id) DO NOTHING`;
const CURSOR = `
      UPDATE subscriptions SET cursor_event_id = ?
      WHERE subscription_id = ? AND cursor_event_id < ?`;
const WAIT_DELETE = `DELETE FROM subscription_room_waits WHERE subscription_id = ?
      AND EXISTS (SELECT 1 FROM subscription_room_signals AS s
        WHERE s.subscription_id = ? AND s.signal_event_id <= ?)`;

const subscribed = (db: DatabaseSync, signalEventId: number): void => {
  db.exec(`INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at)
    VALUES ('ses', 'prn', 'hst', 'box', 'per', 'https://github.com/acme/app', 'claude-code', '1.0.0', 'opus', 'Idle', 0, 'https://box', 1000, 1000)`);
  db.exec(`INSERT INTO subscriptions (subscription_id, session_id, prompt, goal, expires_at, cursor_event_id, created_at, updated_at)
    VALUES ('sub', 'ses', 'plan', 'goal', '2027-01-01T00:00:00.000Z', 0, 1000, 1000)`);
  db.exec("INSERT INTO subscription_actives (subscription_id) VALUES ('sub')");
  db.exec(`INSERT INTO subscription_room_signals (subscription_id, signal_event_id) VALUES ('sub', ${signalEventId})`);
};

const capacityAfterDelivery = (db: DatabaseSync, delivered: number, capacityEventId: number): unknown[] => {
  db.prepare(CURSOR).run(delivered, "sub", delivered);
  db.prepare(WAIT_DELETE).run("sub", "sub", delivered);
  db.prepare(WAIT).run("sub");
  return db
    .prepare(SIGNAL)
    .all(capacityEventId)
    .map((row) => ({ ...row }));
};

test("fe8fe36 on the migrated schema signals every room wait after the delivery that consumed the last signal", () => {
  const db = migratedDatabase(MIGRATIONS);
  subscribed(db, 5);

  assert.deepEqual(capacityAfterDelivery(db, 5, 7), [{ subscription_id: "sub", active: 1 }]);
  assert.deepEqual(capacityAfterDelivery(db, 7, 9), [{ subscription_id: "sub", active: 1 }]);
});

test("a room wait leaves a pending signal above the cursor in place", () => {
  const db = migratedDatabase(MIGRATIONS);
  subscribed(db, 5);

  db.prepare(WAIT).run("sub");

  assert.deepEqual(
    db
      .prepare("SELECT subscription_id, signal_event_id FROM subscription_room_signals")
      .all()
      .map((row) => ({ ...row })),
    [{ subscription_id: "sub", signal_event_id: 5 }],
  );
});
