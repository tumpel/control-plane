import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import { and, asc, count, eq, ne } from "drizzle-orm";
import { errorOf } from "./backoff.ts";
import type { HostOrder, OrderAnswer, TurnReady } from "./channel/protocol.ts";
import { type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList, rowId } from "./db/values.ts";
import type { SentBy } from "./tenant-sessions.ts";
import { within } from "./within.ts";
import type { HostOrders, OrderUnanswered } from "./work.ts";

const ORDER_SECONDS = 3;
const TURNS_PER_ORDER = 100;
const { lineTurns } = tenantSchema;

export const PROMPT_ON_HOST = "The host of this turn holds its prompt and has not sent it yet";

export type LineTurn = Omit<typeof lineTurns.$inferSelect, "sender" | "asked"> & { sender: SentBy };

export type Question = { hostId: string; sessionId: string; turnId: string; boxId: string | undefined };

export type Given<Stored> =
  | { kind: "Taken"; stored: Stored }
  | { kind: "Unanswered"; answer: Exclude<OrderAnswer, { type: "OrderTaken" }> | OrderUnanswered };

const NOT_ASKED = "{}";
const LEFT = "leftTurns/";

const toLineTurn = ({ asked: _, ...row }: typeof lineTurns.$inferSelect): LineTurn => ({
  ...row,
  sender: JSON.parse(row.sender),
});

type LeftTurn = { turnId: string; hostId: string; since: number };
type StorePrompts = (waiting: Extract<OrderAnswer, { type: "LineTurns" }>["waiting"]) => Promise<void>;
type LineStorage = DurableStorage & Pick<DurableObjectStorage, "kv">;

export class HostLine {
  private readonly storage: () => LineStorage;
  private readonly host: (hostId: string) => HostOrders;
  private readonly storing = new Map<string, Promise<unknown>>();
  private left: LeftTurn[] = [];

  constructor(storage: () => LineStorage, host: (hostId: string) => HostOrders) {
    this.storage = storage;
    this.host = host;
  }

  private db() {
    return durableDb(this.storage(), tenantSchema);
  }

  turn(turnId: string): LineTurn | null {
    const row = this.db().select().from(lineTurns).where(eq(lineTurns.turnId, turnId)).get();
    return row === undefined ? null : toLineTurn(row);
  }

  of(sessionId: string): LineTurn[] {
    return this.waiting(eq(lineTurns.sessionId, sessionId));
  }

  on(hostId: string): LineTurn[] {
    return this.waiting(eq(lineTurns.hostId, hostId));
  }

  private waiting(where: ReturnType<typeof and>): LineTurn[] {
    const order = [asc(lineTurns.createdAt), asc(rowId(lineTurns))];
    return this.db()
      .select()
      .from(lineTurns)
      .where(where)
      .orderBy(...order)
      .all()
      .map(toLineTurn);
  }

  lengths(): Map<string, number> {
    const rows = this.db()
      .select({ hostId: lineTurns.hostId, turns: count() })
      .from(lineTurns)
      .groupBy(lineTurns.hostId)
      .all();
    return new Map(rows.map(({ hostId, turns }) => [hostId, turns]));
  }

  add({ sender, ...turn }: LineTurn): void {
    this.db()
      .insert(lineTurns)
      .values({ ...turn, sender: JSON.stringify(sender) })
      .run();
  }

  ask(turnId: string, asked: { boxId: string | undefined } | null): void {
    this.db()
      .update(lineTurns)
      .set({ asked: asked === null ? NOT_ASKED : JSON.stringify({ boxId: asked.boxId ?? null }) })
      .where(eq(lineTurns.turnId, turnId))
      .run();
  }

  questionsOn(hostId: string): Question[] {
    const { sessionId, turnId, asked } = lineTurns;
    return this.db()
      .select({ hostId: lineTurns.hostId, sessionId, turnId, asked })
      .from(lineTurns)
      .where(and(eq(lineTurns.hostId, hostId), ne(asked, NOT_ASKED)))
      .all()
      .map(({ asked, ...question }) => ({ ...question, boxId: JSON.parse(asked).boxId ?? undefined }));
  }

