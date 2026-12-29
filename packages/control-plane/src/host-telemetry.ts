import { z } from "zod";
import type { MetricBatch } from "./channel/protocol.ts";
import type { Env } from "./index";
import { metricSink } from "./metrics-sink.ts";
import {
  builtInRefusal,
  kindRefusal,
  METRICS_LIMITS,
  metricBatches,
  metricPointsOf,
  metricsOf,
  pointCount,
} from "./metrics-store.ts";
import { type TenantNamespace, tenantApi } from "./tenant-api.ts";
import { SEND_TIMEOUT_MS } from "./tenant-work.ts";
import { costTurnIds, stampTurnPoints } from "./turn-metrics.ts";
import { within } from "./within.ts";
import type { WorkMessage } from "./work.ts";

const METRIC_KIND_PREFIX = "metricKind:";
const STORAGE_KEYS_PER_CALL = 128;

const STORE_ON_PREVIOUS_CODE = undefined;

const RecordedKindsSchema = z.array(z.object({ metric: z.string(), kind: z.string() }));

export const queueMetrics = async (
  queue: Queue<WorkMessage>,
  tenantId: string,
  hostId: string,
  sentAt: string,
  batch: MetricBatch,
): Promise<void> => {
  if (metricsOf(batch).length === 0) return;
  const sent = metricBatches(batch, METRICS_LIMITS).map((metrics, part) => {
    const work = { type: "RecordMetrics" as const, hostId, metrics };
    return queue.sendBatch([{ body: { workId: `metrics/${hostId}/${sentAt}/${part}`, tenantId, work } }]);
  });
  await within(SEND_TIMEOUT_MS, "the work queue", Promise.all(sent));
};

const chunksOf = <T>(items: T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / STORAGE_KEYS_PER_CALL) }, (_, index) =>
    items.slice(index * STORAGE_KEYS_PER_CALL, (index + 1) * STORAGE_KEYS_PER_CALL),
  );

export class HostTelemetry {
  private readonly env: Env;
  private readonly storage: DurableObjectStorage;
  private readonly tenants: TenantNamespace;
  private recording: Promise<void> = Promise.resolve();

  constructor(env: Env, storage: DurableObjectStorage, tenants: TenantNamespace) {
    this.env = env;
    this.storage = storage;
    this.tenants = tenants;
  }

  record(tenantId: string, hostId: string, batch: MetricBatch): Promise<void> {
    const recorded = this.recording.then(() => this.store(tenantId, hostId, batch));
    this.recording = recorded.catch(() => undefined);
    return recorded;
  }

  private async store(tenantId: string, hostId: string, { instruments, samples, turns }: MetricBatch): Promise<void> {
    if (instruments.length === 0 && samples.length === 0 && turns.length === 0) return;
    const signed = <Point extends { dimensions: Record<string, string> }>(point: Point): Point => ({
      ...point,
      dimensions: { ...point.dimensions, hostId },
    });
    const batch = {
      instruments,
      samples: samples.map(signed),
      turns: stampTurnPoints(turns, hostId, await this.handedVariables(tenantId, hostId, turns)),
    };
    const reserved = builtInRefusal(batch);
    if (reserved !== null) {
      console.error(`TelemetryRejected: host ${hostId} sent a telemetry batch the control plane refused: ${reserved}`);
      return;
    }
    const known = await this.knownKinds(metricsOf(batch));
    if (metricsOf(batch).every((metric) => known.has(metric)) && pointCount(batch) <= METRICS_LIMITS.pointsPerRecord) {
      const refusal = kindRefusal(batch, (metric) => known.get(metric));
      if (refusal !== null) {
        console.error(`TelemetryRejected: host ${hostId} sent a telemetry batch the control plane refused: ${refusal}`);
        return;
      }
      const sink = metricSink(this.env);
      for (const point of metricPointsOf(tenantId, batch)) sink.write(point);
      return;
    }
    const metrics = this.env.TENANT_METRICS.getByName(tenantId);
    for (const part of metricBatches(batch, METRICS_LIMITS)) {
      const recorded: unknown = await metrics.record(part);
      const kinds = recorded === STORE_ON_PREVIOUS_CODE ? [] : RecordedKindsSchema.parse(recorded);
      for (const fresh of chunksOf(kinds.filter(({ metric }) => !known.has(metric)))) {
        await this.storage.put(
          Object.fromEntries(fresh.map(({ metric, kind }) => [METRIC_KIND_PREFIX + metric, kind])),
        );
      }
    }
  }

  private async handedVariables(
    tenantId: string,
    hostId: string,
    turns: MetricBatch["turns"],
  ): Promise<Map<string, string[]>> {
    const turnIds = costTurnIds(turns);
    if (turnIds.length === 0) return new Map();
    const { handed } = await tenantApi(this.tenants, tenantId).call("listHandedVariables", { hostId, turnIds });
    return new Map(handed.map(({ turnId, variableNames }) => [turnId, variableNames]));
  }

  private async knownKinds(metrics: string[]): Promise<Map<string, string>> {
    const known = new Map<string, string>();
    for (const chunk of chunksOf(metrics)) {
      const stored = await this.storage.get<string>(chunk.map((metric) => METRIC_KIND_PREFIX + metric));
      for (const [key, kind] of stored) known.set(key.slice(METRIC_KIND_PREFIX.length), kind);
    }
    return known;
  }
}
