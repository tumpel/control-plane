import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mock, test } from "node:test";
import { Miniflare } from "miniflare";
import { startRemoteProxySession, unstable_readConfig } from "wrangler";
import { newId } from "../src/id.ts";
import { queryAnalytics } from "../src/metrics-analytics.ts";
import { binOf } from "../src/metrics-histogram.ts";
import {
  type AnalyticsTable,
  type Instrument,
  MAX_GROUPS,
  type MetricSeriesQuery,
  OTHER_GROUP,
  type Outcome,
  planBuckets,
  planCatalog,
  planSeriesQuery,
  planTurnQuery,
  readCatalog,
  seriesSet,
  turnPage,
} from "../src/metrics-query.ts";
import { METRICS_LIMITS } from "../src/metrics-store.ts";

const T0 = Date.parse("2026-11-16T10:00:00+00:00");
const HOUR = 3_600_000;
const DAY = 86_400_000;
const TABLE: AnalyticsTable = { dataset: "tumpel_metrics", tenantId: "tenant-1" };
const COST: Instrument = { metric: "turn.cost", unit: "uUSD", kind: "Turn", description: "What a turn cost" };

const iso = (at: number): string => new Date(at).toISOString();

const value = <T>(outcome: Outcome<T>): T => {
  assert.ok(outcome.ok, outcome.ok ? "" : `${outcome.problem.title}: ${outcome.problem.detail}`);
  return outcome.value;
};

const rowsOf = (points: readonly { bucket: number; value: number; groups?: string[] }[]) =>
  points.map(({ bucket, value: point, groups }) => ({
    bucket,
    ...Object.fromEntries((groups ?? []).map((slot, index) => [`g${index}`, slot])),
    side: binOf(point).side,
    bin: binOf(point).index,
    weight: "1",
    total: point,
    low: point,
    high: point,
  }));

test("a filter ORs the values of one dimension across every slot and ANDs different dimensions", () => {
  const { sql } = value(
    planSeriesQuery(
      TABLE,
      "turn.cost",
      { from: iso(T0), to: iso(T0 + HOUR), bucket: "Hour", filter: ["harness:Pi", "harness:Codex", "model:a"] },
      T0,
      METRICS_LIMITS,
    ),
  );
  const slots = Array.from({ length: 8 }, (_, slot) => `blob${5 + slot}`);
  assert.ok(sql.includes(`(${slots.map((blob) => `${blob} IN ('harness=Pi', 'harness=Codex')`).join(" OR ")})`));
  assert.ok(sql.includes(` AND (${slots.map((blob) => `${blob} IN ('model=a')`).join(" OR ")})`));
  assert.ok(sql.includes(`FROM tumpel_metrics WHERE index1 = 'tenant-1' AND blob1 = 'turn.cost' AND `));
  assert.match(sql, / LIMIT 10001$/);
});

