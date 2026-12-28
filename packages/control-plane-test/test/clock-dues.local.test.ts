import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fromEnv, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { claimTurn, finishTurn } from "./turns.ts";

const LATEST_MS = 10_000;

const run = await startOwnTenantRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

test("behind the supervisor API the clock starts a trigger's session, ends a subscription and lets a session go step by step", async () => {
  const { secretSets } = await seed(run, profile("session"));
  const channel = (await enrolTestHost(run, "Open", "host", fromEnv("TUMPEL_SUPERVISOR_API_URL"))).dial();
  after(() => channel.close());
  await channel.welcome;
  const { personaId } = must(
    await run.api.POST("/v1/personas", {
      body: {
        name: `${run.prefix}clocked`,
        harness: "ClaudeCode",
        secretSetId: secretSets.agent?.secretSetId ?? "",
        connectorIds: [],
        tumpelMcp: true,
        sessionLifecycle: { idleSeconds: 1, suspendedSeconds: 1, stoppedSeconds: 1 },
      },
    }),
    "POST /v1/personas",
  );
  run.ledger.record("Persona", personaId);
  const target = { personaId, model: "haiku" };
  const repository = "ct-owner/sandbox";

  const archived = async (sessionId: string): Promise<void> => {
    const { boxId } = await channel.next("BoxSuspend");
    await channel.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
    await channel.next("BoxTeardown");
    await channel.send({ type: "BoxGone", sessionId, boxId });
    const session = { params: { path: { sessionId } } };
    while (must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET session").state !== "Archived")
      await setTimeout(200);
  };

  const { sessionId } = must(
    await run.api.POST("/v1/sessions", { body: { ...target, repository, prompt: "First" } }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", sessionId);
  const first = await claimTurn(channel);
  const { subscriptionId } = must(
    await run.api.POST("/v1/subscriptions", {
      body: {
        sessionId,
        prompt: "The plan",
        goal: "The crew is done",
        events: ["TurnCompleted"],
        crewTags: [`${run.prefix}crew`],
        expiresAt: new Date(Date.now() + 6_000).toISOString(),
      },
    }),
    "POST /v1/subscriptions",
  );
  await finishTurn(first, channel);
  await archived(sessionId);
  const { items } = must(await run.api.GET("/v1/subscriptions"), "GET /v1/subscriptions");
  assert.equal(items.find((each) => each.subscriptionId === subscriptionId)?.state, "Ended");

  const at = Date.now() + 3_000;
  must(
    await run.api.POST("/v1/triggers", {
      body: {
        ...target,
        name: `${run.prefix}once`,
        source: { kind: "Schedule", when: { kind: "At", at: new Date(at).toISOString() }, repository },
        prompt: "On time",
      },
    }),
    "POST /v1/triggers",
  );
  const started = await claimTurn(channel);
  const late = Date.now() - at;
  run.ledger.record("Session", started.sessionId);
  assert.equal(started.prompt, "On time");
  assert.ok(late >= 0 && late < LATEST_MS, `the trigger started its session ${late} ms after its time`);
  await finishTurn(started, channel);
  await archived(started.sessionId);
});
