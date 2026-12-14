import assert from "node:assert/strict";
import { test } from "node:test";
import { ProblemSchema, TenantApiProtocol } from "@tumpel/schemas";
import { LIMITS, World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";
import { claimedForeman, turnToken } from "./trigger-fixtures.ts";

const MINUTE = 60_000;
const START = { repository: "https://github.com/acme/app", model: "opus", prompt: "build" };

const limitWrites = async (world: World, writesPerMinute: number) => {
  const profile = {
    writesPerMinute,
    hostFramesPerMinute: LIMITS.hostFramesPerMinute,
    usage: [{ measure: "RowsWritten", window: "Hour", limit: 1_000_000 }],
  };
  assert.equal((await world.fetch(world.owner, "PUT", "/v1/limits", JSON.stringify(profile))).status, 200);
};

const spendWindow = async (world: World, window: string, writes: number): Promise<string> => {
  await world.tick(MINUTE - (Date.now() % MINUTE));
  for (let write = 0; write < writes; write++) {
    const body = JSON.stringify({ name: `${window}-${write}`, secrets: [] });
    assert.equal((await world.fetch(world.owner, "POST", "/v1/secret-sets", body)).status, 200);
  }
  return new Date(Date.now() + MINUTE).toISOString();
};

const wakes = (world: World) =>
  world
    .tenantSql()
    .exec("SELECT session_id, wake_at FROM rate_limit_wakes ORDER BY wake_at")
    .toArray()
    .map((row) => ({ ...row }));

test("a turn's write refused by the tenant write rate wakes its session once at the reset it was told", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  const start = JSON.stringify({ personaId, ...START });
  await limitWrites(world, 5);

  const reset = await spendWindow(world, "first", 5);
  await world.tick(20_000);
  const personRefused = await world.fetch(world.owner, "POST", "/v1/sessions", start);
  assert.equal(personRefused.status, 429);
  assert.deepEqual(wakes(world), []);
  for (let refused = 0; refused < 2; refused++) {
    const response = await world.fetch(foreman.token, "POST", "/v1/sessions", start);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "40");
    assert.match(ProblemSchema.parse(await response.json()).detail, /more than 5 writing requests in a minute/);
  }
  assert.deepEqual(wakes(world), [{ session_id: foreman.session.sessionId, wake_at: reset }]);
  await host.finishes(foreman.offer);

  await world.tick(Date.parse(reset) - Date.now() - 1);
  assert.equal(await world.alarmStep(), false);
  await world.tick(1);
  assert.ok(await world.alarmStep());
  assert.deepEqual(wakes(world), []);
  const woken = await host.next("TurnOffer");
  assert.equal(woken.sessionId, foreman.session.sessionId);
  assert.match(woken.prompt, /^Tumpel refused your POST \/v1\/sessions at .* The window reset at /);
  const retried = await world.fetch(await turnToken(world, host, woken), "POST", "/v1/sessions", start);
  assert.equal(retried.status, 200, await retried.clone().text());
});

test("a wake refused by a drain keeps its stored retry and sends when the drain clears", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  const start = JSON.stringify({ personaId, ...START });
  await limitWrites(world, 1);
  const reset = await spendWindow(world, "drained", 1);
  const refusedAt = new Date().toISOString();
  assert.equal((await world.fetch(foreman.token, "POST", "/v1/sessions", start)).status, 429);
  await host.finishes(foreman.offer);
  await world.releases.put("deploy-drain.json", JSON.stringify({ drainToken: "drain" }));

  await world.tick(Date.parse(reset) - Date.now());
  assert.ok(await world.alarmStep());
  const retryAt = new Date(Date.parse(reset) + 30_000).toISOString();
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT session_id, wake_at, attempts FROM rate_limit_wakes")
      .toArray()
      .map((row) => ({ ...row })),
    [{ session_id: foreman.session.sessionId, wake_at: reset, attempts: 1 }],
  );
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT session_id, wake_at, due_at FROM rate_limit_wake_retries")
      .toArray()
      .map((row) => ({ ...row })),
    [{ session_id: foreman.session.sessionId, wake_at: reset, due_at: retryAt }],
  );
  assert.equal(host.received("TurnOffer").length, 0);

  await world.releases.delete("deploy-drain.json");
  await world.tick(30_000 - 1);
  assert.equal(await world.alarmStep(), false);
  await world.tick(1);
  assert.ok(await world.alarmStep());
  assert.deepEqual(wakes(world), []);
  const woken = await host.next("TurnOffer");
  assert.equal(woken.sessionId, foreman.session.sessionId);
  assert.equal(
    woken.prompt,
    `Tumpel refused your POST /v1/sessions at ${refusedAt} because the tenant sent more writing requests in a minute than its limit allows, and nothing of it was written. The window reset at ${reset}, so send it again now.`,
  );
  assert.equal((await world.turn(woken.turnId)).state, "Offered");
});