const pointOf = (
  metric: string,
  turnId: string,
  sessionId: string,
  at: number,
  pointValue: number,
  dimensions: Record<string, string>,
) => {
  const entries = Object.entries(dimensions).sort(([left], [right]) => (left < right ? -1 : 1));
  const canonical = `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${JSON.stringify(entryValue)}`).join(",")}}`;
  const slots = Array.from({ length: 8 }, (_, slot) => {
    const entry = entries[slot];
    return entry === undefined ? "" : `${entry[0]}=${entry[1]}`;
  });
  const bin = binOf(pointValue);
  return {
    indexes: ["tenant-1"],
    blobs: [metric, canonical, turnId, sessionId, ...slots],
    doubles: [pointValue, at, bin.side, bin.index],
  };
};

const endpointRows = async (sql: string, rows: unknown[]) => {
  const calls: { url: string; body: string }[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body) });
    return new Response(JSON.stringify({ data: rows }), { status: 200 });
  });
  try {
    const result = await queryAnalytics({ METRICS_ACCOUNT_ID: "account", METRICS_READ_TOKEN: "token" }, sql);
    return { result, calls };
  } finally {
    fetchMock.mock.restore();
  }
};

test("a turn point recorded again with persona dimensions reads back once, as the persona-stamped copy", async () => {
  const window = { from: iso(T0), to: iso(T0 + HOUR) };
  const base = { harness: "Pi", repository: "https://github.com/acme/app", tokenKind: "Input" };
  const stamped = { ...base, personaId: "persona-1", personaName: "Wise Owl" };
  const points = [
    pointOf("turn.tokens", "turn-1", "session-1", T0, 5, base),
    pointOf("turn.tokens", "turn-1", "session-1", T0, 5, stamped),
  ];
  const slotOf = (point: (typeof points)[number] | undefined) =>
    point?.blobs?.indexOf("repository=https://github.com/acme/app");
  assert.notEqual(slotOf(points[0]), slotOf(points[1]));

  const ungrouped = value(planSeriesQuery(TABLE, "turn.tokens", { ...window, bucket: "Hour" }, T0, METRICS_LIMITS));
  assert.ok(ungrouped.sql.includes("argMax(_sample_interval"));
  assert.ok(ungrouped.sql.includes("UNION ALL"));
  assert.ok(ungrouped.sql.includes("format('{}:{}', length("));
  const { result: ungroupedRows, calls } = await endpointRows(ungrouped.sql, rowsOf([{ bucket: 0, value: 5 }]));
  assert.equal(calls[0]?.url, "https://api.cloudflare.com/client/v4/accounts/account/analytics_engine/sql");
  assert.equal(calls[0]?.body, `${ungrouped.sql} FORMAT JSON`);
  const ungroupedSet = value(seriesSet(COST, { ...window, bucket: "Hour" }, ungrouped, ungroupedRows, METRICS_LIMITS));
  assert.equal(ungroupedSet.series.length, 1);
  assert.equal(ungroupedSet.series[0]?.points[0]?.count, 1);
  assert.equal(ungroupedSet.series[0]?.points[0]?.sum, 5);

  const groupedQuery = { ...window, bucket: "Hour" as const, groupBy: ["personaId"] };
  const grouped = value(planSeriesQuery(TABLE, "turn.tokens", groupedQuery, T0, METRICS_LIMITS));
  const { result: groupedRows } = await endpointRows(
    grouped.sql,
    rowsOf([{ bucket: 0, value: 5, groups: ["personaId=persona-1"] }]),
  );
  const groupedSet = value(seriesSet(COST, groupedQuery, grouped, groupedRows, METRICS_LIMITS));
  assert.deepEqual(
    groupedSet.series.map(({ group, points: counted }) => [group, counted.map(({ count, sum }) => [count, sum])]),
    [[{ personaId: "persona-1" }, [[1, 5]]]],
  );

  const turns = value(planTurnQuery(TABLE, "turn.tokens", window));
  const { result: turnRows } = await endpointRows(turns.sql, [
    { at: T0, turnId: "turn-1", sessionId: "session-1", value: 5, dimensions: points[1]?.blobs?.[1] },
  ]);
  const page = turnPage(turnRows, window, turns);
  assert.equal(page.points.length, 1);
  assert.deepEqual(page.points[0]?.dimensions, stamped);
});

const LIVE_ACCOUNT_ID = process.env.METRICS_ACCOUNT_ID;
const LIVE_READ_TOKEN = process.env.METRICS_READ_TOKEN;
const LIVE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const LIVE_ENABLED = [LIVE_ACCOUNT_ID, LIVE_READ_TOKEN, LIVE_API_TOKEN].every((set) => set !== undefined);
const LIVE_TOKENS = { metric: "turn.tokens", unit: "tok", kind: "Turn", description: "A live run's tokens" } as const;

test(
  "a live Workers Analytics Engine run reads a re-recorded turn point once in the grouped and the ungrouped totals, with its dimension in a different slot",
  { skip: !LIVE_ENABLED && "set METRICS_ACCOUNT_ID, METRICS_READ_TOKEN and CLOUDFLARE_API_TOKEN" },
  async () => {
    const config = unstable_readConfig({
      config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
      env: "dev",
    });
    const session = await startRemoteProxySession(
      { TENANT_METRICS: { type: "durable_object_namespace", class_name: "TenantMetrics" } },
      { workerName: config.name },
    );
    const miniflare = new Miniflare({
      modules: true,
      script: "export default {}",
      durableObjects: {
        TENANT_METRICS: { className: "TenantMetrics", remoteProxyConnectionString: session.remoteProxyConnectionString },
      },
    });
    try {
      const tenantId = `live-${newId()}`;
      const metrics = (await miniflare.getDurableObjectNamespace("TENANT_METRICS")).getByName(tenantId) as unknown as {
        record(batch: unknown): Promise<unknown>;
      };
      const at = Date.now();
      const base = { harness: "Pi", repository: "https://github.com/acme/app", tokenKind: "Input" };
      const stamped = { ...base, personaId: "persona-1", personaName: "Wise Owl" };
      const points = [
        pointOf("turn.tokens", "turn-live-1", "session-live-1", at, 5, base),
        pointOf("turn.tokens", "turn-live-1", "session-live-1", at, 5, stamped),
      ];
      const slotOf = (point: (typeof points)[number] | undefined) =>
        point?.blobs?.indexOf("repository=https://github.com/acme/app");
      assert.notEqual(slotOf(points[0]), slotOf(points[1]));
      await metrics.record({
        instruments: [LIVE_TOKENS],
        samples: [],
        turns: [
          {
            metric: "turn.tokens",
            at: iso(at),
            value: 5,
            dimensions: base,
            turnId: "turn-live-1",
            sessionId: "session-live-1",
          },
          {
            metric: "turn.tokens",
            at: iso(at),
            value: 5,
            dimensions: stamped,
            turnId: "turn-live-1",
            sessionId: "session-live-1",
          },
        ],
      });

      const table: AnalyticsTable = { dataset: "tumpel_metrics_dev", tenantId };
      const now = Date.now();
      const window = { from: iso(now - HOUR), to: iso(now + HOUR) };
      const liveEnv = { METRICS_ACCOUNT_ID: LIVE_ACCOUNT_ID, METRICS_READ_TOKEN: LIVE_READ_TOKEN };
      const ungrouped = value(
        planSeriesQuery(table, "turn.tokens", { ...window, bucket: "Hour" }, now, METRICS_LIMITS),
      );
      const groupedQuery = { ...window, bucket: "Hour" as const, groupBy: ["personaId"] };
      const grouped = value(planSeriesQuery(table, "turn.tokens", groupedQuery, now, METRICS_LIMITS));
      const turns = value(planTurnQuery(table, "turn.tokens", window));
      const read = async () => ({
        ungrouped: value(
          seriesSet(
            LIVE_TOKENS,
            { ...window, bucket: "Hour" },
            ungrouped,
            await queryAnalytics(liveEnv, ungrouped.sql),
            METRICS_LIMITS,
          ),
        ),
        grouped: value(
          seriesSet(LIVE_TOKENS, groupedQuery, grouped, await queryAnalytics(liveEnv, grouped.sql), METRICS_LIMITS),
        ),
        page: turnPage(await queryAnalytics(liveEnv, turns.sql), window, turns),
      });
      let live = await read();
      for (let waited = 0; waited < 60_000 && live.ungrouped.series[0]?.points[0]?.count !== 1; waited += 3_000) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        live = await read();
      }
      assert.equal(live.ungrouped.series.length, 1);
      assert.equal(live.ungrouped.series[0]?.points[0]?.count, 1);
      assert.equal(live.ungrouped.series[0]?.points[0]?.sum, 5);
      assert.deepEqual(
        live.grouped.series.map(({ group, points: counted }) => [group, counted.map(({ count, sum }) => [count, sum])]),
        [[{ personaId: "persona-1" }, [[1, 5]]]],
      );
      assert.equal(live.page.points.length, 1);
      assert.deepEqual(live.page.points[0]?.dimensions, stamped);
    } finally {
      await miniflare.dispose();
      await session.dispose();
    }
  },
);

test("a filter, group or session holding a quote or space is refused before it reaches a query", () => {
  const window = { from: iso(T0), to: iso(T0 + HOUR) };
  const refusals = [
    planSeriesQuery(
      TABLE,
      "turn.cost",
      { ...window, bucket: "Hour", filter: ["harness:Pi' OR 1=1"] },
      T0,
      METRICS_LIMITS,
    ),
    planSeriesQuery(TABLE, "turn.cost", { ...window, bucket: "Hour", groupBy: ["har ness"] }, T0, METRICS_LIMITS),
    planTurnQuery(TABLE, "turn.cost", { ...window, sessionId: "s'1" }),
    planCatalog(TABLE, { ...window, filter: ["model:a b"] }, METRICS_LIMITS),
  ];
  for (const refused of refusals) {
    assert.ok(!refused.ok);
    assert.equal(refused.problem.code, "InvalidRequest");
  }
});

test("a filter of a 128-character dimension and value plans a query, and one character more is refused", () => {
  const window = { from: iso(T0), to: iso(T0 + HOUR), bucket: "Hour" as const };
  const longest = `${"d".repeat(128)}:${"v".repeat(128)}`;
  assert.ok(planSeriesQuery(TABLE, "turn.cost", { ...window, filter: [longest] }, T0, METRICS_LIMITS).ok);
  assert.ok(planSeriesQuery(TABLE, "turn.cost", { ...window, groupBy: ["g".repeat(128)] }, T0, METRICS_LIMITS).ok);
  const refused = planSeriesQuery(TABLE, "turn.cost", { ...window, filter: [`${longest}v`] }, T0, METRICS_LIMITS);
  assert.ok(!refused.ok);
  assert.equal(refused.problem.code, "InvalidRequest");
});

test("group-by keys each row by its slot value and folds groups past the cap into Other", () => {
  const query: MetricSeriesQuery = { from: iso(T0), to: iso(T0 + HOUR), bucket: "Hour", groupBy: ["model"] };
  const planned = value(planSeriesQuery(TABLE, "turn.cost", query, T0, METRICS_LIMITS));
  const rows = rowsOf([
    { bucket: 0, value: 10, groups: ["model=a"] },
    { bucket: 0, value: 30, groups: ["model=a"] },
    { bucket: 0, value: 20, groups: ["model=b"] },
    { bucket: 0, value: 5, groups: [""] },
    { bucket: 0, value: 5, groups: [""] },
    { bucket: 0, value: 5, groups: [""] },
    ...Array.from({ length: MAX_GROUPS + 2 }, (_, index) => ({
      bucket: 0,
      value: 1,
      groups: [`model=m${String(index).padStart(2, "0")}`],
    })),
  ]);

  const set = value(seriesSet(COST, query, planned, rows, METRICS_LIMITS));
  assert.equal(set.series.length, MAX_GROUPS + 1);
  assert.deepEqual(
    set.series.slice(0, 2).map(({ group, points }) => ({ group, count: points[0]?.count, sum: points[0]?.sum })),
    [
      { group: {}, count: 3, sum: 15 },
      { group: { model: "a" }, count: 2, sum: 40 },
    ],
  );
  assert.deepEqual(set.series.at(-1)?.group, { model: OTHER_GROUP });
  assert.equal(set.series.at(-1)?.points[0]?.count, 5);
});

test("Day buckets start at midnight in the offset of from", () => {
  const query: MetricSeriesQuery = {
    from: "2026-11-15T12:00:00+02:00",
    to: "2026-11-17T00:00:00+02:00",
    bucket: "Day",
  };
  const planned = value(planSeriesQuery(TABLE, "turn.cost", query, T0, METRICS_LIMITS));
  assert.equal(planned.plan.first, Date.parse("2026-11-15T00:00:00+02:00"));

  const days = value(
    seriesSet(
      COST,
      query,
      planned,
      rowsOf([
        { bucket: 0, value: 1 },
        { bucket: 1, value: 2 },
        { bucket: 1, value: 4 },
      ]),
      METRICS_LIMITS,
    ),
  );
  assert.deepEqual(
    days.series[0]?.points.map(({ bucketStart, count, sum }) => ({ bucketStart, count, sum })),
    [
      { bucketStart: "2026-11-15T00:00:00+02:00", count: 1, sum: 1 },
      { bucketStart: "2026-11-16T00:00:00+02:00", count: 2, sum: 6 },
    ],
  );
});

test("percentiles of a bucket come from its rows' histogram bins within 5 % of the exact value", () => {
  const query: MetricSeriesQuery = { from: iso(T0), to: iso(T0 + HOUR), bucket: "Hour" };
  const planned = value(planSeriesQuery(TABLE, "turn.cost", query, T0, METRICS_LIMITS));
  const values = Array.from({ length: 1_000 }, (_, index) => 1.3 ** (index % 40) * (1 + (index % 7) / 7));

  const [point] =
    value(seriesSet(COST, query, planned, rowsOf(values.map((cost) => ({ bucket: 0, value: cost }))), METRICS_LIMITS))
      .series[0]?.points ?? [];
  assert.ok(point);
  assert.equal(point.count, values.length);
  const sorted = [...values].sort((left, right) => left - right);
  for (const [quantile, estimate] of [
    [0.5, point.p50],
    [0.9, point.p90],
    [0.99, point.p99],
  ] as const) {
    const exact = sorted[Math.ceil(quantile * sorted.length) - 1] ?? Number.NaN;
    assert.ok(Math.abs(estimate - exact) / exact <= 0.05, `p${quantile * 100} ${estimate} is not near ${exact}`);
  }
});

test("a range past 500 buckets or past retention is refused with a range that fits", () => {
  const tooMany = planBuckets(
    "Minute",
    { from: "2026-11-16T10:00:00+01:00", to: "2026-11-17T10:00:00+01:00" },
    T0,
    METRICS_LIMITS,
  );
  assert.ok(!tooMany.ok);
  assert.equal(tooMany.problem.code, "MetricRangeTooLarge");
  assert.match(tooMany.problem.fix, /from 2026-11-16T10:00:00\+01:00 to 2026-11-16T18:20:00\+01:00/);

  const tooOld = planBuckets("Hour", { from: iso(T0 - 91 * DAY), to: iso(T0 - 91 * DAY + HOUR) }, T0, METRICS_LIMITS);
  assert.ok(!tooOld.ok);
  assert.match(tooOld.problem.fix, /from 2026-08-18T10:00:00Z to 2026-08-18T11:00:00Z/);

  assert.ok(planBuckets("Hour", { from: iso(T0 - 20 * DAY), to: iso(T0) }, T0, METRICS_LIMITS).ok);
  const backwards = planBuckets("Hour", { from: iso(T0), to: iso(T0) }, T0, METRICS_LIMITS);
  assert.ok(!backwards.ok);
  assert.equal(backwards.problem.code, "InvalidRequest");
});

test("the catalog lists declared metrics with each dimension's values and series counts, and refuses past its row cap", () => {
  const query = { from: iso(T0 - HOUR), to: iso(T0 + HOUR) };
  const catalog = value(
    readCatalog(
      [COST, { metric: "host.cpu.busy", unit: "1", kind: "Sample", description: "Busy share" }],
      [
        { metric: "turn.cost", dimensions: '{"harness":"Pi","model":"a"}' },
        { metric: "turn.cost", dimensions: '{"harness":"Pi","model":"b"}' },
        { metric: "turn.cost", dimensions: '{"harness":"Codex","model":"a"}' },
      ],
      query,
      METRICS_LIMITS,
    ),
  );
  assert.deepEqual(catalog.metrics, [
    {
      ...COST,
      facets: [
        {
          dimension: "harness",
          values: [
            { value: "Codex", seriesCount: 1 },
            { value: "Pi", seriesCount: 2 },
          ],
        },
        {
          dimension: "model",
          values: [
            { value: "a", seriesCount: 2 },
            { value: "b", seriesCount: 1 },
          ],
        },
      ],
    },
  ]);

  const crowded = readCatalog(
    [COST],
    Array.from({ length: METRICS_LIMITS.rowsPerQuery + 1 }, (_, index) => ({
      metric: "turn.cost",
      dimensions: `{"model":"m${index}"}`,
    })),
    query,
    METRICS_LIMITS,
  );
  assert.ok(!crowded.ok);
  assert.equal(crowded.problem.code, "MetricRangeTooLarge");
});

test("turns page in order and the next page's query starts after the cursor", () => {
  const window = { from: "2026-11-16T11:00:00+01:00", to: iso(T0 + HOUR) };
  const first = value(planTurnQuery(TABLE, "turn.cost", window, 2));
  const rows = [0, 1, 2].map((index) => ({
    at: T0 + index * 60_000,
    turnId: `turn-${index}`,
    sessionId: "session-1",
    value: index,
    dimensions: '{"harness":"Pi"}',
  }));

  const page = turnPage(rows, window, first);
  assert.deepEqual(
    page.points.map(({ turnId, at }) => [turnId, at]),
    [
      ["turn-0", "2026-11-16T11:00:00+01:00"],
      ["turn-1", "2026-11-16T11:01:00+01:00"],
    ],
  );
  assert.equal(page.finished, false);
  assert.deepEqual(page.points[0]?.dimensions, { harness: "Pi" });

  const next = value(planTurnQuery(TABLE, "turn.cost", { ...window, cursor: page.cursor, sessionId: "session-1" }, 2));
  assert.ok(next.sql.includes(`(double2 > ${T0 + 60_000} OR (double2 = ${T0 + 60_000} AND blob3 > 'turn-1'))`));
  assert.ok(next.sql.includes("blob4 = 'session-1'"));
  assert.ok(next.sql.endsWith("ORDER BY at, turnId LIMIT 3"));

  const garbled = planTurnQuery(TABLE, "turn.cost", { ...window, cursor: "not-a-cursor" });
  assert.ok(!garbled.ok);
  assert.equal(garbled.problem.code, "InvalidRequest");
});
