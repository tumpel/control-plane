import { and, eq, ne } from "drizzle-orm";
import { errorOf } from "./backoff.ts";
import { type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { within } from "./within.ts";
import type { HostDoor, Work, WorkMessage } from "./work.ts";

type WorkQueues = { WORK: Queue<WorkMessage>; CALLS: Queue<WorkMessage> };
type WorkStorage = DurableStorage & Pick<DurableObjectStorage, "kv">;
type Unsent = { workId: string; work: Work };

const SEND_TIMEOUT_MS = 10_000;
const MESSAGES_PER_SEND = 100;
const UNSENT_KEY = "unsentWork";
const { hostReports } = tenantSchema;

export class WorkUnsent extends Error {}

const put = async (queue: Queue<WorkMessage>, messages: WorkMessage[]): Promise<void> => {
  if (messages.length > 0) await queue.sendBatch(messages.map((body) => ({ body })));
};

export class CollectedWork {
  private readonly storage: () => WorkStorage;
  private readonly doors = new Map<string, boolean>();
  private sending: Promise<void> | null = null;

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
    this.keep([...this.unsent(), { workId, work }]);
  }

  wakes(isOurs: (subscriptionId: string) => boolean): boolean {
    return this.unsent().some(({ work }) => work.type === "WakeSubscription" && isOurs(work.subscriptionId));
  }

  async send(queues: WorkQueues, tenantId: string): Promise<void> {
    if (this.unsent().length === 0) return;
    this.sending ??= this.sendAll(queues, tenantId);
    await this.sending;
  }

  private unsent(): Unsent[] {
    return this.storage().kv.get<Unsent[]>(UNSENT_KEY) ?? [];
  }

  private keep(unsent: Unsent[]): void {
    const { kv } = this.storage();
    if (unsent.length === 0) kv.delete(UNSENT_KEY);
    else kv.put(UNSENT_KEY, unsent);
  }

  private async sendAll(queues: WorkQueues, tenantId: string): Promise<void> {
    try {
      for (let unsent = this.unsent(); unsent.length > 0; unsent = this.unsent()) {
        const messages = unsent.slice(0, MESSAGES_PER_SEND).map((each) => ({ ...each, tenantId }));
        const wakes = messages.filter(({ work }) => work.type === "WakeSubscription");
        const calls = messages.filter(({ work }) => work.type !== "WakeSubscription");
        const sent = Promise.all([put(queues.WORK, wakes), put(queues.CALLS, calls)]);
        await within(SEND_TIMEOUT_MS, "the work queue", sent);
        this.keep(this.unsent().slice(messages.length));
      }
    } catch (error: unknown) {
      throw new WorkUnsent(`the queue did not take the work of this change: ${errorOf(error).message}`);
    } finally {
      this.sending = null;
    }
  }
}
