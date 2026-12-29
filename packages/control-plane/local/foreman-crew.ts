import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { newLine } from "../../control-plane-test/test/channel.ts";
import { claimTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import type { TurnFailureReason } from "../src/turn-failures.ts";
import { type Address, arbiter, env, openTenant, planFor, RESULT, type Ruling } from "./hosted-tenant.ts";

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const PERSON = { kind: "Person", principalId: "principal" };

type Turn = { sessionId: string; turnId: string; prompt: string };

export const openCrew = async (t: TestContext, tenantId: string, address: Address = {}) => {
  const { tenant, call, store, start, connect, sessionOf } = await openTenant(tenantId, [tenantId]);
  await store("UPDATE personas SET tumpel_mcp = 1");
  const line = newLine();
  let channel = await connect(tenantId, [], 0, { line, ...address });
  t.after(() => channel.close());
  let keepsLine = address.origin !== undefined;
  const boxes = new Map<string, string>();
  const lines = new Map<string, number>();

  const goFromLine = async () => {
    const { sessionId } = await channel.next("TurnStart");
    return goTurn(channel, sessionId, boxes.get(sessionId));
  };
  const claimOffer = async (): Promise<Turn> => {
    const { sessionId, turnId, boxId, prompt } = await (keepsLine ? goFromLine() : claimTurn(channel));
    boxes.set(sessionId, boxId);
    return { sessionId, turnId, prompt };
  };
  const snapshot = async ({ turnId }: Turn): Promise<void> => {
    let asked = await channel.next("SnapshotRequest");
    while (asked.turnId !== turnId) asked = await channel.next("SnapshotRequest");
    const { snapshotId, storageKey } = asked;
    await env.STORE.put(storageKey, "snapshot");
    await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  };
  const complete = async (turn: Turn, answer?: string): Promise<void> => {
    const { sessionId, turnId } = turn;
    const content = [{ type: "text", text: answer }];
    const said = answer === undefined ? [] : [JSON.stringify({ type: "assistant", message: { content } })];
    const printed = [...said, RESULT];
    const firstLineSeq = (lines.get(sessionId) ?? 0) + 1;
    const lastLineSeq = firstLineSeq + printed.length - 1;
    lines.set(sessionId, lastLineSeq);
    await channel.send({ type: "TurnLines", turnId, firstLineSeq, lines: printed });
    await channel.send({ type: "TurnComplete", turnId, lastLineSeq, completedAt: new Date().toISOString() });
    await snapshot(turn);
  };
  const fail = async (
    { turnId }: Turn,
    resetsAt?: string,
    reason: TurnFailureReason = resetsAt === undefined ? "HarnessExited" : "PlanLimitReached",
  ): Promise<void> =>
    channel.send({
      type: "TurnFailed",
      turnId,
      reason,
      detail: "ended",
      failedAt: new Date().toISOString(),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  const startJob = async (own: object = { tags: ["crew:x"] }): Promise<Turn> => {
    const { sessionId } = await start(own, await tenant().pass(0));
    const turn = await claimOffer();
    assert.equal(turn.sessionId, sessionId);
    return turn;
  };
  const plan = async (sessionId: string, crewTags = ["crew:x"]): Promise<string> => {
    const now = await tenant().pass(0);
    const events = ["QuestionAsked", "SubscriptionEnded"];
    const created = await planFor(call, sessionId, { now, lifetimeMs: DAY, events, crewTags });
    assert.ok(created.subscription, created.kind);
    return created.subscription.subscriptionId;
  };
  const eventsOf = async (sessionId: string): Promise<string[]> => {
    const filter = { events: [], sessionId, triggerId: null, afterEventId: 0 };
    const { listed } = (await call("listEvents", filter)) as { listed: { page: { events: { event: string }[] } } };
    return listed.page.events.map(({ event }) => event);
  };
  const turnsOf = async (sessionId: string): Promise<number> =>
    ((await call("listTurns", { sessionId, limit: 50 })) as { turns: unknown[] }).turns.length;
  const wakeAt = async (sessionId: string, name: string): Promise<string> => {
    const now = await tenant().pass(0);
    const source = { kind: "Schedule", when: { kind: "At", at: new Date(now + MINUTE).toISOString() } };
    const trigger = { name, source, personaId: "persona", sessionId, prompt: "look again" };
    const { created } = (await call("createTrigger", { trigger, principalId: "principal", caller: PERSON, now })) as {
      created: { trigger: { triggerId: string } };
    };
    return created.trigger.triggerId;
  };
  const reconnect = async (sessionIds: string[], through: Address): Promise<void> => {
    channel.close();
    channel = await connect(tenantId, sessionIds, channel.received(), { line, ...through });
    keepsLine = through.origin !== undefined;
  };
  const passMinute = async (sessionIds: string[]): Promise<void> => {
    await tenant().pass(MINUTE);
    await channel.beat({ sessionIds, turnIds: [] });
    await tenant().ring();
  };

  const first = await startJob({});
  await complete(first);
  const foreman = first.sessionId;
  const subscriptionId = await plan(foreman);
  return {
    tenant,
    call,
    store,
    start,
    sessionOf,
    channel: () => channel,
    line,
    reconnect,
    foreman,
    subscriptionId,
    claimOffer,
    complete,
    snapshot,
    fail,
    startJob,
    plan,
    eventsOf,
    turnsOf,
    wakeAt,
    passMinute,
  };
};

export const atRest = (events: string[]): number => events.filter((event) => event === "SessionAtRest").length;

type Verdict = { verdict: string; detail?: string; condition: object };
type Judged = { event: string; sessionId: string; turnId: string; atRest: boolean; verdicts: Verdict[] };

export const openJudged = async (t: TestContext, tenantId: string) => {
  const crew = await openCrew(t, tenantId);
  const { tenant, call, store, start, foreman, claimOffer } = crew;
  const [{ secretSetId } = assert.fail("no secret set")] = (await store(
    "SELECT secret_set_id AS secretSetId FROM secret_sets",
  )) as {
    secretSetId: string;
  }[];
  const member = { kind: "ApiKey", name: "KEY", provider: "TypeSafe", value: "key" };
  const by = { caller: PERSON, now: await tenant().pass(0) };
  await call("setSecretMember", { secretSetId, member, githubUser: { githubUserId: 1, login: "user" }, ...by });
  const { written } = (await call("createArbiter", {
    arbiter: { name: "judge", provider: "TypeSafe", model: "model", secretSetId },
    ...by,
  })) as { written: { arbiter: { arbiterId: string } } };
  const { arbiterId } = written.arbiter;
  const goalMet = { judge: "Arbiter" as const, arbiterId, condition: "the goal is met" };

  const startOwn = async (conditions: object[]): Promise<Turn> => {
    await start({ tags: ["crew:x"] }, 10, {
      kind: "Turn",
      principalId: "principal",
      sessionId: foreman,
      turnId: "turn",
    });
    const job = await claimOffer();
    const { set } = (await call("setSmartSubscription", {
      sessionId: job.sessionId,
      foremanSessionId: foreman,
      conditions,
      now: await tenant().pass(0),
    })) as { set: { kind: string } };
    assert.equal(set.kind, "Set");
    return job;
  };
  const judgedOf = async ({ sessionId }: Turn): Promise<Judged[]> => {
    const filter = { events: ["TurnJudged"], sessionId, triggerId: null, afterEventId: 0 };
    return ((await call("listEvents", filter)) as { listed: { page: { events: Judged[] } } }).listed.page.events;
  };
  return { ...crew, arbiterId, goalMet, startOwn, judgedOf };
};

export const eventsIn = ({ prompt }: Turn): Judged[] =>
  prompt.split("\n").flatMap((each) => (each.startsWith('{"event') ? [JSON.parse(each) as Judged] : []));

export const namesIn = (turn: Turn): string[] => eventsIn(turn).map(({ event }) => event);

export const holdArbiter = () => {
  const [asked, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<Ruling>()];
  arbiter.rule = () => {
    asked.resolve();
    return answered.promise;
  };
  return { asked: asked.promise, answer: answered.resolve };
};

export const wakeSubscriptions = async (tenant: Awaited<ReturnType<typeof openCrew>>["tenant"]): Promise<void> => {
  for (const message of await tenant().takeQueued())
    if (message.work.type === "WakeSubscription") await tenant().wakeSubscription(message.work);
};

export const promptFilesOf = async (tenantId: string): Promise<string[]> =>
  (await env.STORE.list({ prefix: `${tenantId}/prompts/` })).objects.map(({ key }) => key);

export const removeSession = async (
  { tenant, call, channel }: Awaited<ReturnType<typeof openCrew>>,
  sessionId: string,
) => {
  await call("stopSession", { sessionId, cancelledBy: null, now: await tenant().pass(0) });
  const { boxId } = await channel().next("BoxTeardown");
  await channel().send({ type: "BoxGone", sessionId, boxId });
  await call("deleteSession", { sessionId });
};
