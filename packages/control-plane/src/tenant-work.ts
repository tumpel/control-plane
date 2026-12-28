import { and, eq, ne } from "drizzle-orm";
import { errorOf } from "./backoff.ts";
import { type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { within } from "./within.ts";
import type { HostDoor, Work, WorkMessage } from "./work.ts";

type WorkQueues = { WORK: Queue<WorkMessage>; CALLS: Queue<WorkMessage> };

const SEND_TIMEOUT_MS = 10_000;
const MESSAGES_PER_SEND = 100;
const { hostReports } = tenantSchema;

export class WorkUnsent extends Error {}

const put = async (queue: Queue<WorkMessage>, messages: WorkMessage[]): Promise<void> => {
  for (let start = 0; start < messages.length; start += MESSAGES_PER_SEND) {
    const batch = messages.slice(start, start + MESSAGES_PER_SEND).map((body) => ({ body }));
    await within(SEND_TIMEOUT_MS, "the work queue", queue.sendBatch(batch));
  }
};

export class CollectedWork {
  private readonly storage: () => DurableStorage;
  private readonly doors = new Map<string, boolean>();
  private collected: { workId: string; work: Work }[] = [];
  private sending: Promise<void> | null = null;

  constructor(storage: () => DurableStorage) {
    this.storage = storage;
  }

  setDoor(hostId: string, door: HostDoor | undefined): void {
    this.doors.set(hostId, door !== undefined);
    this.storeDoor(hostId);
  }

  storeDoor(hostId: string): void {
    const door = this.doors.get(hostId);
    if (door === undefined) return;
    const behindSupervisorApi = Number(door);
    durableDb(this.storage(), tenantSchema)
      .update(hostReports)
      .set({ behindSupervisorApi })
      .where(and(eq(hostReports.hostId, hostId), ne(hostReports.behindSupervisorApi, behindSupervisorApi)))
      .run();
  }

  takesFrom(hostId: string): boolean {
    const known = this.doors.get(hostId);
    if (known !== undefined) return known;
    const row = durableDb(this.storage(), tenantSchema)
      .select({ behindSupervisorApi: hostReports.behindSupervisorApi })
      .from(hostReports)
      .where(eq(hostReports.hostId, hostId))
      .get();
    const door = row?.behindSupervisorApi === 1;
    this.doors.set(hostId, door);
    return door;
  }

  add(workId: string, work: Work): void {
    this.collected.push({ workId, work });
  }

  wakes(isOurs: (subscriptionId: string) => boolean): boolean {
    return this.collected.some(({ work }) => work.type === "WakeSubscription" && isOurs(work.subscriptionId));
  }

  async send(queues: WorkQueues, tenantId: string): Promise<void> {
    const messages = this.collected.map((collected) => ({ ...collected, tenantId }));
    if (messages.length === 0 && this.sending === null) return;
    this.collected = [];
    const sending = Promise.all([
      this.sending,
      put(
        queues.WORK,
        messages.filter(({ work }) => work.type === "WakeSubscription"),
      ),
      put(
        queues.CALLS,
        messages.filter(({ work }) => work.type !== "WakeSubscription"),
      ),
    ]).then(() => undefined);
    this.sending = sending;
    await sending
      .catch((error: unknown) => {
        throw new WorkUnsent(`the queue did not take the work of this change: ${errorOf(error).message}`);
      })
      .finally(() => {
        if (this.sending === sending) this.sending = null;
      });
  }
}
