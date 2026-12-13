import assert from "node:assert/strict";
import { test } from "node:test";
import { ProblemSchema } from "@tumpel/schemas";
import { LIMITS, World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";
import { claimedForeman, turnToken } from "./trigger-fixtures.ts";

const MINUTE = 60_000;

test("a turn's write refused for the write rate wakes its session once at the window reset", async (t) => {
  const world = await World.open({
    limits: { ...LIMITS, writesPerMinute: 5, ceiling: { ...LIMITS.ceiling, writesPerMinute: 5 } },
  });
  t.after(() => world.close());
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
      .exec("SELECT session_id, wake_at FROM rate_limit_wakes")
      .toArray()
      .map((row) => ({ ...row }));
  await world.tick(MINUTE - (Date.now() % MINUTE));
  const reset = Date.now() + MINUTE;
  for (const name of ["one", "two", "three", "four", "five"]) {
    const spent = await world.fetch(world.owner, "POST", "/v1/secret-sets", JSON.stringify({ name, secrets: [] }));
    assert.equal(spent.status, 200);
  }

  const personRefused = await world.fetch(world.owner, "POST", "/v1/sessions", start);
  assert.equal(personRefused.status, 429);
  assert.deepEqual(wakes(), []);
  for (let refused = 0; refused < 2; refused++) {
    const response = await world.fetch(foreman.token, "POST", "/v1/sessions", start);
    assert.equal(response.status, 429);
    assert.equal(ProblemSchema.parse(await response.json()).code, "RateLimited");
  }
  assert.deepEqual(wakes(), [{ session_id: foreman.session.sessionId, wake_at: new Date(reset).toISOString() }]);
  await host.finishes(foreman.offer);

  await world.tick(reset - Date.now() - 1);
  assert.equal(await world.alarmStep(), false);
  await world.tick(1);
  assert.ok(await world.alarmStep());
  assert.deepEqual(wakes(), []);
  const woken = await host.next("TurnOffer");
  assert.equal(woken.sessionId, foreman.session.sessionId);
  assert.match(woken.prompt, /^Tumpel refused your startSession write at .* The window reset at /);
  const retried = await world.fetch(await turnToken(world, host, woken), "POST", "/v1/sessions", start);
  assert.equal(retried.status, 200, await retried.clone().text());
});
