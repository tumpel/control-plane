import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Schemas } from "../../control-plane-test/test/channel.ts";
import { completeTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { env, harness } from "./hosted-tenant.ts";
import { openSigned } from "./signed-tenant.ts";

after(() => harness.close());

const QUEUE_MESSAGE_BYTES = 128_000;
type Telemetry = Schemas["MetricBatch"];

const BOUND = { timeout: 30_000 };

const open = async (id: string) => {
  const opened = await openSigned(id);
  const host = await opened.dial();
  return { ...opened, host, restart: () => assert.rejects(opened.tenant().reset()) };
};

const measured = async (id: string) => {
  const opened = await open(id);
  const metrics = await harness.getWorker().getDurableObjectStorage("TENANT_METRICS", { name: id });
  return {
    ...opened,
    metrics,
    report: (telemetry: Telemetry) => opened.host.beat({ sessionIds: [], turnIds: [] }, undefined, telemetry),
    declared: async () => (await metrics.exec("SELECT metric FROM metric ORDER BY metric")).map(({ metric }) => metric),
  };
};

const instrumentOf = (metric: string, description = "How long it took") => ({
  metric,
  unit: "s",
  kind: "Turn" as const,
  description,
});

const pointOf = (metric: string, dimensions: Record<string, string>) => ({
  metric,
  at: new Date().toISOString(),
  value: 1,
  dimensions,
  turnId: "turn",
  sessionId: "session",
});

test(
  "the points of a report are on the queue before its answer, and a store that fails gets them again",
  BOUND,
  async () => {
    const { tenant, restart, metrics, report, declared } = await measured("stored-points");
    const names = Array.from({ length: 500 }, (_, at) => `turn.step_${1000 + at}`);
    const telemetry = {
      instruments: names.map((metric) => instrumentOf(metric)),
      samples: [],
      turns: names.map((metric) => pointOf(metric, { model: "é".repeat(256) })),
    };
    const namesIn = (parts: { metrics: unknown }[]) =>
      parts.map((part) => (part.metrics as typeof telemetry).turns.map(({ metric }) => metric).join()).sort();
    await metrics.exec(
      "CREATE TRIGGER refuses BEFORE INSERT ON metric BEGIN SELECT RAISE(ABORT, 'an unknown fault'); END",
    );
    await tenant().failNext("Queue", Number.POSITIVE_INFINITY);
    await assert.rejects(report(telemetry), /heartbeat got 500/);
    await tenant().failNext("Queue", 0);
    await tenant().takeQueued();
    await report(telemetry);
    const queued = await tenant().takeQueued();
    const parts = queued.flatMap(({ work }) => (work.type === "RecordMetrics" ? [work] : []));
    assert.deepEqual(namesIn(parts).join().split(","), names);
    assert.equal(new Set(queued.map(({ workId }) => workId)).size, queued.length);
    for (const message of queued) assert.ok(Buffer.byteLength(JSON.stringify(message)) < QUEUE_MESSAGE_BYTES);

    const failed = await tenant().takeDeliveries(parts.length);
    assert.deepEqual([namesIn(failed), failed.some(({ stored }) => stored)], [namesIn(parts), false]);
    assert.deepEqual(await declared(), []);
    await metrics.exec("DROP TRIGGER refuses");
    await restart();
    const again = await tenant().takeDeliveries(parts.length);
    assert.deepEqual([namesIn(again), again.every(({ stored }) => stored)], [namesIn(parts), true]);
    assert.deepEqual(await declared(), names);

    const [first] = parts;
    assert.ok(first);
    const undeclared = pointOf("turn.undeclared", {});
    await tenant().recordMetrics({ ...first, metrics: { instruments: [], samples: [], turns: [undeclared] } });
    assert.deepEqual(await declared(), names);
  },
);

test("a point that fits no queue message with its declaration is stored with it before the answer", BOUND, async () => {
  const { tenant, restart, report, declared } = await measured("stored-pair");
  const wide = Object.fromEntries(Array.from({ length: 16 }, (_, at) => [`${at}`, "\u0001".repeat(256)]));
  const telemetry = {
    instruments: [instrumentOf("turn.wide", "\u0001".repeat(16_384))],
    samples: [],
    turns: [pointOf("turn.wide", wide)],
  };
  assert.ok(Buffer.byteLength(JSON.stringify(telemetry)) > QUEUE_MESSAGE_BYTES - 8000);
  await report(telemetry);
  const queued = await tenant().takeQueued();
  await restart();
  assert.deepEqual([queued.filter(({ work }) => work.type === "RecordMetrics"), await declared()], [[], ["turn.wide"]]);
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

test(
  "a question asked while the session is busy is answered once it is free, though the tenant restarted",
  BOUND,
  async () => {
    const { tenant, host, startNow, send, store, restart } = await open("stored-question");
    const { sessionId } = await startNow();
    const first = await goTurn(host, sessionId);
    const asked = () => store("SELECT json_extract(asked, '$.boxId') AS boxId FROM line_turns");
    const asksWhileBusy = async (turn: typeof first, prompt: string) => {
      await send(sessionId, prompt);
      await completeTurn(turn, host);
      await tenant().refuseWrites("/prompts/");
      await host.ready(sessionId, first.boxId);
      assert.deepEqual(await asked(), [{ boxId: first.boxId }]);
      await restart();
      const { snapshotId, storageKey } = await host.next("SnapshotRequest");
      await env.STORE.put(storageKey, "snapshot");
      return () => host.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
    };
    const answered = async (prompt: string) => {
      const { offer } = await host.next("TurnGo");
      assert.deepEqual([offer.prompt, offer.boxId, await asked()], [prompt, first.boxId, []]);
      return offer;
    };
    const frees = await asksWhileBusy(first, "next");
    await frees();
    const next = await answered("next");

    const freesAgain = await asksWhileBusy(next, "last");
    await tenant().hold("Row");
    const preparing = assert.rejects(freesAgain());
    await tenant().reached();
    assert.deepEqual(await asked(), []);
    await restart();
    await preparing;
    await freesAgain();
    await host.ready(sessionId, first.boxId);
    await answered("last");
  },
);
