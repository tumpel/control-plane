import { type Channel, DialSocket } from "../../control-plane-test/test/channel.ts";
import { apiOrigin, env, openTenant } from "./hosted-tenant.ts";

const PERSON = { kind: "Person", principalId: "principal" };

export const openSigned = async (id: string, hostIds = [id]) => {
  const opened = await openTenant(id, hostIds);
  const { call, connect, sessionOf } = opened;
  return {
    ...opened,
    dial: (hostId = id) => connect(hostId, []),
    startNow: () => opened.start({}, Date.now()),
    send: (sessionId: string, prompt: string) =>
      call("sendTurn", { sessionId, send: { prompt }, caller: PERSON, hosts: [], now: Date.now() }),
    stateOf: async (sessionId: string) => (await sessionOf(sessionId)).state,
  };
};

export const storeSnapshot = async (host: Channel): Promise<void> => {
  const { snapshotId, storageKey } = await host.next("SnapshotRequest");
  await env.STORE.put(storageKey, "snapshot");
  await host.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
};

export type Appended = { event: string; after: number; page: { lines: { text: string }[] } };

export const follow = async (token: string, sessionId: string) => {
  const url = new URL("/v1/events?transcripts=true", apiOrigin.replace(/^http/, "ws"));
  const socket = new DialSocket(url, { headers: { authorization: `Bearer ${token}` } });
  const [following, stopped] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const first = Promise.withResolvers<Appended>();
  const appended: Appended[] = [];
  socket.addEventListener("message", ({ data }) => {
    const event = JSON.parse(String(data)) as Appended;
    if (event.event === "TranscriptFollowing") following.resolve();
    if (event.event === "TranscriptAppended") {
      appended.push(event);
      first.resolve(event);
    }
    if (event.event === "SessionIdle") stopped.resolve();
  });
  await new Promise((resolve) => socket.addEventListener("open", resolve));
  socket.send(JSON.stringify({ type: "TranscriptFollow", sessions: [{ sessionId, compact: false }] }));
  await following.promise;
  return { appended, first: first.promise, stopped: stopped.promise, close: () => socket.close() };
};
