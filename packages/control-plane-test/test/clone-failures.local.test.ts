import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { done, fromEnv, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { claimTurn, finishTurn, runTurn, type TurnOffer } from "./turns.ts";

const run = await startOwnTenantRun(import.meta.filename);
after(() => run.ledger.clear(run.api));
const { personas } = await seed(run, profile("session"));
const channel = (await enrolTestHost(run, "Open")).dial();
after(() => channel.close());
await channel.welcome;

const REPORTED =
  "cloning https://github.com/ct-owner/sandbox with GITHUB_TOKEN failed (exit status: 128); git reported:";
const UNREACHABLE = `${REPORTED} fatal: unable to access 'https://github.com/ct-owner/sandbox/': Could not resolve host: github.com`;
const MISSING = `${REPORTED} fatal: repository 'https://github.com/ct-owner/sandbox/' not found`;

const start = async (prompt: string): Promise<string> => {
  const { session } = must(
    await run.api.POST("/v1/sessions", {
      body: { personaId: personas.agent?.personaId ?? "", repository: "ct-owner/sandbox", model: "haiku", prompt },
    }),
    "POST /v1/sessions",
  );
  run.ledger.record("Session", session.sessionId);
  return session.sessionId;
};

const failClone = async ({ sessionId, turnId, boxId }: TurnOffer, detail: string) => {
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnRepositoryCloneFailed", turnId, cause: "Other", detail, failedAt });
  assert.equal((await channel.next("BoxDiscard")).boxId, boxId);
  await channel.send({ type: "BoxGone", sessionId, boxId });
};

const read = async (sessionId: string) =>
  must(
    await run.api.GET("/v1/sessions/{sessionId}", { params: { path: { sessionId } } }),
    "GET /v1/sessions/{sessionId}",
  );

test("a subscription's turn that cannot reach the repository host runs again on a new box, and pauses the subscription when it keeps failing", async () => {
  const sessionId = await start("Lead the work");
  const first = await claimTurn(channel);
  const { subscriptionId } = must(
    await run.api.POST("/v1/subscriptions", {
      body: {
        sessionId,
        prompt: "The plan",
        goal: "The issue is closed",
        events: ["SessionIdle"],
        crewTags: [],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    }),
    "POST /v1/subscriptions",
  );
  const subscription = async () =>
    must(
      await run.api.GET("/v1/subscriptions/{subscriptionId}", { params: { path: { subscriptionId } } }),
      "GET /v1/subscriptions/{subscriptionId}",
    );
  await finishTurn(first, channel);

  const delivery = await claimTurn(channel);
  await failClone(delivery, UNREACHABLE);
  const again = await claimTurn(channel);
  assert.deepEqual(
    { sessionId: again.sessionId, prompt: again.prompt, snapshots: again.snapshots.length },
    { sessionId, prompt: delivery.prompt, snapshots: 1 },
  );
  assert.notEqual(again.boxId, delivery.boxId);
  assert.equal((await subscription()).state, "Active");

  await failClone(again, UNREACHABLE);
  const last = await claimTurn(channel);
  await failClone(last, UNREACHABLE);
  const paused = await subscription();
  assert.deepEqual(paused.state === "Paused" && paused.reason, { kind: "DeliveryFailed", turnId: last.turnId });
  const failure = must(
    await run.api.GET("/v1/turns/{turnId}/failure", { params: { path: { turnId: last.turnId } } }),
    "GET /v1/turns/{turnId}/failure",
  );
  assert.equal(failure.reason, "RepositoryUnreachable");
  assert.equal((await read(sessionId)).state, "Stopped");

  const send = async (prompt: string) =>
    must(
      await run.api.POST("/v1/sessions/{sessionId}/turns", { params: { path: { sessionId } }, body: { prompt } }),
      "POST /v1/sessions/{sessionId}/turns",
    );
  await send("Go on");
  const sent = await claimTurn(channel);
  await send("Wait for the turn before you");
  await failClone(sent, UNREACHABLE);
  assert.equal((await runTurn(channel)).prompt, "Wait for the turn before you");
});

test("a session whose repository is missing fails and notifies the person who started it", async (t) => {
  const pushed = Promise.withResolvers<void>();
  const receiver = createServer(
    { cert: readFileSync(fromEnv("TUMPEL_RECEIVER_CERT")), key: readFileSync(fromEnv("TUMPEL_RECEIVER_KEY")) },
    (_incoming, outgoing) => {
      outgoing.writeHead(201).end();
      pushed.resolve();
    },
  );
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  t.after(() => receiver.close());
  const { port } = receiver.address() as AddressInfo;
  const device = createECDH("prime256v1");
  device.generateKeys();
  const { pushSubscriptionId } = must(
    await run.api.POST("/v1/push-subscriptions", {
      body: {
        endpoint: `https://127.0.0.1:${port}/${run.prefix}device`,
        keys: { p256dh: device.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") },
        events: ["SessionFailed"],
      },
    }),
    "POST /v1/push-subscriptions",
  );
  t.after(async () =>
    done(
      await run.api.DELETE("/v1/push-subscriptions/{pushSubscriptionId}", {
        params: { path: { pushSubscriptionId } },
      }),
      "DELETE /v1/push-subscriptions/{pushSubscriptionId}",
    ),
  );

  const sessionId = await start("Fail to clone");
  await failClone(await claimTurn(channel), MISSING);
  await pushed.promise;
  assert.equal((await read(sessionId)).state, "Failed");
});
