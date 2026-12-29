import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createTestHarness, type TestHarness } from "wrangler";
import { nextCronMoment } from "../../control-plane/src/cron.ts";
import type {
  CancelInput,
  Schedule,
  ScheduleInput,
  ScheduleListInput,
  SchedulePage,
  ScheduleRefused,
  WorkMessage,
} from "../src/contract.ts";

interface Clock {
  schedule(input: ScheduleInput): Promise<Schedule | ScheduleRefused>;
  cancel(cancelled: CancelInput): Promise<void>;
  list(input: ScheduleListInput): Promise<SchedulePage>;
}

interface Statement {
  bind(...values: unknown[]): Statement;
  run(): Promise<unknown>;
  first<Row>(): Promise<Row>;
}

interface Rings {
  create(options: { id: string; params: unknown }): Promise<unknown>;
}

interface ReaderEnv {
  CLOCK: Clock;
  REFUSING_CLOCK: Clock;
  REFUSING_RING: Rings;
  READ: { list(): Promise<{ keys: { name: string }[] }>; get(key: string): Promise<string> };
}

interface ClockEnv {
  DB: { prepare(query: string): Statement };
  RING: Rings;
}

let harness: TestHarness;
let clock: Clock;
let reader: ReaderEnv;
let inside: ClockEnv;

before(async () => {
  harness = createTestHarness({
    root: fileURLToPath(new URL("..", import.meta.url)),
    workers: [
      { configPath: "wrangler.jsonc", env: "dev" },
      {
        config: {
          name: "work-reader",
          main: "test/work-reader.ts",
          compatibility_date: "2026-10-01",
          services: [
            { binding: "CLOCK", service: "tumpel-clock-dev", entrypoint: "Clock" },
            { binding: "REFUSING_CLOCK", service: "work-reader", entrypoint: "RefusingClock" },
          ],
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-0000-0000-000000000000" }],
          kv_namespaces: [{ binding: "READ", id: "read" }],
          queues: {
            producers: [{ binding: "WORK", queue: "tumpel-work-dev" }],
            consumers: [{ queue: "tumpel-work-dev", max_batch_timeout: 0 }],
          },
          workflows: [{ binding: "REFUSING_RING", name: "refusing-ring", class_name: "RefusingRing" }],
        },
      },
    ],
  });
  await harness.listen();
  await harness.getWorker("tumpel-clock-dev").applyD1Migrations("DB");
  inside = await harness.getWorker<ClockEnv>("tumpel-clock-dev").getEnv();
  await inside.DB.prepare(
    "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
  ).run();
  reader = await harness.getWorker<ReaderEnv>("work-reader").getEnv();
  clock = reader.CLOCK;
});

after(() => harness?.close());

type Asked = Omit<ScheduleInput, "change" | "dueAt"> & Partial<Pick<ScheduleInput, "change" | "dueAt">>;

let changes = 0;
const nextChange = (): string => String(++changes).padStart(9, "0");
const asked = (input: Asked): ScheduleInput => ({
  change: nextChange(),
  ...input,
  dueAt: input.dueAt ?? (input.timing.kind === "At" ? input.timing.at : nextCronMoment(input.timing, Date.now())),
});

const work = (triggerId: string) => ({ type: "TriggerDue" as const, triggerId });

const messagesOf = async (name: string): Promise<{ message: WorkMessage; readAt: number }[]> => {
  const { keys } = await reader.READ.list();
  const all = await Promise.all(keys.map(async (key) => JSON.parse(await reader.READ.get(key.name))));
  return all.filter(({ message }) => message.workId.startsWith(`${name}/`));
};

const firstMessageOf = async (name: string): Promise<{ message: WorkMessage; readAt: number }> => {
  const [first] = await messagesOf(name);
  if (first !== undefined) return first;
  await pause(50);
  return firstMessageOf(name);
};

const scheduled = async (input: Asked): Promise<Schedule> => {
  const answer = await clock.schedule(asked(input));
  assert.ok("nextAt" in answer, JSON.stringify(answer));
  return answer;
};

