import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fromEnv, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { finishTurn, goTurn } from "./turns.ts";

const MINUTE = 60_000;
const LATEST_MS = 10_000;

const run = await startOwnTenantRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

test("behind the supervisor API the clock starts the session of a cron trigger at its minute", {
  timeout: 2 * MINUTE,
}, async () => {
  const { personas } = await seed(run, profile("session"));
  const channel = (await enrolTestHost(run, "Open", "host", fromEnv("TUMPEL_SUPERVISOR_API_URL"))).dial();
  after(() => channel.close());
  await channel.welcome;
  const when = { kind: "Cron" as const, expression: "* * * * *", timeZone: "UTC" };
  const { triggerId } = must(
    await run.api.POST("/v1/triggers", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        model: "haiku",
        name: `${run.prefix}minutely`,
        source: { kind: "Schedule", when, repository: "ct-owner/sandbox" },
        prompt: "On the minute",
      },
    }),
    "POST /v1/triggers",
  );
  run.ledger.record("Trigger", triggerId);
  const { sessionId } = await channel.next("TurnStart");
  const late = Date.now() % MINUTE;
  run.ledger.record("Session", sessionId);
  const started = await goTurn(channel, sessionId);
  assert.equal(started.prompt, "On the minute");
  assert.ok(late < LATEST_MS, `the trigger started its session ${late} ms after the minute`);
  await finishTurn(started, channel);
});
