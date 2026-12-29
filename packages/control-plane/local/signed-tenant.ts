import type { Channel } from "../../control-plane-test/test/channel.ts";
import { env, openTenant, supervisorApi } from "./hosted-tenant.ts";

export const SIGNED = { origin: supervisorApi, signed: true };
const PERSON = { kind: "Person", principalId: "principal" };

export const openSigned = async (id: string, hostIds = [id]) => {
  const opened = await openTenant(id, hostIds);
  const { call, connect, sessionOf } = opened;
  return {
    ...opened,
    dial: (hostId = id) => connect(hostId, [], 0, SIGNED),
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
