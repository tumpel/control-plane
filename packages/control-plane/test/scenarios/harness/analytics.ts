import type { TestContext } from "node:test";
import type { MetricDataPoint } from "../../../src/metrics-sink.ts";

const ANALYTICS_SQL = "https://api.cloudflare.com/client/v4/accounts/scenario/analytics_engine/sql";

export const ANALYTICS_VARS = { METRICS_ACCOUNT_ID: "scenario", METRICS_READ_TOKEN: "scenario" };

const read = (sql: string, pattern: RegExp): string | undefined => pattern.exec(sql)?.[1];

const answer = (sql: string, points: MetricDataPoint[]): Record<string, unknown>[] => {
  if (sql.startsWith("SELECT blob1 AS metric")) {
    const series = new Map(
      points.map(({ blobs: [metric = "", dimensions = ""] }) => [`${metric}\n${dimensions}`, { metric, dimensions }]),
    );
    return [...series.values()];
  }
  if (sql.startsWith("SELECT double2 AS at")) {
    const limit = Number([...sql.matchAll(/LIMIT (\d+)/g)].at(-1)?.[1]);
    return points
      .filter(({ blobs: [, , turnId] }) => turnId !== "")
      .map(({ blobs: [, dimensions, turnId, sessionId], doubles: [value, at] }) => ({
        at,
        turnId,
        sessionId,
        value,
        dimensions,
      }))
      .sort(
        (left, right) => Number(left.at) - Number(right.at) || String(left.turnId).localeCompare(String(right.turnId)),
      )
      .slice(0, limit);
  }
  const first = Number(read(sql, /floor\(\(double2 - (\d+)\) \/ \d+\)/));
  const size = Number(read(sql, /floor\(\(double2 - \d+\) \/ (\d+)\)/));
  const buckets = new Map<
    string,
    { bucket: number; side: number; bin: number; weight: number; total: number; low: number; high: number }
  >();
  for (const {
    doubles: [value = 0, at = 0, side = 0, bin = 0],
  } of points) {
    const bucket = Math.floor((at - first) / size);
    const key = `${bucket}/${side}/${bin}`;
    const held = buckets.get(key) ?? { bucket, side, bin, weight: 0, total: 0, low: value, high: value };
    buckets.set(key, {
      ...held,
      weight: held.weight + 1,
      total: held.total + value,
      low: Math.min(held.low, value),
      high: Math.max(held.high, value),
    });
  }
  return [...buckets.values()];
};

export const answersAnalytics = (t: TestContext, points: readonly MetricDataPoint[]): void => {
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    if (input !== ANALYTICS_SQL) return outbound(input, init);
    const sql = String(init?.body);
    const index = read(sql, /\bindex1 = '([^']+)'/);
    const metric = read(sql, /\bblob1 = '([^']+)'/);
    const from = Number(read(sql, /\bdouble2 >= (\d+)/));
    const to = Number(read(sql, /\bdouble2 < (\d+)/));
    const held = points.filter(
      ({ indexes: [at], blobs: [name], doubles: [, time = 0] }) =>
        at === index && (metric === undefined || name === metric) && time >= from && time < to,
    );
    return Promise.resolve(Response.json({ data: answer(sql, held) }));
  });
};
