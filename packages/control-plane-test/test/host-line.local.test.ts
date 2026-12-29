import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fromEnv, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { finishTurn, goTurn } from "./turns.ts";

const ANSWER_MS = 3_000;
const LATE_MS = 1_500;

const run = await startOwnTenantRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

const turnPath = (turnId: string) => ({ params: { path: { turnId } } });

test("the prompts for a busy session wait on its host, survive its restart, and are read, stopped and steered there", async () => {
  const { personas } = await seed(run, profile("session"));
  const personaId = personas.agent?.personaId ?? "";
  const host = await enrolTestHost(run, "Open", "host", fromEnv("TUMPEL_SUPERVISOR_API_URL"));
  const before = host.dial();
  after(() => before.close());
  await before.welcome;
  const start = () =>
    run.api.POST("/v1/sessions", {
      body: { personaId, repository: "ct-owner/sandbox", model: "haiku", prompt: "first" },
    });
  const { session } = must(await start(), "POST /v1/sessions");
  const { sessionId } = session;
  run.ledger.record("Session", sessionId);
  const send = async (prompt: string): Promise<string> =>
    must(
      await run.api.POST("/v1/sessions/{sessionId}/turns", { params: { path: { sessionId } }, body: { prompt } }),
      "POST /v1/sessions/{sessionId}/turns",
    ).turnId;
  const read = async (turnId: string) =>
    must(await run.api.GET("/v1/turns/{turnId}", turnPath(turnId)), "GET /v1/turns/{turnId}");

  const first = await goTurn(before, sessionId);
  assert.equal((await read(first.turnId)).state, "Running");
  const [one, two, dropped] = [await send("one"), await send("two"), await send("dropped")];
  assert.equal((await read(two)).prompt, "two");
  must(await run.api.POST("/v1/turns/{turnId}/cancel", turnPath(dropped)), "POST /v1/turns/{turnId}/cancel");
  await before.next("TurnStop");
  assert.deepEqual([...host.line.turns.keys()], [one, two]);
  assert.equal((await read(dropped)).prompt, "dropped");

  const steer = { ...turnPath(first.turnId), body: { prompt: "left" } };
  must(await run.api.POST("/v1/turns/{turnId}/steers", steer), "POST /v1/turns/{turnId}/steers");
  assert.equal((await before.next("TurnSteer")).prompt, "left");
  await finishTurn(first, before);
  before.close();

  const channel = host.dial(undefined, undefined, before.received());
  after(() => channel.close());
  await channel.welcome;
  const both = await goTurn(channel, sessionId, first.boxId);
  assert.equal(both.turnId, one);
  host.line.answers = false;
  const unanswered = await run.api.POST("/v1/turns/{turnId}/steers", { ...turnPath(one), body: { prompt: "right" } });
  host.line.answers = true;
  const { items } = must(await run.api.GET("/v1/turns/{turnId}/steers", turnPath(one)), "GET steers");
  assert.deepEqual([unanswered.response.status, items[0]?.state], [409, "Pending"]);
  assert.match(unanswered.error?.detail ?? "", new RegExp(`steer ${items[0]?.steerId} may still reach turn ${one}`));
  assert.match(both.prompt, /one[\s\S]*two/);
  assert.equal((await read(two)).state, "Failed");
  await finishTurn(both, channel);
  assert.equal((await read(one)).state, "Completed");

  host.line.answers = false;
  const asked = Date.now();
  const { response, error } = await start();
  assert.ok(Date.now() - asked < ANSWER_MS + LATE_MS);
  assert.equal(response.status, 409);
  assert.match(error?.detail ?? "", /did not take the prompt within 3 seconds/);
});
