import type { MetricBatchSchema } from "@tumpel/schemas";
import { count, ne, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { DurableDb } from "./db/client.ts";
import * as metricsSchema from "./db/metrics-schema.ts";
import { inJsonList } from "./db/values.ts";
import { type MetricPoint, turnIndex } from "./metrics-sink.ts";

export type MetricBatch = z.infer<typeof MetricBatchSchema>;

export type MetricKind = { metric: string; kind: string };

export type MetricsDb = DurableDb<typeof metricsSchema>;

const instrumentTable = metricsSchema.metric;

export interface MetricsLimits {
  dimensionsPerPoint: number;
  dimensionLength: number;
  retentionMs: number;
  pointsPerRecord: number;
  bytesPerRecord: number;
  rowsPerQuery: number;
  instrumentsPerTenant: number;
}

const DAY_MS = 86_400_000;

export const METRICS_LIMITS: MetricsLimits = {
  dimensionsPerPoint: 8,
  dimensionLength: 128,
  retentionMs: 90 * DAY_MS,
  pointsPerRecord: 250,
  bytesPerRecord: 120_000,
  rowsPerQuery: 10_000,
  instrumentsPerTenant: 1_000,
};

export interface Point {
  metric: string;
  at: string;
  value: number;
  dimensions: Record<string, string>;
}

export const metricPointsOf = (tenantId: string, batch: MetricBatch): MetricPoint[] => [
  ...batch.samples.map(
    (point): MetricPoint => ({
      index: tenantId,
      metric: point.metric,
      at: Date.parse(point.at),
      value: point.value,
      dimensions: point.dimensions,
    }),
  ),
  ...batch.turns.map(
    (point): MetricPoint => ({
      index: turnIndex(tenantId),
      metric: point.metric,
      at: Date.parse(point.at),
      value: point.value,
      dimensions: point.dimensions,
      turn: { turnId: point.turnId, sessionId: point.sessionId },
    }),
  ),
];

export const CHANGE_MERGED_METRIC = "change.merged";
export const CHANGE_MERGED_ORIGIN = "control-plane";
export const CHANGE_MERGED_INSTRUMENT = {
  metric: CHANGE_MERGED_METRIC,
  unit: "{change}",
  kind: "Sample",
  description: "A change merged into a session's repository, recorded when a ChangeMerged event arrives",
} as const;

export const changeMergedPointOf = (tenantId: string, point: Point): MetricPoint => ({
  index: tenantId,
  metric: point.metric,
  at: Date.parse(point.at),
  value: point.value,
  dimensions: point.dimensions,
  turn: { turnId: CHANGE_MERGED_ORIGIN, sessionId: "" },
});

export const pointCount = (batch: MetricBatch): number => batch.samples.length + batch.turns.length;

const fitsRecord = (batch: MetricBatch, limits: MetricsLimits): boolean =>
  pointCount(batch) <= limits.pointsPerRecord &&
  new TextEncoder().encode(JSON.stringify(batch)).byteLength <= limits.bytesPerRecord;

const halvesOf = <Item>(items: Item[], middle: number): [Item[], Item[]] => [
  items.slice(0, Math.max(0, middle)),
  items.slice(Math.max(0, middle)),
];

export const metricBatches = (batch: MetricBatch, limits: MetricsLimits): MetricBatch[] => {
  const { instruments, samples, turns } = batch;
  const points = pointCount(batch);
  if (points + instruments.length <= 1 || fitsRecord(batch, limits)) return [batch];
  const partsOf = (halves: MetricBatch[]): MetricBatch[] => halves.flatMap((half) => metricBatches(half, limits));
  const declaredFor = (half: Pick<MetricBatch, "samples" | "turns">): MetricBatch["instruments"] => {
    const metrics = new Set([...half.samples, ...half.turns].map(({ metric }) => metric));
    return instruments.filter(({ metric }) => metrics.has(metric));
  };
  if (points === 0)
    return partsOf(
      halvesOf(instruments, Math.ceil(instruments.length / 2)).map((half) => ({ ...batch, instruments: half })),
    );
  const used = declaredFor(batch);
  const pointless = instruments.filter((instrument) => !used.includes(instrument));
  if (pointless.length > 0 || points === 1) {
    const [apart, kept] = pointless.length > 0 ? [pointless, used] : [used, []];
    return partsOf([
      { instruments: apart, samples: [], turns: [] },
      { ...batch, instruments: kept },
    ]);
  }
  const middle = Math.ceil(points / 2);
  const [firstSamples, lastSamples] = halvesOf(samples, middle);
  const [firstTurns, lastTurns] = halvesOf(turns, middle - samples.length);
  return partsOf(
    [
      { samples: firstSamples, turns: firstTurns },
      { samples: lastSamples, turns: lastTurns },
    ].map((half) => ({ ...half, instruments: declaredFor(half) })),
  );
};

const BUILT_IN_PREFIX = "arbiter.";

export const declareInstruments = (
  db: MetricsDb,
  batch: MetricBatch,
  now: number,
  limits: MetricsLimits,
): { kinds: MetricKind[] } | { refusal: string } => {
  const known = declaredKinds(db, metricsOf(batch));
  const kinds = new Map(known.map(({ metric, kind }) => [metric, kind]));
  const fresh = batch.instruments.filter(({ metric, kind }) => !kinds.has(metric) && kinds.set(metric, kind));
  if (fresh.length > 0) {
    const declared = db
      .select({ count: count() })
      .from(instrumentTable)
      .where(ne(sql`substr(${instrumentTable.metric}, 1, ${BUILT_IN_PREFIX.length})`, BUILT_IN_PREFIX))
      .get();
    const over = fresh[Math.max(0, limits.instrumentsPerTenant - (declared?.count ?? 0))];
    if (over !== undefined)
      return {
        refusal: `metric ${over.metric} would pass the limit of ${limits.instrumentsPerTenant} metrics per tenant; send points only for the metrics the host already declared`,
      };
  }
  const refusal = kindRefusal(batch, (metric) => kinds.get(metric));
  if (refusal !== null) return { refusal };
  for (const { metric, unit, kind, description } of fresh)
    db.insert(instrumentTable).values({ metric, unit, kind, description, createdAt: now, updatedAt: now }).run();
  return { kinds: [...kinds].map(([metric, kind]) => ({ metric, kind })) };
};

export const isBuiltIn = (metric: string): boolean => metric.startsWith(BUILT_IN_PREFIX);

export const builtInRefusal = (batch: MetricBatch): string | null => {
  const reserved = metricsOf(batch).find(isBuiltIn);
  return reserved === undefined
    ? null
    : `metric ${reserved} is reserved for the control plane's own ${BUILT_IN_PREFIX}* points; give the host's metric another name`;
};

export const reserveInstruments = (db: MetricsDb, instruments: MetricBatch["instruments"], now: number): void => {
  for (const { metric, unit, kind, description } of instruments) {
    if (!isBuiltIn(metric)) throw new Error(`metric ${metric} is not a built-in ${BUILT_IN_PREFIX}* metric`);
    db.insert(instrumentTable)
      .values({ metric, unit, kind, description, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: instrumentTable.metric,
        set: {
          unit: sql`excluded.unit`,
          kind: sql`excluded.kind`,
          description: sql`excluded.description`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: or(
          ne(instrumentTable.unit, sql`excluded.unit`),
          ne(instrumentTable.kind, sql`excluded.kind`),
          ne(instrumentTable.description, sql`excluded.description`),
        ),
      })
      .run();
  }
};

export const kindRefusal = (batch: MetricBatch, kindOf: (metric: string) => string | undefined): string | null => {
  const wanted = new Map<string, string>();
  for (const { metric } of batch.samples) wanted.set(metric, "Sample");
  for (const { metric } of batch.turns) {
    if (wanted.get(metric) === "Sample")
      return `metric ${metric} has both sample and turn points in one batch; send each metric as one kind`;
    wanted.set(metric, "Turn");
  }
  for (const [metric, kind] of wanted) {
    const declared = kindOf(metric);
    if (declared === undefined)
      return `metric ${metric} has no instrument; send its MetricInstrument in the batch with its first points`;
    if (declared !== kind)
      return `metric ${metric} is a ${declared} metric but the batch sends it ${kind} points; send its points in ${declared === "Turn" ? "turns" : "samples"}`;
  }
  return null;
};

const declaredKinds = (db: MetricsDb, metrics: string[]): MetricKind[] =>
  db
    .select({ metric: instrumentTable.metric, kind: instrumentTable.kind })
    .from(instrumentTable)
    .where(inJsonList(instrumentTable.metric, metrics))
    .all();

export const metricsOf = (batch: MetricBatch): string[] => [
  ...new Set([...batch.instruments, ...batch.samples, ...batch.turns].map(({ metric }) => metric)),
];