const namesListed = async (): Promise<string[]> =>
  (await clock.list({ tenantId: "tenant" })).items.map(({ name }) => name);

test("an At schedule calls back at its moment, not before, and is gone after it", async () => {
  const moment = Date.now() + 1500;
  const at = new Date(moment + 3_600_000).toISOString().replace("Z", "+01:00");
  await scheduled({ tenantId: "tenant", name: "once", timing: { kind: "At", at }, work: work("once") });
  assert.deepEqual(await namesListed(), ["once"]);

  const { message, readAt } = await firstMessageOf("once");
  assert.deepEqual(message, {
    workId: `once/${new Date(moment).toISOString()}`,
    tenantId: "tenant",
    work: work("once"),
  });
  assert.ok(readAt >= moment);
  while ((await namesListed()).includes("once")) await pause(50);
});

test("a replaced schedule calls back only with the new work, a cancelled one never", async () => {
  const at = new Date(Date.now() + 1000).toISOString();
  const passed = "2026-01-01T00:00:00.000Z";
  const input = { tenantId: "tenant", name: "replaced", work: work("old") };
  await scheduled({ ...input, timing: { kind: "At", at } });
  await scheduled({ ...input, name: "cancelled", timing: { kind: "At", at } });
  await scheduled({ ...input, timing: { kind: "At", at: passed }, work: work("new") });
  await clock.cancel({ tenantId: "tenant", name: "cancelled", change: nextChange() });
  assert.ok(!(await namesListed()).includes("cancelled"));

  await scheduled({ ...input, name: "last", timing: { kind: "At", at: new Date(Date.now() + 2500).toISOString() } });
  await firstMessageOf("last");
  assert.deepEqual(
    (await messagesOf("replaced")).map(({ message }) => message),
    [{ workId: `replaced/${passed}`, tenantId: "tenant", work: work("new") }],
  );
  assert.deepEqual(await messagesOf("cancelled"), []);
});

test("the newest change of a caller stands, also when an older one arrives after it", async () => {
  const at = new Date(Date.now() + 1500).toISOString();
  const kept = { tenantId: "tenant", name: "kept-schedule", timing: { kind: "At" as const, at }, work: work("newest") };
  const gone = { ...kept, name: "gone-schedule" };
  const [older, newer] = [nextChange(), nextChange()];
  await scheduled({ ...kept, change: newer });
  await clock.cancel({ tenantId: "tenant", name: gone.name, change: newer });

  await assert.rejects(
    async () => clock.cancel({ tenantId: "tenant", name: kept.name, change: older }),
    /newer change/,
  );
  await assert.rejects(async () => scheduled({ ...kept, work: work("older"), change: older }), /newer change/);
  await assert.rejects(async () => scheduled({ ...gone, change: older }), /newer change/);

  assert.deepEqual((await firstMessageOf(kept.name)).message.work, work("newest"));
  assert.deepEqual(await messagesOf(gone.name), []);
  assert.ok(!(await namesListed()).includes(gone.name));
});

test("a schedule of a tenant that does not exist is not stored", async () => {
  const timing = { kind: "At" as const, at: "2031-01-01T00:00:00.000Z" };
  await assert.rejects(async () => scheduled({ tenantId: "nobody", name: "lost", timing, work: work("lost") }));
  assert.deepEqual((await clock.list({ tenantId: "nobody" })).items, []);
});

test("a Cron schedule whose first moment has passed calls back at once for that moment and goes on from now", async () => {
  const timing = { kind: "Cron" as const, expression: "0 0 1 1 *", timeZone: "UTC" };
  const missed = "2020-01-01T00:00:00.000Z";
  await scheduled({ tenantId: "tenant", name: "passed", timing, dueAt: missed, work: work("passed") });
  assert.equal((await firstMessageOf("passed")).message.workId, `passed/${missed}`);
  const following = async () =>
    (await clock.list({ tenantId: "tenant" })).items.find(({ name }) => name === "passed")?.nextAt;
  while ((await following()) === missed) await pause(50);
  assert.equal(await following(), nextCronMoment(timing, Date.now()));
  await clock.cancel({ tenantId: "tenant", name: "passed", change: nextChange() });
});

