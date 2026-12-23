import type { TriggerLimitScopeSchema } from "@tumpel/schemas";
import type { z } from "zod";
import type { LimitClient } from "./client-rate.ts";
import type { RateLimitKind } from "./limits.ts";
import { binOf } from "./metrics-histogram.ts";

export const DIMENSION_SLOTS = 8;
export const FIRST_SLOT_BLOB = 5;

export interface DimensionLimits {
  dimensionsPerPoint: number;
  dimensionLength: number;
}

const DEFAULT_DIMENSION_LIMITS: DimensionLimits = {
  dimensionsPerPoint: DIMENSION_SLOTS,
  dimensionLength: 128,
};

export interface NormalisedDimensions {
  entries: [string, string][];
  canonical: string;
}

export const normaliseDimensions = (
  dimensions: Readonly<Record<string, string>>,
  limits: DimensionLimits,
): NormalisedDimensions => {
  const entries = Object.entries(dimensions)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .slice(0, Math.min(limits.dimensionsPerPoint, DIMENSION_SLOTS))
    .map(([key, value]): [string, string] => [
      key.slice(0, limits.dimensionLength),
      value.slice(0, limits.dimensionLength),
    ]);
  const canonical = `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(",")}}`;
  return { entries, canonical };
};

export interface MetricPoint {
  index: string;
  metric: string;
  at: number;
  value: number;
  dimensions: Record<string, string>;
  turn?: { turnId: string; sessionId: string };
}

export interface MetricSink {
  write(point: MetricPoint): void;
}

export interface AnalyticsEngineWriter {
  writeDataPoint(point: MetricDataPoint): void;
}

export interface MetricSinkEnv {
  METRICS: AnalyticsEngineWriter;
  METRIC_SINK?: MetricSink;
}

export interface MetricDataPoint {
  indexes: string[];
  blobs: string[];
  doubles: number[];
}

export const dataPointOf = (
  point: MetricPoint,
  limits: DimensionLimits = DEFAULT_DIMENSION_LIMITS,
): MetricDataPoint => {
  const { entries, canonical } = normaliseDimensions(point.dimensions, limits);
  const slots = Array.from({ length: DIMENSION_SLOTS }, (_, slot) => {
    const entry = entries[slot];
    return entry === undefined ? "" : `${entry[0]}=${entry[1]}`;
  });
  const { side, index } = binOf(point.value);
  return {
    indexes: [point.index],
    blobs: [point.metric, canonical, point.turn?.turnId ?? "", point.turn?.sessionId ?? "", ...slots],
    doubles: [point.value, point.at, side, index],
  };
};

export const analyticsEngineSink = (
  dataset: AnalyticsEngineWriter,
  limits: DimensionLimits = DEFAULT_DIMENSION_LIMITS,
): MetricSink => ({
  write: (point) => dataset.writeDataPoint(dataPointOf(point, limits)),
});

export const metricSink = (env: MetricSinkEnv): MetricSink => env.METRIC_SINK ?? analyticsEngineSink(env.METRICS);

export const CONTROL_PLANE_METRIC_INDEX = "control-plane";

export const operationalIndex = (tenantId: string | undefined): string =>
  tenantId === undefined ? CONTROL_PLANE_METRIC_INDEX : `${CONTROL_PLANE_METRIC_INDEX}:${tenantId}`;

export const turnIndex = (tenantId: string): string => `turn:${tenantId}`;

export const writeOperationalMetric = (env: MetricSinkEnv, point: MetricPoint): void => {
  try {
    metricSink(env).write(point);
  } catch (error) {
    console.error(`MetricPointDropped: failed to write ${point.metric}`, error);
  }
};

export const writeRateRefused = (
  env: MetricSinkEnv,
  tenantId: string,
  limit: RateLimitKind | `WakeTriggersPer${z.infer<typeof TriggerLimitScopeSchema>}`,
  clientKind: LimitClient["kind"] | "Person",
  at: number,
): void =>
  writeOperationalMetric(env, {
    index: operationalIndex(tenantId),
    metric: "controlplane.rate.refused",
    at,
    value: 1,
    dimensions: { limit, clientKind },
  });
