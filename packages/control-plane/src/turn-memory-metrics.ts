import { TurnMemoryDimensionSchema, TurnMemoryPositionSchema } from "@tumpel/schemas";
import type { z } from "zod";
import {
  badCursor,
  type DimensionFilter,
  decodeCursor,
  encodeCursor,
  formatAt,
  type Instrument,
  invalid,
  type MetricCatalog,
  type MetricSeriesQuery,
  type MetricSeriesSet,
  type MetricTurnPage,
  type MetricTurnQuery,
  type MetricWindow,
  type Outcome,
  offsetOf,
  planBuckets,
  readCatalog,
  splitFilter,
  TURN_PAGE_SIZE,
  tooManyRows,
  windowOf,
} from "./metrics-query.ts";
import { METRICS_LIMITS, type MetricBatch } from "./metrics-store.ts";
import type { TenantInput, TenantResult, tenantApi } from "./tenant-api.ts";

type Tenant = Pick<ReturnType<typeof tenantApi>, "call">;
type Dimension = z.infer<typeof TurnMemoryDimensionSchema>;
type Group = Extract<TenantResult<"groupTurnMemory">["grouped"], { kind: "Grouped" }>["groups"][number];

export const TURN_MEMORY_METRIC = "turn.memory.used";
const TURN_MEMORY: Instrument = {
  metric: TURN_MEMORY_METRIC,
  unit: "MiB",
  kind: "Turn",
  description: "Most memory in use in the box during a turn, without the file cache the kernel can give back",
};
const DIMENSIONS = TurnMemoryDimensionSchema.options;

export const splitTurnMemory = ({
  instruments,
  samples,
  turns,
}: MetricBatch): { stored: MetricBatch; memory: TenantInput<"recordTurnMemory">["turns"] } => ({
  stored: {
    instruments: instruments.filter(({ metric }) => metric !== TURN_MEMORY_METRIC),
    samples,
    turns: turns.filter(({ metric }) => metric !== TURN_MEMORY_METRIC),
  },
  memory: turns
    .filter(({ metric }) => metric === TURN_MEMORY_METRIC)
    .map(({ turnId, value }) => ({ turnId, usedMib: value })),
});

const isDimension = (text: string): text is Dimension => TurnMemoryDimensionSchema.safeParse(text).success;

const dimensionsIn = (names: readonly string[]): Outcome<Dimension[]> => {
  const other = names.find((name) => !isDimension(name));
  if (other === undefined) return { ok: true, value: names.filter(isDimension) };
  return invalid(
    `the metric ${TURN_MEMORY_METRIC} has no dimension ${JSON.stringify(other)}`,
    `Filter and group ${TURN_MEMORY_METRIC} by ${DIMENSIONS.join(", ")} only`,
  );
};

const filterIn = (split: DimensionFilter): Outcome<TenantInput<"groupTurnMemory">["filter"]> => {
  const dimensions = dimensionsIn([...split.keys()]);
  if (!dimensions.ok) return dimensions;
  return { ok: true, value: dimensions.value.map((dimension) => ({ dimension, values: split.get(dimension) ?? [] })) };
};

const dimensionsOf = (
  turns: { [Key in Dimension]?: string | undefined },
  dimensions: readonly Dimension[],
): Record<string, string> =>
  Object.fromEntries(
    dimensions.flatMap((dimension) => {
      const value = turns[dimension];
      return value === undefined ? [] : [[dimension, value]];
    }),
  );

const groupsIn = async (
  tenant: Tenant,
  query: MetricWindow,
  input: TenantInput<"groupTurnMemory">,
): Promise<Outcome<Group[]>> => {
  const { grouped } = await tenant.call("groupTurnMemory", input);
  if (grouped.kind === "GroupsOverLimit") return tooManyRows(query, METRICS_LIMITS.rowsPerQuery, TURN_MEMORY_METRIC);
  return { ok: true, value: grouped.groups };
};

