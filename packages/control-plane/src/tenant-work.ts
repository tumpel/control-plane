import { and, eq, ne } from "drizzle-orm";
import { errorOf } from "./backoff.ts";
import { type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { newId } from "./id.ts";
import { within } from "./within.ts";
import type { HostDoor, Work, WorkMessage } from "./work.ts";

type WorkQueues = { WORK: Queue<WorkMessage>; CALLS: Queue<WorkMessage> };
type WorkStorage = DurableStorage & Pick<DurableObjectStorage, "kv">;
type QueueName = keyof WorkQueues;
type Unsent = { workId: string; work: Work };

const SEND_TIMEOUT_MS = 10_000;
const MESSAGES_PER_SEND = 100;
const QUEUE_NAMES: readonly QueueName[] = ["WORK", "CALLS"];
const { hostReports } = tenantSchema;

export class WorkUnsent extends Error {}

const unsentPrefix = (name: QueueName): string => `unsentWork/${name}/`;

export class CollectedWork {
  private readonly storage: () => WorkStorage;
  private readonly doors = new Map<string, boolean>();
  private readonly sending = new Map<QueueName, Promise<void>>();

  constructor(storage: () => WorkStorage) {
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
    const name = work.type === "WakeSubscription" ? "WORK" : "CALLS";
    this.storage().kv.put<Unsent>(`${unsentPrefix(name)}${newId()}`, { workId, work });
  }

  wakes(isOurs: (subscriptionId: string) => boolean): boolean {
    for (const [, { work }] of this.storage().kv.list<Unsent>({ prefix: unsentPrefix("WORK") }))
      if (work.type === "WakeSubscription" && isOurs(work.subscriptionId)) return true;
    return false;
  }

  async send(queues: WorkQueues, tenantId: string): Promise<void> {
    await Promise.all(QUEUE_NAMES.map((name) => this.handOver(name, queues[name], tenantId)));
  }

  private unsent(name: QueueName): [string, Unsent][] {
    return [...this.storage().kv.list<Unsent>({ prefix: unsentPrefix(name), limit: MESSAGES_PER_SEND })];
  }

  private async handOver(name: QueueName, queue: Queue<WorkMessage>, tenantId: string): Promise<void> {
    if (this.unsent(name).length === 0) return;
    const sending = this.sending.get(name) ?? this.sendAll(name, queue, tenantId);
    this.sending.set(name, sending);
    await within(SEND_TIMEOUT_MS, "the work queue", sending).catch((error: unknown) => {
      throw new WorkUnsent(`the queue did not take the work of this change: ${errorOf(error).message}`);
    });
  }

  private async sendAll(name: QueueName, queue: Queue<WorkMessage>, tenantId: string): Promise<void> {
    try {
      for (let unsent = this.unsent(name); unsent.length > 0; unsent = this.unsent(name)) {
        await queue.sendBatch(unsent.map(([, each]) => ({ body: { ...each, tenantId } })));
        for (const [key] of unsent) this.storage().kv.delete(key);
      }
    } finally {
      this.sending.delete(name);
    }
  }
}
