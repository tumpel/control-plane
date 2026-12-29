import "../../control-plane-test/npm-scripts/receiver-certificate.mjs";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { after, type TestContext, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { CloseCode } from "@tumpel/schemas";
import type { Channel, HostMessage } from "../../control-plane-test/test/channel.ts";
import { listenReceiver } from "../../control-plane-test/test/receiver.ts";
import type { SendPush } from "../src/work.ts";
import {
  type Address,
  env,
  harness,
  isDead,
  openTenant,
  planFor,
  QUEUE_TRIES,
  RESULT,
  supervisorApi,
} from "./hosted-tenant.ts";

const posts: string[] = [];
const refusing = new Set<string>();
const receiverOrigin = await listenReceiver(({ path }) => {
  posts.push(path);
  return refusing.has(path) ? 500 : 204;
});

after(() => harness.close());

const until = async (holds: () => Promise<boolean>): Promise<void> => {
  while (!(await holds())) await pause(100);
};

const openListeners = async (t: TestContext, id: string) => {
  const opened = await openTenant(id, [id]);
  const { call, store, runTurn, connect } = opened;
  await store("UPDATE personas SET tumpel_mcp = 1");
  let channel = await connect(id, [], 0, { origin: supervisorApi });
  t.after(() => channel.close());
  await runTurn("lead", id, 64);
  await runTurn("crew", id, 64);
  const { subscription } = await planFor(call, "lead", { events: ["TurnCompleted", "TurnFailed"] });
  assert.ok(subscription);
  const { endpoint } = (await call("createWebhookEndpoint", {
    endpoint: { url: `${receiverOrigin}/webhook/${id}`, events: ["TurnCompleted", "TurnFailed"] },
    now: 1,
  })) as { endpoint: { webhookEndpointId: string } };
  const { subscription: device } = (await call("createPushSubscription", {
    principalId: "principal",
    subscription: {
      endpoint: `${receiverOrigin}/push/${id}`,
      events: ["SessionAtRest", "SubscriptionPaused"],
      keys: {
        p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
        auth: randomBytes(16).toString("base64url"),
      },
    },
    now: 1,
  })) as { subscription: { pushSubscriptionId: string } };
  return {
    ...opened,
    subscriptionId: subscription.subscriptionId,
    webhookEndpointId: endpoint.webhookEndpointId,
    pushSubscriptionId: device.pushSubscriptionId,
    channel: () => channel,
    reconnect: async (through: Address): Promise<void> => {
      channel = await connect(id, ["lead", "crew"], channel.received(), through);
    },
  };
};

const failed = async (): Promise<HostMessage> => ({
  type: "TurnFailed",
  turnId: "crew",
  reason: "HarnessExited",
  detail: "ended",
  failedAt: new Date().toISOString(),
});

const completed = async (channel: Channel): Promise<HostMessage> => {
  await channel.send({ type: "TurnLines", turnId: "crew", firstLineSeq: 1, lines: [RESULT] });
  await channel.send({ type: "TurnComplete", turnId: "crew", lastLineSeq: 1, completedAt: new Date().toISOString() });
  const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
  await env.STORE.put(storageKey, "snapshot");
  return { type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) };
};

for (const [state, ended, kinds] of [
  ["Completed", completed, ["CallWebhook", "SendPush", "WakeSubscription"]],
  ["Failed", failed, ["CallWebhook", "WakeSubscription"]],
] as const) {
  test(`a queue that refuses the work of a ${state} turn gets it when the host sends the end again`, async (t) => {
    const { tenant, store, channel, reconnect } = await openListeners(t, `refused-${state}`);
    const refused = channel();
    const end = await ended(refused);
    await tenant().takeQueued();
    await tenant().failNext("Queue", 2);
    void refused.send(end);
    assert.equal((await refused.closed).code, CloseCode.StoreFailed);
    assert.deepEqual(await store("SELECT state FROM turn_records WHERE turn_id = 'crew'"), [{ state }]);
    assert.deepEqual(await tenant().takeQueued(), []);
    await assert.rejects(tenant().reset());

    await reconnect({ origin: supervisorApi });
    await Promise.all(refused.unacked().map(channel().send));
    const queued = await tenant().takeQueued();
    assert.deepEqual([...new Set(queued.map(({ work }) => work.type))].toSorted(), kinds);
    assert.equal(new Set(queued.map(({ workId }) => workId)).size, queued.length);
  });
}

test("a queue that took its work does not get it again when the other queue refused", async (t) => {
  const { tenant, channel, reconnect } = await openListeners(t, "half");
  const refused = channel();
  const end = await completed(refused);
  const kindsTaken = async () => new Set((await tenant().takeQueued()).map(({ work }) => work.type));
  await tenant().takeQueued();
  await tenant().failNext("Queue");
  void refused.send(end);
  await refused.closed;
  assert.deepEqual(await kindsTaken(), new Set(["CallWebhook", "SendPush"]));
  await reconnect({ origin: supervisorApi });
  await Promise.all(refused.unacked().map(channel().send));
  assert.deepEqual(await kindsTaken(), new Set(["WakeSubscription"]));
});