test("after a gap a Cron schedule calls back once and goes on from now", async () => {
  const timing = { kind: "Cron" as const, expression: "0 7 1 1 *", timeZone: "Europe/Amsterdam" };
  const key = { tenantId: "tenant", name: "cron" };
  const { nextAt } = await scheduled({ ...key, timing, work: work("cron") });
  assert.match(nextAt, /-01-01T06:00:00\.000Z$/);

  const missed = "2020-01-01T06:00:00.000Z";
  const { ringId } = await inside.DB.prepare(
    "UPDATE clock_schedules SET next_at = ? WHERE name = 'cron' RETURNING ring_id AS ringId",
  )
    .bind(missed)
    .first<{ ringId: string }>();
  await inside.RING.create({ id: `${ringId}-${Date.parse(missed)}`, params: { ...key, ringId, nextAt: missed } });

  assert.equal((await firstMessageOf("cron")).message.workId, `cron/${missed}`);
  assert.deepEqual((await clock.list({ tenantId: "tenant" })).items, [{ ...key, timing, nextAt }]);
  assert.equal((await messagesOf("cron")).length, 1);
});

test("a schedule without a next moment is refused, and a list goes on after its cursor", async () => {
  for (const [expression, timeZone] of [
    ["0 0 30 2 *", "UTC"],
    ["0 0 * * *", "Mars/Base"],
  ] as const) {
    const timing = { kind: "Cron" as const, expression, timeZone };
    const answer = await clock.schedule(
      asked({ tenantId: "tenant", name: "refused", timing, dueAt: "2031-01-01T00:00:00Z", work: work("refused") }),
    );
    assert.equal("kind" in answer && answer.kind, "ScheduleRefused");
  }

  const timing = { kind: "Cron" as const, expression: "0 0 1 1 *", timeZone: "UTC" };
  for (const name of ["page/a", "page/b"]) await scheduled({ tenantId: "tenant", name, timing, work: work(name) });
  const first = await clock.list({ tenantId: "tenant", after: "page/", limit: 1 });
  assert.deepEqual([first.items.map(({ name }) => name), first.nextCursor], [["page/a"], "page/a"]);
  const second = await clock.list({ tenantId: "tenant", after: "page/a", limit: 1 });
  assert.equal(second.items[0]?.name, "page/b");
});

test("a replacement whose ring does not start fails its caller and leaves the earlier schedule", async () => {
  const key = { tenantId: "tenant", name: "kept" };
  const at = new Date(Date.now() + 1500).toISOString();
  await scheduled({ ...key, timing: { kind: "At", at }, work: work("kept") });
  await assert.rejects(
    async () =>
      reader.REFUSING_CLOCK.schedule(
        asked({ ...key, timing: { kind: "At", at: "2030-01-01T00:00:00Z" }, work: work("unstarted") }),
      ),
    /did not start: internal error \(10001\)/,
  );
  assert.deepEqual((await firstMessageOf("kept")).message, {
    workId: `kept/${at}`,
    tenantId: "tenant",
    work: work("kept"),
  });
});

test("a Cron ring calls back even when the next ring does not start", async () => {
  const key = { tenantId: "tenant", name: "last-ring" };
  const timing = { kind: "Cron" as const, expression: "0 0 1 1 *", timeZone: "UTC" };
  await scheduled({ ...key, timing, work: work("last-ring") });
  const { ringId } = await inside.DB.prepare(
    "SELECT ring_id AS ringId FROM clock_schedules WHERE name = 'last-ring'",
  ).first<{ ringId: string }>();
  const nextAt = "2020-01-01T00:00:00.000Z";
  await reader.REFUSING_RING.create({ id: ringId, params: { ...key, ringId, nextAt } });
  assert.equal((await firstMessageOf("last-ring")).message.workId, `last-ring/${nextAt}`);
});
