import { eq, sql } from "drizzle-orm";
import type { DurableDb } from "../db/client.ts";
import * as hostSchema from "../db/host-schema.ts";
import type { SnapshotRequest as AskedSnapshot } from "../tenant-records.ts";
import { emptyLedger, type Frame, type Ledger, type LedgerStore, type StoredControlMessage } from "./protocol.ts";

const { ledger: hostLedger } = hostSchema;

type SnapshotRequest = Extract<StoredControlMessage, { type: "SnapshotRequest" }>;
type PackReply = {
  type: "SnapshotChunksHeld" | "SnapshotChunkCheckHeld" | "SnapshotIndexUpload" | "SnapshotPackUploads";
  snapshotId: string;
};
type UncapturedRequest = Omit<SnapshotRequest, "capture"> & { capture?: undefined };
type PersistedControlMessage = StoredControlMessage | PackReply | UncapturedRequest;

const PACK_REPLIES: ReadonlySet<string> = new Set<PackReply["type"]>([
  "SnapshotChunksHeld",
  "SnapshotChunkCheckHeld",
  "SnapshotIndexUpload",
  "SnapshotPackUploads",
]);

const packReply = (message: PersistedControlMessage): message is PackReply => PACK_REPLIES.has(message.type);

export const currentMessage = (message: PersistedControlMessage): StoredControlMessage => {
  if (packReply(message)) {
    return { type: "SnapshotNotStored", snapshotId: message.snapshotId, reason: "Rejected" };
  }
  if (message.type === "SnapshotRequest") {
    return {
      ...message,
      capture: message.capture ?? "Work",
    };
  }
  return message;
};

export type HostDb = DurableDb<typeof hostSchema>;

export class HostLedger implements LedgerStore<StoredControlMessage> {
  readonly #db: HostDb;

  constructor(db: HostDb) {
    this.#db = db;
  }

  load(): Ledger<StoredControlMessage> {
    const row = this.#db.select().from(hostLedger).where(eq(hostLedger.ledgerId, 1)).get();
    if (row === undefined) return emptyLedger();
    const unacked: Frame<PersistedControlMessage>[] = JSON.parse(row.unacked);
    const asked: AskedSnapshot[] = JSON.parse(row.asked);
    return {
      sent: row.sent,
      unacked: unacked.map((frame) => ({ ...frame, message: currentMessage(frame.message) })),
      asked,
    };
  }

  sent(): number {
    const row = this.#db.select({ sent: hostLedger.sent }).from(hostLedger).where(eq(hostLedger.ledgerId, 1)).get();
    return row?.sent ?? 0;
  }

  save(ledger: Ledger<StoredControlMessage>): void {
    const { sent } = ledger;
    const unacked = JSON.stringify(ledger.unacked);
    const asked = JSON.stringify(ledger.asked);
    this.#db
      .insert(hostLedger)
      .values({ ledgerId: 1, received: 0, sent, unacked, asked })
      .onConflictDoUpdate({
        target: hostLedger.ledgerId,
        set: { sent, unacked, asked },
        setWhere: sql`${hostLedger.sent} IS NOT ${sent} OR ${hostLedger.unacked} IS NOT ${unacked} OR ${hostLedger.asked} IS NOT ${asked}`,
      })
      .run();
  }
}
