import assert from "node:assert/strict";
import { test } from "node:test";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

test("a failed pause push backs off for ten durable retries and records its terminal failure", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const session = await world.startSession({ prompt: "watch the release", tags: ["role:foreman"] });
  const subscription = await world.subscribe(session, {
    prompt: "handle release events",
    goal: "the release is finished",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: {
      endpoint: "https://push.scenario.test/always-fails",
      keys: {
        p256dh: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url"),
        auth: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"),
      },
      events: ["TurnCompleted"],
    },
    now: Date.now(),
  });
  const posts: number[] = [];
  const errors: string[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    posts.push(Date.now());
    return new Response(null, { status: 500 });
  });
  t.mock.method(console, "error", (line: string) => errors.push(line));
  const pending = () =>
    world
      .tenantSql()
      .exec<{ attempts: number; due_at: number }>("SELECT attempts, due_at FROM push_deliveries")
      .toArray()
      .map((row) => ({ ...row }));

  await world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: Date.now(),
  });
  assert.equal(posts.length, 1);
  const eventId = Number(world.tenantSql().exec("SELECT event_id FROM push_deliveries").one().event_id);
  assert.deepEqual(pending(), [{ attempts: 1, due_at: (posts[0] ?? 0) + 30_000 }]);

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
    assert.ok(written <= (retry === 10 ? 4 : 2), `push retry ${retry} wrote ${written} rows and indexes`);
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
