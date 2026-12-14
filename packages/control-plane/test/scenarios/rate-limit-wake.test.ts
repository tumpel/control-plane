import assert from "node:assert/strict";
import { test } from "node:test";
import { ProblemSchema } from "@tumpel/schemas";
import { LIMITS, World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";
import { claimedForeman, turnToken } from "./trigger-fixtures.ts";

const MINUTE = 60_000;

test("a turn's write refused by the tenant write rate wakes its session once per window at the reset", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const profile = {
    writesPerMinute: 5,
    hostFramesPerMinute: LIMITS.hostFramesPerMinute,
    usage: [{ measure: "RowsWritten", window: "Hour", limit: 1_000_000 }],
  };
  assert.equal((await world.fetch(world.owner, "PUT", "/v1/limits", JSON.stringify(profile))).status, 200);
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  const start = JSON.stringify({
    personaId,
    repository: "https://github.com/acme/app",
    model: "opus",
    prompt: "build",
  });
  const wakes = () =>
    world
      .tenantSql()
      .exec("SELECT session_id, wake_at FROM rate_limit_wakes ORDER BY wake_at")
      .toArray()
      .map((row) => ({ ...row }));
  const spendWindow = async (window: string) => {
    await world.tick(MINUTE - (Date.now() % MINUTE));
    for (const name of ["one", "two", "three", "four", "five"]) {
      const body = JSON.stringify({ name: `${window}-${name}`, secrets: [] });
      assert.equal((await world.fetch(world.owner, "POST", "/v1/secret-sets", body)).status, 200);
    }
    return new Date(Date.now() + MINUTE).toISOString();
  };

  const firstReset = await spendWindow("first");
  const personRefused = await world.fetch(world.owner, "POST", "/v1/sessions", start);
  assert.equal(personRefused.status, 429);
  assert.deepEqual(wakes(), []);
  for (let refused = 0; refused < 2; refused++) {
    const response = await world.fetch(foreman.token, "POST", "/v1/sessions", start);
    assert.equal(response.status, 429);
    assert.match(ProblemSchema.parse(await response.json()).detail, /more than 5 writing requests in a minute/);
  }
  assert.deepEqual(wakes(), [{ session_id: foreman.session.sessionId, wake_at: firstReset }]);

  const secondReset = await spendWindow("second");
  assert.equal((await world.fetch(foreman.token, "POST", "/v1/sessions", start)).status, 429);
  assert.deepEqual(wakes(), [
    { session_id: foreman.session.sessionId, wake_at: firstReset },
    { session_id: foreman.session.sessionId, wake_at: secondReset },
  ]);
  await host.finishes(foreman.offer);

  await world.tick(Date.parse(secondReset) - Date.now());
  assert.ok(await world.alarmStep());
  assert.deepEqual(wakes(), []);
  const woken = await host.next("TurnOffer");
  assert.equal(woken.sessionId, foreman.session.sessionId);
  assert.match(woken.prompt, /^Tumpel refused your POST \/v1\/sessions at .* The window reset at /);
  const retried = await world.fetch(await turnToken(world, host, woken), "POST", "/v1/sessions", start);
  assert.equal(retried.status, 200, await retried.clone().text());
});

test("stopping a session cancels its pending rate-limit wake, so the alarm offers it no turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const profile = {
    writesPerMinute: 1,
    hostFramesPerMinute: LIMITS.hostFramesPerMinute,
    usage: [{ measure: "RowsWritten", window: "Hour", limit: 1_000_000 }],
  };
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  assert.equal((await world.fetch(world.owner, "PUT", "/v1/limits", JSON.stringify(profile))).status, 200);
  const start = JSON.stringify({
    personaId,
    repository: "https://github.com/acme/app",
    model: "opus",
    prompt: "build",
  });
  await world.tick(MINUTE - (Date.now() % MINUTE));
  const spent = JSON.stringify({ name: "spent", secrets: [] });
  assert.equal((await world.fetch(world.owner, "POST", "/v1/secret-sets", spent)).status, 200);
  assert.equal((await world.fetch(foreman.token, "POST", "/v1/sessions", start)).status, 429);
  const count = () => world.tenantSql().exec("SELECT COUNT(*) AS count FROM rate_limit_wakes").one().count;
  assert.equal(count(), 1);

  await host.finishes(foreman.offer);
  await world.tick(MINUTE);
  const stop = await world.fetch(world.owner, "POST", `/v1/sessions/${foreman.session.sessionId}/stop`, "{}");
  assert.equal(stop.status, 200, await stop.clone().text());
  assert.equal(count(), 0);
  await world.alarmStep();
  assert.equal(host.received("TurnOffer").length, 0);
});
