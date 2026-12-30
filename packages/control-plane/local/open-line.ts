import type { TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { type Channel, type HostLine, type HostMessage, newLine } from "../../control-plane-test/test/channel.ts";
import type { TurnOffer } from "../../control-plane-test/test/turns.ts";
import { env, openTenant, RESULT } from "./hosted-tenant.ts";

export const PERSON = { kind: "Person", principalId: "principal" };

type Turn = {
  turnId: string;
  sessionId: string;
  state: string;
  reason?: string;
  prompt: string;
  detail?: string;
  sender?: object;
  cancelledBy?: object;
  foldedInto?: string;
};

export const failure = (turnId: string, reason: "Cancelled" | "HarnessExited" | "StorageFailed"): HostMessage => ({
  type: "TurnFailed",
  turnId,
  reason,
  detail: "ended",
  failedAt: new Date().toISOString(),
});

export const openLine = async (t: TestContext, id: string, line: HostLine = newLine()) => {
  const opened = await openTenant(id, [id]);
  const { call, connect, start } = opened;
  let channel = await connect(id, [], line);
  t.after(() => channel.close());
  const turnOf = async (turnId: string) => ((await call("getTurn", { turnId })) as { turn: Turn }).turn;
  const turnsOf = async (sessionId: string) =>
    ((await call("listTurns", { sessionId, limit: 50 })) as { turns: Turn[] }).turns;
  const send = async (sessionId: string, prompt: string) => {
    const input = { sessionId, send: { prompt }, caller: PERSON, hosts: [], now: Date.now() };
    return ((await call("sendTurn", input)) as { sent: { kind: string; turn: Turn } }).sent;
  };
  const complete = async ({ turnId }: TurnOffer): Promise<void> => {
    await channel.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: [RESULT] });
    await channel.send({ type: "TurnComplete", turnId, lastLineSeq: 1, completedAt: new Date().toISOString() });
    const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
    await env.STORE.put(storageKey, "snapshot");
    await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  };
  return {
    ...opened,
    line,
    turnOf,
    turnsOf,
    send,
    complete,
    channel: () => channel,
    ended: async (turnId: string): Promise<Turn> => {
      let turn = await turnOf(turnId);
      while (turn.state !== "Failed") {
        await pause(50);
        turn = await turnOf(turnId);
      }
      return turn;
    },
    waitingTurns: async () => {
      const { items } = (await call("listSessionStatuses", { limit: 50 })) as { items: { waitingTurns: number }[] };
      return items.map((status) => status.waitingTurns);
    },
    startNow: () => start({}, Date.now()),
    cancel: async (turnId: string, caller?: object) =>
      (await call("cancelTurn", { turnId, cancelledBy: "a person", now: Date.now(), caller })) as {
        cancelled: { kind: string };
      },
    disconnect: (): void => channel.close(),
    reconnect: async (held: string[] = []): Promise<Channel> => {
      channel = await connect(id, held, line);
      return channel;
    },
  };
};
