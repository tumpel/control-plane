import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { planTurnQuery, turnPage } from "../src/metrics-query.ts";
import { dataPointOf } from "../src/metrics-sink.ts";
import { metricPointsOf } from "../src/metrics-store.ts";

test("a read returns the turn points stored under the tenant's index and the new ones under the turn index", () => {
  const at = "2026-11-16T10:00:00Z";
  const db = new DatabaseSync(":memory:");
  db.function("toDateTime", (seconds) => seconds);
  db.function("startsWith", (text, prefix) => Number(String(text).startsWith(String(prefix))));
  db.function("format", { varargs: true }, (_, ...parts) => parts.join("|"));
  db.aggregate("argMax", { start: "", varargs: true, step: (_, value) => value });
  const blobs = Array.from({ length: 12 }, (_, index) => `blob${index + 1}`);
  const columns = ["index1", ...blobs, "double1", "double2", "double3", "double4", "timestamp", "_sample_interval"];
  db.exec(`CREATE TABLE tumpel_metrics (${columns.join(", ")})`);
  const insert = db.prepare(`INSERT INTO tumpel_metrics VALUES (${columns.map(() => "?").join(", ")})`);
  const turn = (turnId: string, value: number) => ({
    metric: "turn.cost",
    at,
    value,
    dimensions: { harness: "Pi" },
    turnId,
    sessionId: "session-1",
  });
  const sample = { metric: "host.cpu.busy", at, value: 1, dimensions: { hostId: "host-1" } };
  const written = metricPointsOf("tenant-1", { instruments: [], samples: [sample], turns: [turn("new", 2)] });
  const [old] = metricPointsOf("tenant-1", { instruments: [], samples: [], turns: [turn("old", 1)] });
  const foreign = metricPointsOf("tenant-2", { instruments: [], samples: [], turns: [turn("foreign", 3)] });
  assert.ok(old);
  assert.deepEqual(
    written.map(({ index }) => index),
    ["tenant-1", "turn:tenant-1"],
  );
  for (const point of [...written, ...foreign, { ...old, index: "tenant-1" }]) {
    const { indexes, blobs, doubles } = dataPointOf(point);
    insert.run(...indexes, ...blobs, ...doubles, Date.parse(at) / 1000, 1);
  }

  const window = { from: at, to: "2026-11-16T11:00:00Z" };
  const turns = planTurnQuery({ dataset: "tumpel_metrics", tenantId: "tenant-1" }, "turn.cost", window);
  assert.ok(turns.ok);
  assert.deepEqual(
    turnPage(db.prepare(turns.value.sql).all(), window, turns.value).points.map(({ turnId }) => turnId),
    ["new", "old"],
  );
});
