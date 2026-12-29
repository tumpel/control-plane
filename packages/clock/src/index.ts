import { WorkerEntrypoint, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { and, asc, eq, gt, lte, ne } from "drizzle-orm";
import { backoff } from "../../control-plane/src/backoff.ts";
import { nextCronMoment } from "../../control-plane/src/cron.ts";
import { clockSchedules } from "../../control-plane/src/db/central-schema.ts";
import { centralDb } from "../../control-plane/src/db/client.ts";
import { newId } from "../../control-plane/src/id.ts";
import type {
  CancelInput,
  Schedule,
  ScheduleInput,
  ScheduleKey,
  ScheduleListInput,
  SchedulePage,
  ScheduleRefused,
  ScheduleWhen,
  WorkMessage,
} from "./contract.ts";

type RingParams = ScheduleKey & { ringId: string; nextAt: string };
type Stored = CancelInput & { timing: ScheduleWhen; work: string; nextAt: string };

interface Env {
  DB: D1Database;
  WORK: Queue<WorkMessage>;
  RING: Workflow<RingParams>;
}

const PAGE_LIMIT = 100;
const ALREADY_STARTED = 10405;
const USUAL_STORE_MS = 1_000;
const LONGEST_STORE_MS = 60_000;
const ACCEPT_TIMEOUT_MS = 10_000;
const CANCELLED = "null";
const TEN_TRIES = {
  retries: {
    limit: 9,
    delay: ({ ctx }: { ctx: { attempt: number } }) => backoff(10_000, ctx.attempt - 1),
    backoff: "constant",
  },
  timeout: "30 seconds",
} as const;

const startRing = async (env: Env, ring: RingParams): Promise<void> => {
  const id = `${ring.ringId}-${Date.parse(ring.nextAt)}`;
  const { errors } = await env.RING.createBatch({ instances: [{ id, params: ring }] });
  const refused = errors.find(({ code }) => code !== ALREADY_STARTED);
  if (refused !== undefined) throw new Error(`Ring ${id} did not start: ${refused.message} (${refused.code})`);
};

const isSchedule = ({ tenantId, name }: ScheduleKey) =>
  and(eq(clockSchedules.tenantId, tenantId), eq(clockSchedules.name, name));

const isRingOf = (ring: RingParams) => and(isSchedule(ring), eq(clockSchedules.ringId, ring.ringId));

export class Clock extends WorkerEntrypoint<Env> {
  async schedule({ tenantId, name, timing, work, dueAt, change }: ScheduleInput): Promise<Schedule | ScheduleRefused> {
    try {
      if (timing.kind === "Cron") nextCronMoment(timing, Date.now());
    } catch (error) {
      return { kind: "ScheduleRefused", detail: `${name} has no next moment: ${String(error)}` };
    }
    const nextAt = new Date(dueAt).toISOString();
    await this.store({ tenantId, name, change, timing, work: JSON.stringify(work), nextAt });
    return { tenantId, name, timing, nextAt };
  }

  async cancel(cancelled: CancelInput): Promise<void> {
    const at = new Date(Date.now() + LONGEST_STORE_MS).toISOString();
    await this.store({ ...cancelled, timing: { kind: "At", at }, work: CANCELLED, nextAt: at });
  }

  private async store({ tenantId, name, change, timing, work, nextAt }: Stored): Promise<void> {
    const ring = { ringId: newId(), nextAt };
    const stored = { timing: JSON.stringify(timing), work, change, ...ring };
    const accepted = startRing(this.env, { tenantId, name, ...ring }).then(async () => {
      const written = await centralDb(this.env.DB)
        .insert(clockSchedules)
        .values({ tenantId, name, ...stored })
        .onConflictDoUpdate({
          target: [clockSchedules.tenantId, clockSchedules.name],
          set: stored,
          setWhere: lte(clockSchedules.change, change),
        })
        .returning({ name: clockSchedules.name });
      if (written.length === 0) throw new Error(`${name} already has a newer change than ${change}`);
    });
    const tooLate = scheduler.wait(ACCEPT_TIMEOUT_MS).then(() => {
      throw new Error(`${name} was not stored within ${ACCEPT_TIMEOUT_MS} ms. Schedule it again.`);
    });
    await Promise.race([accepted, tooLate]);
  }

  async list({ tenantId, after, limit = PAGE_LIMIT }: ScheduleListInput): Promise<SchedulePage> {
    const rows = await centralDb(this.env.DB)
      .select()
      .from(clockSchedules)
      .where(
        and(
          eq(clockSchedules.tenantId, tenantId),
          ne(clockSchedules.work, CANCELLED),
          after === undefined ? undefined : gt(clockSchedules.name, after),
        ),
      )
      .orderBy(asc(clockSchedules.name))
      .limit(limit + 1);
    const items = rows
      .slice(0, limit)
      .map(({ name, timing, nextAt }) => ({ tenantId, name, timing: JSON.parse(timing), nextAt }));
    return { items, nextCursor: rows.length > limit ? (items.at(-1)?.name ?? null) : null };
  }
}

export class Ring extends WorkflowEntrypoint<Env, RingParams> {
  override async run({ payload: ring, timestamp }: WorkflowEvent<RingParams>, step: WorkflowStep): Promise<void> {
    const db = centralDb(this.env.DB);
    const { tenantId, name, nextAt } = ring;

    const wait = await step.do("measure the wait", TEN_TRIES, async () =>
      Math.max(USUAL_STORE_MS, Date.parse(nextAt) - Date.now()),
    );
    await step.sleep("wait", wait);

    const due = await step.do("read the schedule", TEN_TRIES, async () => {
      const row = await db.select().from(clockSchedules).where(isRingOf(ring)).get();
      if (row === undefined) {
        if (Date.now() - timestamp.getTime() < LONGEST_STORE_MS) throw new Error(`${name} is not stored yet`);
        return null;
      }
      const timing: ScheduleWhen = JSON.parse(row.timing);
      const following = timing.kind === "At" ? null : nextCronMoment(timing, Math.max(Date.now(), Date.parse(nextAt)));
      return { work: row.work, following };
    });
    if (due === null) return;

    const { work, following } = due;
    const callBack = () =>
      step.do("put the work on the queue", TEN_TRIES, async () => {
        await this.env.WORK.send({ workId: `${name}/${nextAt}`, tenantId, work: JSON.parse(work) });
      });
    if (following === null) {
      if (work !== CANCELLED) await callBack();
      await step.do("forget the schedule", TEN_TRIES, async () => {
        await db.delete(clockSchedules).where(isRingOf(ring));
      });
      return;
    }

    const startNext = step.do("start the next ring", TEN_TRIES, async () => {
      await startRing(this.env, { ...ring, nextAt: following });
      await db.update(clockSchedules).set({ nextAt: following }).where(isRingOf(ring));
    });
    const outcomes = await Promise.allSettled([callBack(), startNext]);
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  }
}

export default { fetch: () => new Response(null, { status: 404 }) } satisfies ExportedHandler<Env>;
