import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createTestHarness, unstable_readConfig } from "wrangler";
import type { OutsideCallEnd, Work, WorkMessage } from "../../control-plane/src/work.ts";

type Seen = { ended: OutsideCallEnd[]; dead: WorkMessage[]; wakes: number };
type Env = {
  TENANT: { getByName(name: string): { seen(): Promise<Seen> } };
  WORK: { send(message: WorkMessage): Promise<void> };
};

const TRIES = 2;
const DEAD = "dead";
const compatibility_date = "2026-10-01";

const received: string[] = [];
const receiver = createServer((incoming, outgoing) => {
  received.push(incoming.url ?? "");
  outgoing.writeHead(incoming.url === "/refuses" ? 500 : 204).end();
});
await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));

const root = fileURLToPath(new URL("..", import.meta.url));
const config = unstable_readConfig({ config: `${root}/wrangler.jsonc` });
const [consumer] = config.queues.consumers ?? [];
assert.ok(consumer);
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        name: "tumpel-control-plane",
        main: "test/tenant.ts",
        compatibility_date,
        vars: { RECEIVER: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}` },
        durable_objects: { bindings: [{ name: "TENANT", class_name: "Tenant" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Tenant"] }],
        queues: {
          producers: [{ binding: "WORK", queue: consumer.queue }],
          consumers: [{ queue: DEAD, max_batch_timeout: 0 }],
        },
      },
    },
    {
      config: {
        ...config,
        triggers: { crons: [] },
        vars: { TRIES },
        queues: { consumers: [{ ...consumer, max_retries: TRIES - 1, dead_letter_queue: DEAD, max_batch_timeout: 0 }] },
      },
    },
  ],
});
after(async () => {
  receiver.close();
  await harness.close();
});
await harness.listen();
const env = (await harness.getWorker("tumpel-control-plane").getEnv()) as Env;

const deliver = async (tenantId: string, work: Work, settled: (seen: Seen) => boolean): Promise<Seen> => {
  await env.WORK.send({ workId: "work", tenantId, work });
  for (;;) {
    const seen = await env.TENANT.getByName(tenantId).seen();
    if (settled(seen)) return seen;
    await pause(100);
  }
};

const webhook = (webhookEndpointId: string): Work => ({ type: "CallWebhook", webhookEndpointId, eventId: 7 });

test("both environments count as many tries as their queues give", () => {
  for (const name of [undefined, "dev"]) {
    const { vars, queues } = unstable_readConfig({ config: `${root}/wrangler.jsonc`, env: name });
    for (const { max_retries } of queues.consumers ?? []) assert.equal(vars.TRIES, Number(max_retries) + 1);
  }
});

test("a call that keeps failing is tried again, reported as the last try, and goes to the dead letter queue", async () => {
  const work = webhook("refuses");
  const { ended, dead } = await deliver("refused", work, ({ dead }) => dead.length > 0);
  const end = { kind: "Answered", status: 500 };
  assert.deepEqual(ended, [
    { work, end, lastTry: false },
    { work, end, lastTry: true },
  ]);
  assert.deepEqual(dead, [{ workId: "work", tenantId: "refused", work }]);
  assert.equal(received.filter((path) => path === "/refuses").length, TRIES);
});

test("a call that works is reported and done", async () => {
  const work = webhook("takes");
  const { ended } = await deliver("taken", work, ({ ended }) => ended.length > 0);
  assert.deepEqual(ended, [{ work, end: { kind: "Answered", status: 204 }, lastTry: false }]);
});

test("a wake that the tenant refuses is tried again", async () => {
  const wake: Work = { type: "WakeSubscription", subscriptionId: "subscription" };
  const { dead } = await deliver("woken", wake, ({ wakes }) => wakes === TRIES);
  assert.deepEqual(dead, []);
});
