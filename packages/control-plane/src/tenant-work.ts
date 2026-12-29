import type { DurableObjectStorage, Queue } from "@cloudflare/workers-types/index.ts";
import { and, eq, ne } from "drizzle-orm";
import { errorOf } from "./backoff.ts";
import { type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import type { CopyMessage, CopyTurn } from "./old-transcripts.ts";
import { within } from "./within.ts";
import type { HostDoor, Work, WorkMessage } from "./work.ts";

type WorkQueues = { WORK: Queue<WorkMessage>; CALLS: Queue<WorkMessage>; SESSION_ARCHIVE: Queue<CopyMessage> };
type WorkStorage = DurableStorage & Pick<DurableObjectStorage, "kv">;
type QueueName = keyof WorkQueues;
type Unsent = { workId: string; work: Work | CopyTurn };
type Sent = Unsent & { tenantId: string };

export const SEND_TIMEOUT_MS = 10_000;
const MESSAGES_PER_SEND = 100;
const QUEUE_NAMES = ["WORK", "CALLS"] as const;
const { hostReports } = tenantSchema;

export class WorkUnsent extends Error {}

export const workUnsent =
  (refusal: string) =>
  (error: unknown): never => {
    throw new WorkUnsent(`${refusal}: ${errorOf(error).message}`);
  };

const unsentPrefix = (name: QueueName): string => `unsentWork/${name}/`;

export class CollectedWork {
  private readonly storage: () => WorkStorage;
  private readonly doors = new Map<string, boolean>();
  private readonly sending = new Map<string, Promise<void>>();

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

  movedHosts(): string[] {
    return durableDb(this.storage(), tenantSchema)
      .select({ hostId: hostReports.hostId })
      .from(hostReports)
      .where(eq(hostReports.behindSupervisorApi, 1))
      .all()
      .map(({ hostId }) => hostId);
  }

  tenantMoved(): boolean {
    const hosts = durableDb(this.storage(), tenantSchema)
      .select({ moved: hostReports.behindSupervisorApi, present: hostReports.present })
      .from(hostReports)
      .all();
    return hosts.some(({ moved }) => moved === 1) && !hosts.some(({ moved, present }) => moved === 0 && present === 1);
  }

  add(workId: string, work: Work): void {
    this.addTo(work.type === "WakeSubscription" ? "WORK" : "CALLS", workId, work);
  }

  addCopy(workId: string, work: CopyTurn): void {
    this.addTo("SESSION_ARCHIVE", workId, work);
  }

  private addTo(name: QueueName, workId: string, work: Work | CopyTurn): void {
    this.storage().kv.put<Unsent>(`${unsentPrefix(name)}${workId}`, { workId, work });
  }

  wakes(subscriptionId: string): boolean {
    const prefix = `${unsentPrefix("WORK")}${subscriptionId}/`;
    return [...this.storage().kv.list({ prefix, limit: 1 })].length > 0;
  }

  async send(queues: Pick<WorkQueues, "WORK" | "CALLS">, tenantId: string): Promise<void> {
    await Promise.all(QUEUE_NAMES.map((name) => this.handOver(name, queues[name], tenantId)));
  }

  sendCopy({ SESSION_ARCHIVE }: Pick<WorkQueues, "SESSION_ARCHIVE">, tenantId: string): Promise<void> {
    return this.handOver("SESSION_ARCHIVE", SESSION_ARCHIVE, tenantId);
  }

  private async handOver(name: QueueName, queue: Queue<Sent>, tenantId: string): Promise<void> {
    const waiting = [...this.storage().kv.list<Unsent>({ prefix: unsentPrefix(name) })];
    if (waiting.length === 0) return;
    const underway = new Set(waiting.flatMap(([key]) => this.sending.get(key) ?? []));
    const unsent = waiting.filter(([key]) => !this.sending.has(key));
    const sent = within(SEND_TIMEOUT_MS, "the work queue", this.sendAll(queue, unsent, tenantId)).finally(() => {
      for (const [key] of unsent) this.sending.delete(key);
    });
    for (const [key] of unsent) this.sending.set(key, sent);
    await Promise.all([sent, ...underway]).catch(workUnsent("the queue did not take the work of this change"));
  }

  private async sendAll(queue: Queue<Sent>, unsent: [string, Unsent][], tenantId: string): Promise<void> {
    for (let start = 0; start < unsent.length; start += MESSAGES_PER_SEND) {
      const batch = unsent.slice(start, start + MESSAGES_PER_SEND);
      await queue.sendBatch(batch.map(([, each]) => ({ body: { ...each, tenantId } })));
      for (const [key] of batch) this.storage().kv.delete(key);
    }
  }
}
