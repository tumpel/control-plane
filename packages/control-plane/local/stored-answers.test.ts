import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { completeTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { env, harness } from "./hosted-tenant.ts";
import { openSigned } from "./signed-tenant.ts";

after(() => harness.close());

const QUEUE_MESSAGE_BYTES = 128_000;

const open = async (id: string) => {
  const opened = await openSigned(id);
  return { ...opened, host: await opened.dial(), restart: () => assert.rejects(opened.tenant().reset()) };
};

test("the points of a report are on the queue before its answer, and a store that fails gets them again", async () => {
  const { tenant, host, restart } = await open("stored-points");
  const instrument = { unit: "s", kind: "Turn" as const, description: "How long it took" };
  const points = Array.from({ length: 500 }, (_, at) => ({
    metric: `turn.step_${at % 2}`,
    at: new Date().toISOString(),
    value: at,
    dimensions: { model: "é".repeat(256) },
    turnId: "turn",
    sessionId: "session",
  }));
  const telemetry = {
    instruments: ["turn.step_0", "turn.step_1"].map((metric) => ({ metric, ...instrument })),
    samples: [],
    turns: points,
  };
  const report = () => host.beat({ sessionIds: [], turnIds: [] }, undefined, telemetry);
  const metrics = await harness.getWorker().getDurableObjectStorage("TENANT_METRICS", { name: "stored-points" });
  const declared = () => metrics.exec("SELECT metric FROM metric ORDER BY metric");
  await metrics.exec(
    "CREATE TRIGGER refuses BEFORE INSERT ON metric BEGIN SELECT RAISE(ABORT, 'an unknown fault'); END",
  );
  await tenant().failNext("Queue", Number.POSITIVE_INFINITY);
  await assert.rejects(report(), /heartbeat got 500/);
  await tenant().failNext("Queue", 0);
  await tenant().takeQueued();
  await report();
  const queued = await tenant().takeQueued();

  const works = queued.flatMap(({ work }) => (work.type === "RecordMetrics" ? [work] : []));
  const sent = works.flatMap(({ metrics }) => (metrics as typeof telemetry).turns.map(({ value }) => value));
  assert.deepEqual(
    sent,
    points.map(({ value }) => value),
  );
  assert.equal(new Set(queued.map(({ workId }) => workId)).size, queued.length);
  for (const message of queued) assert.ok(Buffer.byteLength(JSON.stringify(message)) < QUEUE_MESSAGE_BYTES);

  const tried: string[] = [];
  while (tried.length < works.length) {
    await pause(50);
    tried.push(...(await tenant().takeHeard()).filter((type) => type === "RecordMetrics"));
  }
  assert.deepEqual(await declared(), []);
  await metrics.exec("DROP TRIGGER refuses");
  await restart();
  while ((await declared()).length < 2) await pause(100);
  assert.deepEqual(await declared(), [{ metric: "turn.step_0" }, { metric: "turn.step_1" }]);

  const [first] = works;
  assert.ok(first);
  const undeclared = { ...points[0], metric: "turn.undeclared" };
  await tenant().recordMetrics({ ...first, metrics: { instruments: [], samples: [], turns: [undeclared] } });
});

test("people see that an update waits for an idle host after the tenant restarts", async () => {
  const { host, call, restart } = await open("stored-step");
  const step = {
    fromSha256: "0".repeat(64),
    toSha256: "1".repeat(64),
    releaseVersion: "1.2.3",
    boxesRunning: 2,
    phase: "WaitingForIdle" as const,
    at: new Date().toISOString(),
  };
  await host.send({ type: "SupervisorUpdateStep", ...step });
  await restart();
  assert.partialDeepStrictEqual(await call("supervisorUpdates", { hostIds: ["stored-step"] }), {
    byHost: { "stored-step": { supervisorUpdateStep: { state: "Reported", step } } },
  });
});

test("a question asked while the session is busy is answered once it is free, though the tenant restarted twice", async () => {
  const { tenant, host, startNow, send, restart, store } = await open("stored-question");
  const { sessionId } = await startNow();
  const first = await goTurn(host, sessionId);
  await send(sessionId, "next");
  await completeTurn(first, host);
  await host.ready(sessionId, first.boxId);
  const asked = () => store("SELECT json_extract(asked, '$.boxId') AS boxId FROM line_turns");
  assert.deepEqual(await asked(), [{ boxId: first.boxId }]);
  await restart();
  const { snapshotId, storageKey } = await host.next("SnapshotRequest");
  await env.STORE.put(storageKey, "snapshot");
  const freed = () => host.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  await tenant().hold("Row");
  const unanswered = assert.rejects(freed());
  await tenant().reached();
  assert.deepEqual(await asked(), []);
  await restart();
  await unanswered;
  await freed();
  const { prompt, boxId } = (await host.next("TurnGo")).offer;
  assert.deepEqual([prompt, boxId], ["next", first.boxId]);
});
