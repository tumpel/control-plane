import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Channel, ControlMessage } from "./channel.ts";

export const storeSnapshot = async (on: Channel, content = "ct snapshot"): Promise<string> => {
  const snapshot = await on.next("SnapshotRequest");
  const bytes = Buffer.from(content);
  assert.equal((await fetch(snapshot.uploadUrl, { method: "PUT", body: bytes })).status, 200);
  await on.send({
    type: "SnapshotDone",
    snapshotId: snapshot.snapshotId,
    sizeBytes: bytes.byteLength,
    digest: createHash("sha256").update(bytes).digest("hex"),
  });
  return snapshot.storageKey;
};

export type TurnOffer = Extract<ControlMessage, { type: "TurnOffer" }>;

export const goTurn = async (on: Channel, sessionId: string, boxId?: string): Promise<TurnOffer> => {
  await on.ready(sessionId, boxId);
  return (await on.next("TurnGo")).offer;
};

export const claimTurn = async (on: Channel): Promise<TurnOffer> => {
  const offer = await on.next("TurnOffer");
  await on.send({ type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId });
  await on.next("TurnClaimed");
  return offer;
};

export const completeTurn = async (offer: TurnOffer, on: Channel): Promise<void> => {
  const lines = [
    JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done" }),
  ];
  await on.send({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: offer.lastLineSeq + 1, lines });
  await on.send({
    type: "TurnComplete",
    turnId: offer.turnId,
    lastLineSeq: offer.lastLineSeq + lines.length,
    completedAt: new Date().toISOString(),
  });
};

export const finishTurn = async (offer: TurnOffer, on: Channel): Promise<void> => {
  await completeTurn(offer, on);
  await storeSnapshot(on);
};

export const runTurn = async (on: Channel): Promise<TurnOffer> => {
  const offer = await claimTurn(on);
  await finishTurn(offer, on);
  return offer;
};