test("wakes of two windows pending across a tenant restart each deliver their own prompt", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  const start = JSON.stringify({ personaId, ...START });
  await limitWrites(world, 5);
  const refusedAt: string[] = [];
  const resets: string[] = [];
  for (const window of ["first", "second"]) {
    resets.push(await spendWindow(world, window, 5));
    refusedAt.push(new Date().toISOString());
    assert.equal((await world.fetch(foreman.token, "POST", "/v1/sessions", start)).status, 429);
  }
  await host.finishes(foreman.offer);

  await world.releases.put("deploy-drain.json", JSON.stringify({ drainToken: "drain" }));
  await world.restartTenant();
  await world.tick(Date.parse(resets[1] ?? "") - Date.now());
  assert.ok(await world.alarmStep());
  const retryAt = new Date(Date.parse(resets[1] ?? "") + 30_000).toISOString();
  assert.deepEqual(
    world
      .tenantSql()
      .exec(
        `SELECT w.session_id, w.wake_at, w.attempts, r.due_at FROM rate_limit_wakes w
         JOIN rate_limit_wake_retries r USING (session_id, wake_at) ORDER BY w.wake_at`,
      )
      .toArray()
      .map((row) => ({ ...row })),
    [0, 1].map((window) => ({
      session_id: foreman.session.sessionId,
      wake_at: resets[window],
      attempts: 1,
      due_at: retryAt,
    })),
  );
  assert.equal(host.received("TurnOffer").length, 0);

  await world.releases.delete("deploy-drain.json");
  await world.tick(30_000);
  assert.ok(await world.alarmStep());
  assert.deepEqual(wakes(world), []);
  const first = await host.next("TurnOffer");
  await host.claims(first);
  await host.finishes(first);
  const second = await host.next("TurnOffer");
  assert.deepEqual(
    [first.prompt, second.prompt],
    [0, 1].map(
      (window) =>
        `Tumpel refused your POST /v1/sessions at ${refusedAt[window]} because the tenant sent more writing requests in a minute than its limit allows, and nothing of it was written. The window reset at ${resets[window]}, so send it again now.`,
    ),
  );
});

test("a stop cancels a pending wake, a write admitted after the stop stores none, and the alarm offers no turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  await limitWrites(world, 1);
  await spendWindow(world, "pending", 1);
  assert.equal(
    (await world.fetch(foreman.token, "POST", "/v1/sessions", JSON.stringify({ personaId, ...START }))).status,
    429,
  );
  assert.equal(wakes(world).length, 1);

  await spendWindow(world, "stop", 0);
  const stop = await world.fetch(world.owner, "POST", `/v1/sessions/${foreman.session.sessionId}/stop?cancelTurn=true`);
  assert.equal(stop.status, 200);
  assert.deepEqual(wakes(world), []);
  const waker = { sessionId: foreman.session.sessionId, turnId: foreman.offer.turnId, action: "POST /v1/sessions" };
  const request = { tenantApiVersion: TenantApiProtocol.Version, operation: "startSession", input: {} };
  const late = await world.tenantRpc().handleForTenant(request, 1, waker);
  assert.match(String((late as { writeRateLimited: string }).writeRateLimited), /more than 1 writing requests/);
  assert.deepEqual(wakes(world), []);
  await world.tick(MINUTE);
  await world.alarmStep();
  assert.equal(host.received("TurnOffer").length, 0);
});

test("a write refused after its turn completed still wakes the session once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  await limitWrites(world, 1);
  const reset = await spendWindow(world, "completed", 1);
  await host.finishes(foreman.offer);

  const waker = { sessionId: foreman.session.sessionId, turnId: foreman.offer.turnId, action: "POST /v1/sessions" };
  const request = { tenantApiVersion: TenantApiProtocol.Version, operation: "startSession", input: {} };
  const late = await world.tenantRpc().handleForTenant(request, 1, waker);
  assert.match(String((late as { writeRateLimited: string }).writeRateLimited), /more than 1 writing requests/);
  assert.deepEqual(wakes(world), [{ session_id: foreman.session.sessionId, wake_at: reset }]);

  await world.tick(Date.parse(reset) - Date.now());
  assert.ok(await world.alarmStep());
  assert.deepEqual(wakes(world), []);
  const woken = await host.next("TurnOffer");
  assert.equal(woken.sessionId, foreman.session.sessionId);
  assert.match(woken.prompt, /^Tumpel refused your POST \/v1\/sessions at /);
  await world.tick(MINUTE);
  await world.alarmStep();
  assert.equal(host.received("TurnOffer").length, 0);
});
