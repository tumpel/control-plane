import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { PushService } from "./harness/push.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

test("a failed pause push backs off for ten durable retries and records its terminal failure", async (t) => {
  let releaseFirst = (): void => undefined;
  const firstResponse = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let sends = 0;
  const posts: number[] = [];
  const pushes = await PushService.listen(async () => {
    sends++;
    if (sends === 1) await firstResponse;
    posts.push(Date.now());
    return 500;
  });
  const world = await World.open();
  t.after(async () => {
    releaseFirst();
    await world.close();
    await pushes.close();
  });
  const host = await world.hostOnline("host-1");
  host.quiet();
  const session = await world.startSession({ prompt: "watch the release", tags: ["role:foreman"] });
  const subscription = await world.subscribe(session, {
    prompt: "handle release events",
    goal: "the release is finished",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const device = await pushes.device("always-fails");
  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: { ...device, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));
  const pending = () =>
    world
      .tenantSql()
      .exec<{ attempts: number; due_at: number }>("SELECT attempts, due_at FROM push_deliveries")
      .toArray()
      .map((row) => ({ ...row }));

  const pauseStarted = Date.now();
  const pausing = world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: pauseStarted,
  });
  for (let turns = 0; pushes.received.length === 0 && turns < 1_000; turns++) await nextTurn();
  assert.equal(pushes.received.length, 1);
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, pauseStarted + 10_000);
  assert.equal(await world.alarmStep(), false);
  mock.timers.tick(5_000);
  releaseFirst();
  await pausing;
  assert.equal(posts.length, 1);
  assert.ok((posts[0] ?? 0) >= pauseStarted + 5_000);
  const eventId = Number(world.tenantSql().exec("SELECT event_id FROM push_deliveries").one().event_id);
  const firstRetry = { attempts: 1, due_at: (posts[0] ?? 0) + 30_000 };
  assert.deepEqual(pending(), [firstRetry]);

  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: { ...device, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  assert.deepEqual(pending(), [firstRetry]);
  assert.equal(posts.length, 1);

  for (let retry = 1; retry <= 10; retry++) {
    const [stored] = pending();
    assert.ok(stored);
    assert.equal(stored.attempts, retry);
    if (retry === 4) await world.restartTenant();
    await world.tick(stored.due_at - Date.now() - 1);
    assert.equal(await world.alarmStep(), false);
    await world.tick(1);
    const writes = world.tenantRowsWritten();
    assert.ok(await world.alarmStep());
    assert.equal(posts.length, retry + 1);
    const written = world.tenantRowsWritten() - writes;
    assert.equal(written, retry === 10 ? 6 : 3, `push retry ${retry} wrote ${written} rows and indexes`);
    if (retry < 10) {
      assert.deepEqual(pending(), [{ attempts: retry + 1, due_at: (posts[retry] ?? 0) + 30_000 * 2 ** retry }]);
    }
  }

  assert.deepEqual(pending(), []);
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT event_id, detail, failed_at FROM push_delivery_failures")
      .toArray()
      .map((row) => ({ ...row })),
    [
      {
        event_id: eventId,
        detail: "the push service still failed after 10 retries: HTTP 500",
        failed_at: posts[10],
      },
    ],
  );
  assert.match(errors.at(-1) ?? "", new RegExp(`dropped event ${eventId}: .*after 10 retries: HTTP 500`));
  await world.restartTenant();
  await world.tick(30_000 * 2 ** 10);
  assert.equal(await world.alarmStep(), false);
  assert.equal(posts.length, 11);
});