export const turnMemoryCatalog = async (
  tenant: Tenant,
  tenantId: string,
  query: MetricWindow,
): Promise<Outcome<MetricCatalog>> => {
  const window = windowOf(query);
  if (!window.ok) return window;
  const split = splitFilter(query.filter);
  if (!split.ok) return split;
  const filter = filterIn(split.value);
  if (!filter.ok) return { ok: true, value: { metrics: [] } };
  const { from, to } = window.value;
  const groups = await groupsIn(tenant, query, {
    tenantId,
    from,
    to,
    filter: filter.value,
    bucketMs: to - from,
    groupBy: DIMENSIONS,
  });
  if (!groups.ok) return groups;
  const series = groups.value.map((group) => ({
    metric: TURN_MEMORY_METRIC,
    dimensions: JSON.stringify(dimensionsOf(group, DIMENSIONS)),
  }));
  return readCatalog([TURN_MEMORY], series, query, METRICS_LIMITS);
};

export const turnMemorySeries = async (
  tenant: Tenant,
  tenantId: string,
  query: MetricSeriesQuery,
): Promise<Outcome<MetricSeriesSet>> => {
  const plan = planBuckets(query.bucket, query, Date.now(), METRICS_LIMITS);
  if (!plan.ok) return plan;
  const split = splitFilter(query.filter);
  if (!split.ok) return split;
  const filter = filterIn(split.value);
  if (!filter.ok) return filter;
  const groupBy = dimensionsIn(query.groupBy ?? []);
  if (!groupBy.ok) return groupBy;
  const { first, to, size } = plan.value;
  const groups = await groupsIn(tenant, query, {
    tenantId,
    from: first,
    to,
    filter: filter.value,
    bucketMs: size,
    groupBy: groupBy.value,
  });
  if (!groups.ok) return groups;
  const offset = offsetOf(query.from);
  const series = new Map<string, MetricSeriesSet["series"][number] & { turns: number }>();
  for (const each of groups.value.toSorted((left, right) => left.bucketStart - right.bucketStart)) {
    const group = dimensionsOf(each, groupBy.value);
    const key = JSON.stringify(group);
    const held = series.get(key) ?? { group, points: [], turns: 0 };
    series.set(key, held);
    held.turns += each.count;
    held.points.push({
      bucketStart: formatAt(each.bucketStart, offset),
      count: each.count,
      sum: each.sumMib,
      min: each.minMib,
      max: each.maxMib,
      p50: each.p50Mib,
      p90: each.p90Mib,
      p99: each.p99Mib,
    });
  }
  return {
    ok: true,
    value: {
      metric: TURN_MEMORY_METRIC,
      unit: TURN_MEMORY.unit,
      bucket: query.bucket,
      series: [...series.values()]
        .sort((left, right) => right.turns - left.turns)
        .map(({ group, points }) => ({ group, points })),
    },
  };
};

export const turnMemoryTurns = async (
  tenant: Tenant,
  tenantId: string,
  query: MetricTurnQuery,
): Promise<Outcome<MetricTurnPage>> => {
  const window = windowOf(query);
  if (!window.ok) return window;
  const split = splitFilter(query.filter);
  if (!split.ok) return split;
  const filter = filterIn(split.value);
  if (!filter.ok) return filter;
  const { cursor = "", sessionId, order = "CreatedAscending" } = query;
  const held = cursor === "" ? undefined : decodeCursor(cursor);
  const after = TurnMemoryPositionSchema.safeParse({
    turnId: held?.turnId,
    createdAt: held?.at,
    usedMib: held?.value,
  });
  if (cursor !== "" && !after.success) return badCursor(cursor);
  const { from, to, offset } = window.value;
  const { turns } = await tenant.call("listTurnMemory", {
    tenantId,
    from,
    to,
    filter: filter.value,
    sessionId,
    order,
    limit: TURN_PAGE_SIZE,
    after: after.data,
  });
  const last = turns.at(-1);
  return {
    ok: true,
    value: {
      points: turns.map(
        ({ turnId, sessionId, createdAt, usedMib, personaId, personaName, repository, harness, model, outcome }) => ({
          turnId,
          sessionId,
          at: formatAt(createdAt, offset),
          value: usedMib,
          dimensions: {
            personaId,
            ...(personaName === undefined ? {} : { personaName }),
            repository,
            harness,
            ...(model === undefined ? {} : { model }),
            outcome,
          },
        }),
      ),
      cursor:
        last === undefined
          ? cursor
          : encodeCursor({ at: last.createdAt, turnId: last.turnId, value: last.usedMib, dimensions: "" }),
      finished: turns.length < TURN_PAGE_SIZE,
    },
  };
};
