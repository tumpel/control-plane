import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { newLine } from "../../control-plane-test/test/channel.ts";
import { completeTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { env, harness, RESULT } from "./hosted-tenant.ts";
import { openSigned } from "./signed-tenant.ts";

after(() => harness.close());

const ORDER_MS = 3_000;

const atOnce = async (answered: Promise<unknown>): Promise<void> =>
  assert.equal(
    await Promise.race([answered.then(() => "answered"), pause(ORDER_MS - 500, "still waiting")]),
    "answered",
  );

test("a host that gives back a turn is answered while the next host stays silent, and that host gets the turn", async () => {
  const { dial, connect, startNow, tenant } = await openSigned("gives-back", ["gives-back", "silent"]);
  const host = await dial();
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(host, sessionId);
  const line = newLine();
  const next = await connect("silent", [], line);
  line.answers = false;
  await tenant().takeQueued();

  const failedAt = new Date().toISOString();
  await atOnce(
    assert.rejects(
      host.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt }),
      /not offered to it/,
    ),
  );
  assert.deepEqual(
    (await tenant().takeQueued()).flatMap(({ work }) => (work.type === "SessionStepDue" ? [work.sessionId] : [])),
    [sessionId],
  );

  line.answers = true;
  const given = next.next("TurnStart");
  while ((await Promise.race([given, pause(200)])) === undefined) await next.beat({ sessionIds: [], turnIds: [] });
  assert.equal((await given).turnId, turnId);
});

test("a host is answered while another session of it has a question that waits", async () => {
  const { connect, startNow, send, store } = await openSigned("asks");
  const line = newLine();
  const host = await connect("asks", [], line);
  const asking = await goTurn(host, (await startNow()).sessionId);
  await send(asking.sessionId, "next");
  await host.ready(asking.sessionId, asking.boxId);
  const other = await goTurn(host, (await startNow()).sessionId);
  await store(`UPDATE session_records SET state = 'Idle' WHERE session_id = '${asking.sessionId}'`);
  line.answers = false;
  await atOnce(completeTurn(other, host));
});

test("a host is answered while a viewer of the transcript stays silent", async () => {
  const { dial, startNow, turnOf } = await openSigned("viewed");
  const host = await dial();
  const { turnId } = await goTurn(host, (await startNow()).sessionId);
  await env.EVENTS.getByName("viewed").holdLines();
  await atOnce(host.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: [RESULT] }));
  await host.send({ type: "TurnComplete", turnId, lastLineSeq: 1, completedAt: new Date().toISOString() });
  assert.equal((await turnOf(turnId)).state, "Running");
});
