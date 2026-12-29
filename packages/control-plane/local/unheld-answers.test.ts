import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { newLine } from "../../control-plane-test/test/channel.ts";
import { completeTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { env, harness, personToken, planFor, RESULT } from "./hosted-tenant.ts";
import { follow, openSigned, storeSnapshot } from "./signed-tenant.ts";

after(() => harness.close());

const ORDER_MS = 3_000;
const LIFETIME_MS = 20_000;
const NOTHING_HELD = { sessionIds: [], turnIds: [] };

const atOnce = async <Answer>(answered: Promise<Answer>): Promise<Answer> =>
  Promise.race([
    answered,
    pause(ORDER_MS - 500).then(() => {
      throw new Error("still waiting");
    }),
  ]);

test("a host that gives back a turn is answered while the next host stays silent, and the queue gives that host the turn", async () => {
  const { dial, connect, startNow } = await openSigned("gives-back", ["gives-back", "silent"]);
  const host = await dial();
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(host, sessionId);
  const [asked, speaks] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const line = newLine();
  line.beforeRead = () => {
    asked.resolve();
    return speaks.promise;
  };
  const next = await connect("silent", [], line);

  const failedAt = new Date().toISOString();
  const givenBack = host.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  await atOnce(assert.rejects(givenBack, /not offered to it/));
  await atOnce(asked.promise);
  speaks.resolve();
  assert.equal((await atOnce(next.next("TurnStart"))).turnId, turnId);
});

test("a turn that its host gives back twice at once moves to one other box", async () => {
  const { tenant, connect, dial, startNow, store } = await openSigned("twice", ["twice", "takes"]);
  const host = await dial();
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(host, sessionId);
  await connect("takes", []);
  const failedAt = new Date().toISOString();
  const giveBack = () =>
    assert.rejects(
      host.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt }),
      /not offered to it/,
    );
  const placed = () => store(`SELECT host_id, box_id FROM turn_records WHERE turn_id = '${turnId}'`);

  await tenant().hold("Fleet");
  const first = giveBack();
  await tenant().reached();
  await giveBack();
  const moved = await placed();
  assert.partialDeepStrictEqual(moved, [{ host_id: "takes" }]);
  await tenant().release();
  await first;
  assert.deepEqual(await placed(), moved);
});

test("a host is answered while another session of it has a question that waits", async () => {
  const { connect, startNow, send } = await openSigned("asks");
  const line = newLine();
  const host = await connect("asks", [], line);
  const asking = await goTurn(host, (await startNow()).sessionId);
  const other = await goTurn(host, (await startNow()).sessionId);
  await send(asking.sessionId, "next");
  await host.ready(asking.sessionId, asking.boxId);
  line.answers = false;
  await completeTurn(asking, host);
  await storeSnapshot(host);
  await atOnce(completeTurn(other, host));
  line.answers = true;
  assert.equal((await goTurn(host, asking.sessionId, asking.boxId)).prompt, "next");
});

test("a host is answered while a viewer waits for the lines, and the viewer gets them", async (t) => {
  const { dial, startNow } = await openSigned("viewed");
  const host = await dial();
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(host, sessionId);
  const viewer = await follow(await personToken("viewed"), sessionId);
  t.after(viewer.close);
  const events = env.EVENTS.getByName("viewed");
  await events.holdLines();
  await atOnce(host.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: [RESULT] }));
  assert.deepEqual(viewer.appended, []);
  await events.releaseLines();
  assert.deepEqual(
    (await atOnce(viewer.first)).page.lines.map(({ text }) => text),
    [RESULT],
  );
});

test("a turn that ends in the request of another host gets its prompt from its own host later", async () => {
  const { tenant, connect, dial, startNow, call, turnOf } = await openSigned("reports", ["reports", "keeps"]);
  const line = newLine();
  const keeper = await connect("keeps", [], line);
  const lead = await goTurn(keeper, (await startNow()).sessionId);
  const { subscription } = await planFor(call, lead.sessionId, { events: ["TurnCompleted"], lifetimeMs: LIFETIME_MS });
  assert.ok(subscription);
  const crew = await goTurn(keeper, (await startNow()).sessionId);
  await completeTurn(crew, keeper);
  await storeSnapshot(keeper);
  await tenant().wakeSubscription({ type: "WakeSubscription", subscriptionId: subscription.subscriptionId });
  const [waiting] = line.turns.values();
  assert.ok(waiting);

  const host = await dial();
  line.answers = false;
  await tenant().pass(LIFETIME_MS);
  await atOnce(host.beat(NOTHING_HELD));
  assert.equal((await turnOf(waiting.turnId)).state, "Failed");
  const held = { sessionIds: [lead.sessionId], turnIds: [lead.turnId] };
  await atOnce(keeper.beat(held));
  await assert.rejects(tenant().reset());
  line.answers = true;
  await keeper.beat(held);
  await atOnce(keeper.next("TurnStop"));
  assert.equal((await turnOf(waiting.turnId)).prompt, waiting.prompt);
});