  async prompts(hostId: string, turnIds: string[]): Promise<TurnReady["waiting"] | null> {
    const read = { type: "LineRead" as const, turnIds: turnIds.slice(0, TURNS_PER_ORDER) };
    const answer = await this.order(hostId, read, Date.now());
    return answer.type === "LineTurns" ? answer.waiting : null;
  }

  take(turnIds: string[]): void {
    this.db().delete(lineTurns).where(inJsonList(lineTurns.turnId, turnIds)).run();
  }

  leave(turns: LineTurn[], since: number): void {
    this.take(turns.map(({ turnId }) => turnId));
    this.left.push(...turns.map(({ turnId, hostId }) => ({ turnId, hostId, since })));
    for (const { turnId, hostId } of turns) this.storage().kv.put(`${LEFT}${hostId}/${turnId}`, turnId);
  }

  async order(hostId: string, order: HostOrder, since: number): Promise<OrderAnswer | OrderUnanswered> {
    const answerBy = since + ORDER_SECONDS * 1000;
    return within(
      Math.max(0, answerBy - Date.now()),
      "the host",
      this.host(hostId).order(hostId, order, new Date(answerBy).toISOString()),
    ).catch((error: unknown) => ({ type: "OrderUnanswered", detail: errorOf(error).message }));
  }

  async give<Stored>(
    id: string,
    hostId: string,
    order: HostOrder,
    since: number,
    store: () => Stored,
  ): Promise<Given<Stored>> {
    const stored = this.order(hostId, order, since).then(
      (answer): Given<Stored> =>
        answer.type === "OrderTaken" ? { kind: "Taken", stored: store() } : { kind: "Unanswered", answer },
    );
    this.storing.set(id, stored);
    return stored.finally(() => this.storing.delete(id));
  }

  async stored(ids: string[]): Promise<void> {
    await Promise.allSettled(ids.map((id) => this.storing.get(id)));
  }

  async kept(hostId: string, waiting: LineTurn[]): Promise<string[]> {
    const kept: string[] = [];
    for (let start = 0; start < waiting.length; start += TURNS_PER_ORDER) {
      const turnIds = waiting.slice(start, start + TURNS_PER_ORDER).map(({ turnId }) => turnId);
      const read = await this.order(hostId, { type: "LineRead", turnIds }, Date.now());
      kept.push(...(read.type === "LineTurns" ? read.waiting.map(({ turnId }) => turnId) : turnIds));
    }
    return kept;
  }

  tellHosts(storePrompts: StorePrompts, only: string | undefined): Promise<void> {
    const told = this.left.filter(({ hostId }) => only === undefined || hostId === only);
    this.left = this.left.filter((turn) => !told.includes(turn));
    return this.readLeft(storePrompts, told);
  }

  readKept(storePrompts: StorePrompts, hostId: string): Promise<void> {
    const since = Date.now();
    const kept = [...this.storage().kv.list<string>({ prefix: `${LEFT}${hostId}/` })];
    return this.readLeft(
      storePrompts,
      kept.map(([, turnId]) => ({ turnId, hostId, since })),
    );
  }

  private async readLeft(storePrompts: StorePrompts, left: LeftTurn[]): Promise<void> {
    const calls = new Map(left.map(({ hostId, since }) => [`${hostId}/${since}`, { hostId, since }]));
    await Promise.all(
      [...calls.values()].map(async ({ hostId, since }) => {
        const turns = left.filter((turn) => turn.hostId === hostId && turn.since === since);
        for (let start = 0; start < turns.length; start += TURNS_PER_ORDER) {
          const turnIds = turns.slice(start, start + TURNS_PER_ORDER).map(({ turnId }) => turnId);
          const read = await this.order(hostId, { type: "LineRead", turnIds }, since);
          if (read.type !== "LineTurns") return;
          await storePrompts(read.waiting);
          for (const turnId of turnIds) this.storage().kv.delete(`${LEFT}${hostId}/${turnId}`);
          await this.order(hostId, { type: "TurnStop", turnIds }, Date.now());
        }
      }),
    );
  }
}