test("the Worker wakes the session, and gives up a call that keeps failing after its last try", async (t) => {
  const { tenant, call, channel, webhookEndpointId, pushSubscriptionId } = await openListeners(t, "worker");
  const [webhook, push] = ["/webhook/worker", "/push/worker"];
  for (const path of [webhook, push]) refusing.add(path);
  await channel().send(await completed(channel()));
  const queued = await tenant().takeQueued();
  const sent = (type: string) => {
    const message = queued.find(({ work }) => work.type === type);
    assert.ok(message);
    return message;
  };
  const webhookStatus = async () =>
    ((await call("getWebhookEndpoint", { webhookEndpointId })) as { endpoint: { status: object } }).endpoint.status;
  const pushStatus = async () =>
    (
      (await call("listPushSubscriptions", { principalId: "principal" })) as {
        subscriptions: { pushSubscriptionId: string; status: { delivery: string } }[];
      }
    ).subscriptions.find((each) => each.pushSubscriptionId === pushSubscriptionId)?.status.delivery;

  const calls = [sent("CallWebhook"), sent("SendPush")];
  await Promise.all([env.WORK.send(sent("WakeSubscription")), ...calls.map((message) => env.CALLS.send(message))]);
  await until(async () => {
    const { turns } = (await call("listTurns", { sessionId: "lead", limit: 50 })) as { turns: object[] };
    return turns.length === 2;
  });
  await until(async () => (await Promise.all(calls.map(({ workId }) => isDead(workId)))).every(Boolean));
  for (const path of [webhook, push]) assert.equal(posts.filter((each) => each === path).length, QUEUE_TRIES);
  const { delivery, detail } = (await webhookStatus()) as { delivery: string; detail: string };
  assert.deepEqual({ delivery, detail }, { delivery: "Failing", detail: "HTTP 500" });
  assert.equal(await pushStatus(), "Failed");

  refusing.delete(webhook);
  await env.CALLS.send(sent("CallWebhook"));
  await until(async () => ((await webhookStatus()) as { delivery: string }).delivery === "Delivering");
  assert.equal(posts.filter((each) => each === webhook).length, QUEUE_TRIES + 1);
});

test("a person's call is answered while the queue refuses its work, and the next call hands that work over", async (t) => {
  const { tenant, call, turnOf, subscriptionId } = await openListeners(t, "person");
  await tenant().takeQueued();
  await tenant().failNext("Queue");
  await call("pauseSubscription", {
    subscriptionId,
    message: "wait",
    caller: { kind: "Person", principalId: "principal" },
    now: Date.now(),
  });
  assert.deepEqual(await tenant().takeQueued(), []);
  await turnOf("lead");
  assert.deepEqual(
    (await tenant().takeQueued()).map(({ work }) => work.type),
    ["SendPush"],
  );
});

test("a host that goes back to the old address puts only the wake of a plan in a file on the queue", async (t) => {
  const { tenant, store, channel, reconnect } = await openListeners(t, "returned");
  const doorOf = async () => (await store("SELECT behind_supervisor_api AS door FROM host_reports"))[0];
  assert.deepEqual(await doorOf(), { door: 1 });
  channel().close();
  await reconnect({ headers: { "x-tumpel-door": "SupervisorApi" } });
  assert.deepEqual(await doorOf(), { door: 0 });
  await tenant().takeQueued();
  await channel().send(await completed(channel()));
  assert.deepEqual([...new Set((await tenant().takeQueued()).map(({ work }) => work.type))], ["WakeSubscription"]);
});

test("a push is a failure after its last try, and a device the push service forgot gets no more", async (t) => {
  const { tenant, call, channel, pushSubscriptionId } = await openListeners(t, "pushes");
  await channel().send(await completed(channel()));
  const sent = (await tenant().takeQueued()).find(({ work }) => work.type === "SendPush");
  assert.ok(sent);
  const work = sent.work as SendPush;
  const statusOf = async () => {
    const { subscriptions } = (await call("listPushSubscriptions", { principalId: "principal" })) as {
      subscriptions: { pushSubscriptionId: string; status: { delivery: string } }[];
    };
    return subscriptions.find((each) => each.pushSubscriptionId === pushSubscriptionId)?.status.delivery;
  };
  await tenant().outsideCallEnded({ work, end: { kind: "Answered", status: 500 }, lastTry: false });
  assert.equal(await statusOf(), "Delivering");
  await tenant().outsideCallEnded({ work, end: { kind: "Answered", status: 500 }, lastTry: true });
  assert.equal(await statusOf(), "Failed");
  await tenant().outsideCallEnded({ work, end: { kind: "Answered", status: 410 }, lastTry: false });
  assert.equal((await tenant().outsideCall(work)).kind, "NothingToDo");
});

test("waking a session whose events are all read gives it no second turn", async (t) => {
  const { tenant, call, channel, subscriptionId } = await openListeners(t, "twice");
  await channel().send(await completed(channel()));
  const turns = async () => ((await call("listTurns", { sessionId: "lead", limit: 50 })) as { turns: [] }).turns.length;
  assert.equal(await turns(), 1);
  for (const _ of [1, 2]) await tenant().wakeSubscription({ type: "WakeSubscription", subscriptionId });
  assert.equal(await turns(), 2);
});
