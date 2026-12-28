import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import type { CallEnd, OutsideCallEnd, TenantWork, Work } from "../../control-plane/src/work.ts";
import worker from "../src/index.ts";

after(() => mock.restoreAll());
mock.method(console, "error", () => undefined);

const WEBHOOK: Work = { type: "CallWebhook", webhookEndpointId: "endpoint", eventId: 7 };
const CALL = { kind: "OutsideCall" as const, url: "https://webhook.invalid/", headers: {}, body: new Uint8Array([1]) };

const deliver = async (work: Work, attempts: number, tenant: Partial<TenantWork>): Promise<number | null | "Acked"> => {
  let settled: number | null | "Acked" = null;
  const message = {
    body: { workId: "work", tenantId: "tenant", work },
    attempts,
    ack: () => {
      settled = "Acked";
    },
    retry: ({ delaySeconds }: { delaySeconds: number }) => {
      settled = delaySeconds;
    },
  };
  const env = { TENANT: { getByName: () => tenant } };
  await worker.queue({ messages: [message] } as never, env as never);
  return settled;
};

const callWebhook = async (answer: () => Promise<Response>, attempts: number) => {
  mock.method(globalThis, "fetch", answer);
  const ended: OutsideCallEnd[] = [];
  const settled = await deliver(WEBHOOK, attempts, {
    outsideCall: async () => CALL,
    outsideCallEnded: async (end) => void ended.push(end),
  });
  return { settled, ended };
};

test("a call that fails is reported and tried again later, and the tenth try is the last", async () => {
  const refused = async () => new Response(null, { status: 500 });
  const end: CallEnd = { kind: "Answered", status: 500 };
  const early = await callWebhook(refused, 3);
  assert.deepEqual(early.ended, [{ work: WEBHOOK, end, lastTry: false }]);
  assert.ok(typeof early.settled === "number" && early.settled >= 10 && early.settled <= 20);
  assert.deepEqual((await callWebhook(refused, 10)).ended, [{ work: WEBHOOK, end, lastTry: true }]);

  const unanswered = await callWebhook(() => Promise.reject(new Error("no route")), 1);
  assert.deepEqual(unanswered.ended[0]?.end, { kind: "Unanswered", detail: "no route" });
  assert.equal(typeof unanswered.settled, "number");
});

test("a call that works is reported and done", async () => {
  const { settled, ended } = await callWebhook(async () => new Response(null, { status: 204 }), 1);
  assert.deepEqual(ended, [{ work: WEBHOOK, end: { kind: "Answered", status: 204 }, lastTry: false }]);
  assert.equal(settled, "Acked");
});

test("a wake that the tenant refuses is tried again", async () => {
  const wake: Work = { type: "WakeSubscription", subscriptionId: "subscription" };
  const settled = await deliver(wake, 1, { wakeSubscription: () => Promise.reject(new Error("reset")) });
  assert.equal(typeof settled, "number");
});
