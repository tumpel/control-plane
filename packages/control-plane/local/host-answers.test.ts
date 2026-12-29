import assert from "node:assert/strict";
import { after, test } from "node:test";
import { newLine } from "../../control-plane-test/test/channel.ts";
import { goTurn } from "../../control-plane-test/test/turns.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { harness } from "./hosted-tenant.ts";
import { failure, openLine, PERSON } from "./open-line.ts";

after(() => harness.close());

const ANSWER_MS = 3_000;
const LATE_MS = 1_500;
const _MINUTE = 60_000;

test("a start that its host doesn't answer fails within three seconds and never runs", async (t) => {
  const line = newLine();
  const { call, store, channel } = await openLine(t, "silent", line);
  line.answers = false;
  const asked = Date.now();
  const { started } = (await call("startSession", {
    input: {
      principalId: "principal",
      startedBy: PERSON,
      hosts: [],
      harness: "ClaudeCode",
      harnessVersion: CLAUDE_CODE_VERSION,
      endpoint: "http://api.localhost",
      start: { personaId: "persona", repository: "https://github.com/a/b", prompt: "prompt" },
    },
    now: asked,
  })) as { started: { kind: string } };
  assert.ok(Date.now() - asked < ANSWER_MS + LATE_MS);
  assert.equal(started.kind, "Unplaced");
  assert.deepEqual(await store("SELECT count(*) AS lined FROM line_turns"), [{ lined: 0 }]);
  const [turnId, sessionId] = ["0190a0a0-0000-7000-8000-000000000001", "0190a0a0-0000-7000-8000-000000000002"];
  await channel().send({ type: "TurnReady", sessionId, waiting: [{ turnId, prompt: "prompt" }] });
  assert.deepEqual((await channel().next("TurnNotWanted")).turnIds, [turnId]);
});

test("a steer goes to the host at once, and a stop that its host doesn't answer is told apart", async (t) => {
  const { call, channel, line, startNow } = await openLine(t, "steered");
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(channel(), sessionId);
  const { sent } = (await call("steerTurn", { turnId, steer: { prompt: "left" }, now: Date.now() })) as {
    sent: { kind: string };
  };
  assert.equal(sent.kind, "Sent");
  const { steerId, prompt } = await channel().next("TurnSteer");
  assert.equal(prompt, "left");
  await channel().send({ type: "TurnSteerDelivered", turnId, steerId });

  line.answers = false;
  const stop = { sessionId, cancelledBy: "a person", now: Date.now() };
  assert.deepEqual(await call("stopSession", stop), {
    stopped: { kind: "CancelUnspoken", turnId, host: "steered" },
  });
});

test("a steer that its host answers too late stays in the list, whether the harness reads it or not", async (t) => {
  const { call, channel, line, startNow, complete } = await openLine(t, "thawing");
  const turn = await goTurn(channel(), (await startNow()).sessionId);
  const { turnId } = turn;
  const thawed = Promise.withResolvers<void>();
  line.beforeRead = () => thawed.promise;
  const asked = Date.now();
  const sent = await call("steerTurn", { turnId, steer: { prompt: "late" }, now: asked });
  assert.ok(Date.now() - asked < ANSWER_MS + LATE_MS);
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), {
    steers: [{ prompt: "late", state: "Pending" }],
  });

  thawed.resolve();
  const { steerId } = await channel().next("TurnSteer");
  assert.deepEqual(sent, { sent: { kind: "HostSilent", host: "thawing", steerId } });
  await channel().send({ type: "TurnSteerDelivered", turnId, steerId });
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), { steers: [{ steerId, state: "Delivered" }] });

  line.answers = false;
  await call("steerTurn", { turnId, steer: { prompt: "never read" }, now: Date.now() });
  await complete(turn);
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), {
    steers: [
      { prompt: "never read", state: "TurnEnded" },
      { prompt: "late", state: "Delivered" },
    ],
  });
  const ends = { events: ["TurnCompleted"], sessionId: null, triggerId: null, afterEventId: 0 };
  assert.partialDeepStrictEqual(await call("listEvents", ends), {
    listed: { page: { events: [{ missedSteers: 1 }] } },
  });
});

test("a steer whose host reconnects before it answers goes out again with the same id", async (t) => {
  const { call, channel, line, startNow, disconnect, reconnect } = await openLine(t, "blinking");
  const { turnId } = await goTurn(channel(), (await startNow()).sessionId);
  const arrived = Promise.withResolvers<void>();
  line.beforeRead = () => {
    arrived.resolve();
    return new Promise(() => undefined);
  };
  const steering = call("steerTurn", { turnId, steer: { prompt: "left" }, now: Date.now() });
  await arrived.promise;
  disconnect();
  line.beforeRead = undefined;
  const { steerId } = await (await reconnect([turnId])).next("TurnSteer");
  await channel().send({ type: "TurnSteerDelivered", turnId, steerId });
  assert.partialDeepStrictEqual(await steering, { sent: { kind: "Sent", steer: { steerId, state: "Delivered" } } });
});

test("a steer that its host takes after the turn ended is refused and counts as missed", async (t) => {
  const { call, channel, line, startNow } = await openLine(t, "ending");
  const { turnId } = await goTurn(channel(), (await startNow()).sessionId);
  const [arrived, thawed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  line.beforeRead = () => {
    arrived.resolve();
    return thawed.promise;
  };
  const steering = call("steerTurn", { turnId, steer: { prompt: "too late" }, now: Date.now() });
  await arrived.promise;
  await channel().send(failure(turnId, "HarnessExited"));
  thawed.resolve();
  assert.deepEqual(await steering, { sent: { kind: "NotRunning", state: "Failed" } });
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), {
    steers: [{ prompt: "too late", state: "TurnEnded" }],
  });
  const ends = { events: ["TurnFailed"], sessionId: null, triggerId: null, afterEventId: 0 };
  assert.partialDeepStrictEqual(await call("listEvents", ends), {
    listed: { page: { events: [{ missedSteers: 1 }] } },
  });
});

test("a steer that its host refuses does not stay in the list", async (t) => {
  const { call, channel, line, startNow } = await openLine(t, "declining");
  const { turnId } = await goTurn(channel(), (await startNow()).sessionId);
  line.refusal = "the harness takes no steer";
  const sent = await call("steerTurn", { turnId, steer: { prompt: "left" }, now: Date.now() });
  assert.deepEqual(sent, { sent: { kind: "Unsupported", detail: "the harness takes no steer" } });
  assert.deepEqual(await call("listSteers", { turnId }), { steers: [], nextCursor: null });
});
