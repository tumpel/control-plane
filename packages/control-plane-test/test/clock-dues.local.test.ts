import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { after, test } from "node:test";
import { fromEnv, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { startOwnTenantRun } from "./own-tenant.ts";
import { listenReceiver } from "./receiver.ts";
import { enrolTestHost } from "./test-host.ts";
import { finishTurn, goTurn } from "./turns.ts";

const LATEST_MS = 10_000;
const ANSWER_MS = 30_000;
const repository = "ct-owner/sandbox";

const run = await startOwnTenantRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

const { secretSets } = await seed(run, profile("session"));
const { dial } = await enrolTestHost(run, "Open", "host", fromEnv("TUMPEL_SUPERVISOR_API_URL"));
const channel = dial();
after(() => channel.close());
await channel.welcome;

test("behind the supervisor API the clock starts a trigger's session, ends a subscription and lets a session go step by step", async () => {
  const events = new EventEmitter();
  const origin = await listenReceiver(({ body }) => {
    const { event, sessionId } = JSON.parse(body.toString());
    events.emit(`${event}/${sessionId}`);
    return 204;
  });
  const told = (event: string, sessionId: string) =>
    once(events, `${event}/${sessionId}`, { signal: AbortSignal.timeout(ANSWER_MS) });
  const { webhookEndpointId } = must(
    await run.api.POST("/v1/webhook-endpoints", {
      body: { url: `${origin}/webhook`, events: ["SubscriptionEnded", "SessionArchived"] },
    }),
    "POST /v1/webhook-endpoints",
  );
  run.ledger.record("WebhookEndpoint", webhookEndpointId);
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
  const stopBox = async (sessionId: string): Promise<void> => {
    const { boxId } = await channel.next("BoxSuspend");
    await channel.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
    await channel.next("BoxTeardown");
    await channel.send({ type: "BoxGone", sessionId, boxId });
  };

  const { sessionId } = must(
    await run.api.POST("/v1/sessions", { body: { ...target, repository, prompt: "First" } }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", sessionId);
  const first = await goTurn(channel, sessionId);
  await channel.next("TurnStart");
  const expiresAt = Date.now() + 8_000;
  must(
    await run.api.POST("/v1/subscriptions", {
      body: {
        sessionId,
        prompt: "The plan",
        goal: "The crew is done",
        events: ["TurnCompleted"],
        crewTags: [`${run.prefix}crew`],
        expiresAt: new Date(expiresAt).toISOString(),
      },
    }),
    "POST /v1/subscriptions",
  );
  const [ended, archived] = [told("SubscriptionEnded", sessionId), told("SessionArchived", sessionId)];
  await finishTurn(first, channel);
  await stopBox(sessionId);
  assert.ok(Date.now() < expiresAt, "the box stopped after the subscription's end");
  await ended;
  await archived;

  const at = Date.now() + 3_000;
  const { triggerId } = must(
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
  run.ledger.record("Trigger", triggerId);
  const { sessionId: startedId } = await channel.next("TurnStart");
  const late = Date.now() - at;
  run.ledger.forget("Trigger", triggerId);
  run.ledger.record("Session", startedId);
  const started = await goTurn(channel, startedId);
  assert.equal(started.prompt, "On time");
  assert.ok(late >= 0 && late < LATEST_MS, `the trigger started its session ${late} ms after its time`);
  const startedArchived = told("SessionArchived", startedId);
  await finishTurn(started, channel);
  await stopBox(startedId);
  await startedArchived;
});
