import { DurableObject } from "cloudflare:workers";
import { MetricBatchSchema } from "@tumpel/schemas";
import metrics0001 from "../migrations/metrics/0001_metrics.sql";
import metrics0002 from "../migrations/metrics/0002_metrics_in_analytics_engine.sql";
import { durableDb } from "./db/client.ts";
import * as metricsSchema from "./db/metrics-schema.ts";
import { migrateDurableObject } from "./durable-migrate";
import type { Outcome } from "./hosts";
import type { Env } from "./index";
import { queryAnalytics } from "./metrics-analytics.ts";
import {
  type AnalyticsTable,
  instrumentOf,
  instrumentOrRefusal,
  instrumentsOf,
  type MetricCatalog,
  type MetricSeriesQuery,
  type MetricSeriesSet,
  type MetricTurnPage,
  type MetricTurnQuery,
  type MetricWindow,
  planCatalog,
  planSeriesQuery,
  planTurnQuery,
  readCatalog,
  seriesSet,
  turnPage,
} from "./metrics-query.ts";
import { metricSink } from "./metrics-sink.ts";
import {
  builtInRefusal,
  CHANGE_MERGED_INSTRUMENT,
  CHANGE_MERGED_METRIC,
  declaredKinds,
  declareInstruments,
  isBuiltIn,
  kindRefusal,
  METRICS_LIMITS,
  MetricsRefused,
  metricPointsOf,
  metricsOf,
  pointCount,
  reserveInstruments,
} from "./metrics-store.ts";

export const METRICS_MIGRATIONS = [
  { name: "0001_metrics", sql: metrics0001 },
  { name: "0002_metrics_in_analytics_engine", sql: metrics0002 },
];

export class TenantMetrics extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      await migrateDurableObject(ctx.storage, METRICS_MIGRATIONS);
    });
  }

  record(batch: unknown): { metric: string; kind: string }[] {
    const parsed = MetricBatchSchema.safeParse(batch);
    if (!parsed.success) {
      throw new MetricsRefused(
        `the metric batch does not match MetricBatch in typespec: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "batch"}: ${issue.message}`).join("; ")}; fix the points its sender built`,
      );
    }
    if (pointCount(parsed.data) > METRICS_LIMITS.pointsPerRecord) {
      throw new Error(
        `the metric batch holds ${pointCount(parsed.data)} points, more than the ${METRICS_LIMITS.pointsPerRecord} one call may write; split it with metricBatches`,
      );
    }
    const reserved = builtInRefusal(parsed.data);
    if (reserved !== null) throw new MetricsRefused(reserved);
    const db = durableDb(this.ctx.storage, metricsSchema);
    const kinds = this.ctx.storage.transactionSync(() => {
      declareInstruments(db, parsed.data.instruments, Date.now(), METRICS_LIMITS);
      const declared = declaredKinds(db, metricsOf(parsed.data));
      const refusal = kindRefusal(parsed.data, (metric) => declared.find((each) => each.metric === metric)?.kind);
      if (refusal !== null) throw new MetricsRefused(refusal);
      return declared;
    });
    const sink = metricSink(this.env);
    for (const point of metricPointsOf(this.table().tenantId, parsed.data)) {
      sink.write(point);
    }
    return kinds;
  }

  recordOrRefuse(batch: unknown): { kinds: { metric: string; kind: string }[] } | { refusal: string } {
    try {
      return { kinds: this.record(batch) };
    } catch (error: unknown) {
      if (error instanceof MetricsRefused) return { refusal: error.message };
      throw error;
    }
  }

  recordBuiltIn(batch: unknown): void {
    const parsed = MetricBatchSchema.parse(batch);
    const foreign = metricsOf(parsed).find((metric) => !isBuiltIn(metric));
    if (foreign !== undefined) throw new Error(`recordBuiltIn takes only built-in metrics, and got ${foreign}`);
    if (parsed.turns.length > 0) throw new Error("built-in metrics are Sample points, and the batch holds turn points");
    reserveInstruments(durableDb(this.ctx.storage, metricsSchema), parsed.instruments, Date.now());
    const sink = metricSink(this.env);
    for (const point of metricPointsOf(this.table().tenantId, parsed)) {
      sink.write(point);
    }
  }

  async catalog(query: MetricWindow): Promise<Outcome<MetricCatalog>> {
    const planned = planCatalog(this.table(), query, METRICS_LIMITS);
    if (!planned.ok) return planned;
    const instruments = instrumentsOf(durableDb(this.ctx.storage, metricsSchema));
    if (instruments.length === 0) return readCatalog(instruments, [], query, METRICS_LIMITS);
    const rows = await queryAnalytics(this.env, planned.value.sql);
    if (!rows.ok) return rows;
    return readCatalog(instruments, rows.value, query, METRICS_LIMITS);
  }

  async query(metric: string, query: MetricSeriesQuery): Promise<Outcome<MetricSeriesSet>> {
    const instrument =
      metric === CHANGE_MERGED_METRIC
        ? { ok: true as const, value: CHANGE_MERGED_INSTRUMENT }
        : instrumentOrRefusal(metric, instrumentOf(durableDb(this.ctx.storage, metricsSchema), metric));
    if (!instrument.ok) return instrument;
    const planned = planSeriesQuery(this.table(), metric, query, Date.now(), METRICS_LIMITS);
    if (!planned.ok) return planned;
    const rows = await queryAnalytics(this.env, planned.value.sql);
    if (!rows.ok) return rows;
    return seriesSet(instrument.value, query, planned.value, rows.value, METRICS_LIMITS);
  }

  async turns(metric: string, query: MetricTurnQuery): Promise<Outcome<MetricTurnPage>> {
    const instrument = instrumentOrRefusal(metric, instrumentOf(durableDb(this.ctx.storage, metricsSchema), metric));
    if (!instrument.ok) return instrument;
    const planned = planTurnQuery(this.table(), metric, query);
    if (!planned.ok) return planned;
    const rows = await queryAnalytics(this.env, planned.value.sql);
    if (!rows.ok) return rows;
    return { ok: true, value: turnPage(rows.value, query, planned.value) };
  }

  private table(): AnalyticsTable {
    const tenantId = this.ctx.id.name;
    if (tenantId === undefined) throw new Error("the metrics store was reached by id, not by its tenant name");
    return { dataset: this.env.METRICS_DATASET, tenantId };
  }
}
