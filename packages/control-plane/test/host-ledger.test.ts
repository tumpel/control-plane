import assert from "node:assert/strict";
import { test } from "node:test";
import { HostLedger } from "../src/channel/ledger.ts";
import { durableDb } from "../src/db/client.ts";
import * as hostSchema from "../src/db/host-schema.ts";
import { migratedDatabase, Storage } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/host/", import.meta.url);

const request = (storageKey: string) => ({
  type: "SnapshotRequest",
  snapshotId: "snap-1",
  sessionId: "session-1",
  boxId: "box-1",
  turnId: "turn-1",
  snapshotSeq: 1,
  storageKey,
  uploadUrl: "https://storage.example.test/upload",
  uploadExpiresAt: "2026-12-20T12:00:00Z",
});

test("a ledger stored before channel 57 loads with its pack replies retired as SnapshotNotStored and its snapshot requests captured, at the same seqs", () => {
  const storage = new Storage(migratedDatabase(MIGRATIONS));
  const db = durableDb(storage as never, hostSchema);
  const stored = [
    { type: "Frame", seq: 7, ack: 3, message: { type: "SnapshotPackUploads", snapshotId: "snap-0", part: 1 } },
    { type: "Frame", seq: 8, ack: 3, message: request("tenant/session-1/snapshots/00000001-snap-1") },
    { type: "Frame", seq: 9, ack: 3, message: request("tenant/session-1/layer/00000002-snap-1") },
    { type: "Frame", seq: 10, ack: 3, message: { type: "TurnCancel", turnId: "turn-1" } },
  ];
  db.insert(hostSchema.ledger)
    .values({ ledgerId: 1, received: 0, sent: 10, unacked: JSON.stringify(stored) })
    .run();

  const ledger = new HostLedger(db).load();

  assert.equal(ledger.sent, 10);
  assert.deepEqual(
    ledger.unacked.map(({ seq, ack }) => [seq, ack]),
    [
      [7, 3],
      [8, 3],
      [9, 3],
      [10, 3],
    ],
  );
  assert.deepEqual(
    ledger.unacked.map(({ message }) => message),
    [
      { type: "SnapshotNotStored", snapshotId: "snap-0", reason: "Rejected" },
      { ...request("tenant/session-1/snapshots/00000001-snap-1"), capture: "Work" },
      { ...request("tenant/session-1/layer/00000002-snap-1"), capture: "Layer" },
      { type: "TurnCancel", turnId: "turn-1" },
    ],
  );
});
