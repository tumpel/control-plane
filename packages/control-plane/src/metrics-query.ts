import type {
  MetricBucketSchema,
  MetricCatalogSchema,
  MetricSeriesQuerySchema,
  MetricSeriesSetSchema,
  MetricTurnPageSchema,
  MetricTurnQuerySchema,
  MetricWindowSchema,
} from "@tumpel/schemas";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { metric as instrumentTable } from "./db/metrics-schema.ts";
import type { Problem, ProblemStatus } from "./http.ts";
import { type HistogramBin, histogramOfBins, histogramQuantile } from "./metrics-histogram.ts";
import { DIMENSION_SLOTS, FIRST_SLOT_BLOB, turnIndex } from "./metrics-sink.ts";
import { CHANGE_MERGED_METRIC, CHANGE_MERGED_ORIGIN, type MetricsDb, type MetricsLimits } from "./metrics-store.ts";

export type MetricWindow = z.infer<typeof MetricWindowSchema>;
export type MetricSeriesQuery = z.infer<typeof MetricSeriesQuerySchema>;
export type MetricTurnQuery = z.infer<typeof MetricTurnQuerySchema>;
export type MetricBucket = z.infer<typeof MetricBucketSchema>;
export type MetricCatalog = z.infer<typeof MetricCatalogSchema>;
export type MetricSeriesSet = z.infer<typeof MetricSeriesSetSchema>;
export type MetricTurnPage = z.infer<typeof MetricTurnPageSchema>;

export type Refused = { ok: false; status: ProblemStatus; problem: Problem };
export type Outcome<T> = { ok: true; value: T } | Refused;

export const MAX_BUCKETS = 500;
export const MAX_GROUPS = 20;
export const TURN_PAGE_SIZE = 200;
export const OTHER_GROUP = "Other";
export const WRITE_SKEW_MS = 10 * 60_000;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const BUCKET_MS: Record<MetricBucket, number> = { Minute: MINUTE_MS, Hour: HOUR_MS, Day: DAY_MS };
const SAFE_TEXT = /^[A-Za-z0-9._:@/+-]{1,128}$/;
const QUOTABLE = /^[A-Za-z0-9._:@/+=-]{1,257}$/;

const refuse = (status: ProblemStatus, problem: Refused["problem"]): Refused => ({ ok: false, status, problem });

export const invalid = (detail: string, fix: string): Refused =>
  refuse(400, { code: "InvalidRequest", title: "Invalid metrics query", detail, fix });

const unsafe = (what: string, text: string): Refused =>
  invalid(
    `the ${what} ${JSON.stringify(text)} holds characters or a length a metrics query cannot match`,
    "Use at most 128 letters, digits and . _ : @ / + - in each metrics filter dimension, value, group and session id",
  );

const quoted = (text: string): string => {
  if (!QUOTABLE.test(text)) {
    throw new Error(`${JSON.stringify(text)} reached a metrics query unchecked; refuse it where the query is parsed`);
  }
  return `'${text}'`;
};

const quotedCursorText = (text: string): string => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

interface Offset {
  text: string;
  ms: number;
}

export const offsetOf = (at: string): Offset => {
  const zoned = /([+-])(\d{2}):?(\d{2})$/.exec(at);
  if (zoned === null) return { text: "Z", ms: 0 };
  const [, sign, hours, minutes] = zoned;
  const ms = (Number(hours) * 60 + Number(minutes)) * MINUTE_MS * (sign === "-" ? -1 : 1);
  return { text: `${sign}${hours}:${minutes}`, ms };
};

export const formatAt = (ms: number, offset: Offset): string =>
  `${new Date(ms + offset.ms).toISOString().slice(0, ms % 1000 === 0 ? 19 : 23)}${offset.text}`;

interface Window {
  from: number;
  to: number;
  offset: Offset;
}

export const windowOf = (query: MetricWindow): Outcome<Window> => {
  const from = Date.parse(query.from);
  const to = Date.parse(query.to);
  if (to <= from) {
    return invalid(`the window ends at ${query.to}, not after its start ${query.from}`, "Send a to after from");
  }
  return { ok: true, value: { from, to, offset: offsetOf(query.from) } };
};

export type DimensionFilter = Map<string, string[]>;

export const splitFilter = (filter: readonly string[] | undefined): Outcome<DimensionFilter> => {
  const split: DimensionFilter = new Map();
  for (const entry of filter ?? []) {
    const colon = entry.indexOf(":");
    if (colon < 1) {
      return invalid(
        `the filter ${JSON.stringify(entry)} names no dimension`,
        "Write each filter as dimension:value, such as harness:Pi",
      );
    }
    const dimension = entry.slice(0, colon);
    split.set(dimension, [...(split.get(dimension) ?? []), entry.slice(colon + 1)]);
  }
  return { ok: true, value: split };
};

const parseFilter = (filter: readonly string[] | undefined): Outcome<DimensionFilter> => {
  const parsed = splitFilter(filter);
  if (!parsed.ok) return parsed;
  for (const [dimension, values] of parsed.value) {
    if (!SAFE_TEXT.test(dimension)) return unsafe("filter dimension", dimension);
    const value = values.find((each) => !SAFE_TEXT.test(each));
    if (value !== undefined) return unsafe("filter value", value);
  }
  return parsed;
};

const isDimensions = (value: unknown): value is Record<string, string> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((entry) => typeof entry === "string");

const dimensionsOf = (canonical: string): Record<string, string> => {
  const parsed: unknown = JSON.parse(canonical);
  if (isDimensions(parsed)) return parsed;
  throw new Error(`a metric point has dimensions ${canonical}, not an object of strings; its writer is broken`);
};

const metricNotFound = (metric: string): Refused =>
  refuse(404, {
    code: "MetricNotFound",
    title: "No such metric",
    detail: `your tenant's metrics store has no metric ${metric}`,
    fix: "List the metrics with the metrics catalog and query one of their names",
  });

export interface Instrument {
  metric: string;
  unit: string;
  kind: "Turn" | "Sample";
  description: string;
}

export const instrumentOrRefusal = (metric: string, instrument: Instrument | undefined): Outcome<Instrument> =>
  instrument === undefined || !SAFE_TEXT.test(metric) ? metricNotFound(metric) : { ok: true, value: instrument };

export const tooManyRows = (query: MetricWindow, rows: number, what: string): Refused =>
  refuse(422, {
    code: "MetricRangeTooLarge",
    title: "Metric range too large",
    detail: `the window from ${query.from} to ${query.to} holds more than ${rows} rows of ${what}`,
    fix: "Query a shorter window, pick a larger bucket, or filter to fewer series",
  });

export interface AnalyticsTable {
  dataset: string;
  tenantId: string;
}

const slotBlobs = Array.from({ length: DIMENSION_SLOTS }, (_, slot) => `blob${FIRST_SLOT_BLOB + slot}`);

const stamped = (column: string): string => `stamped_${column}`;
const STAMPED_INTERVAL = "stamped_interval";

const whereOf = (
  table: AnalyticsTable,
  metric: string | undefined,
  from: number,
  to: number,
  filter: DimensionFilter,
  turns: boolean = false,
): string =>
  [
    `index1 IN (${quoted(table.tenantId)}, ${quoted(turnIndex(table.tenantId))})`,
    ...(metric === undefined
      ? [`(blob1 <> ${quoted(CHANGE_MERGED_METRIC)} OR blob3 <> ${quoted(CHANGE_MERGED_ORIGIN)})`]
      : [
          `blob1 = ${quoted(metric)}`,
          ...(metric === CHANGE_MERGED_METRIC
            ? [turns ? `blob3 <> ${quoted(CHANGE_MERGED_ORIGIN)}` : `blob3 = ${quoted(CHANGE_MERGED_ORIGIN)}`]
            : []),
        ]),
    `timestamp >= toDateTime(${Math.floor((from - WRITE_SKEW_MS) / 1000)})`,
    `double2 >= ${from}`,
    `double2 < ${to}`,
    ...[...filter].map(([dimension, values]) => {
      const wanted = values.map((value) => quoted(`${dimension}=${value}`)).join(", ");
      return `(${slotBlobs.map((blob) => `${blob} IN (${wanted})`).join(" OR ")})`;
    }),
  ].join(" AND ");

const groupExpression = (dimension: string): string =>
  slotBlobs.reduceRight(
    (otherwise, blob) => `if(startsWith(${stamped(blob)}, ${quoted(`${dimension}=`)}), ${stamped(blob)}, ${otherwise})`,
    "''",
  );

const sqlName = (dataset: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(dataset)) {
    throw new Error(`METRICS_DATASET ${JSON.stringify(dataset)} is not a dataset name; fix it in wrangler.jsonc`);
  }
  return dataset;
};

const ENRICHED_SLOT_PREFIXES = ["personaId=", "personaName="];

const retainedSlotOf = (blob: string): string =>
  `if(${blob} = '' OR ${[
    ...ENRICHED_SLOT_PREFIXES.map((prefix) => `startsWith(${blob}, ${quoted(prefix)})`),
    `blob3 <> '' AND startsWith(${blob}, ${quoted("model=")})`,
  ].join(" OR ")}, '', format('{}:{}', length(${blob}), ${blob}))`;

const stampedOf = [
  `if(${slotBlobs.map((blob) => `startsWith(${blob}, ${quoted("personaId=")})`).join(" OR ")}, 1, 0)`,
  `if(${slotBlobs.map((blob) => `startsWith(${blob}, ${quoted("model=")})`).join(" OR ")}, 1, 0)`,
].join(" + ");

const identityOf = `format('${slotBlobs.map(() => "{}").join("")}', ${slotBlobs.map(retainedSlotOf).join(", ")})`;

const IDENTITY = "identity";

const DEDUP_KEYS = ["blob1", "double2", "blob3", "blob4", "double1", "double3", "double4", IDENTITY];

const dedupedFrom = (
  table: AnalyticsTable,
  metric: string | undefined,
  from: number,
  to: number,
  filter: DimensionFilter,
  turns: boolean = false,
): string => {
  const where = whereOf(table, metric, from, to, filter, turns);
  const dataset = sqlName(table.dataset);
  const stampedColumns = `${identityOf} AS ${IDENTITY}, if(blob3 = '', sum(_sample_interval), argMax(_sample_interval, ${stampedOf})) AS ${STAMPED_INTERVAL}, argMax(blob2, ${stampedOf}) AS ${stamped("blob2")}, ${slotBlobs
    .map((blob) => `argMax(${blob}, ${stampedOf}) AS ${stamped(blob)}`)
    .join(", ")}`;
  return `(${[
    `SELECT blob1, double2, blob3, blob4, double1, double3, double4, ${stampedColumns}`,
    `FROM ${dataset} WHERE ${where}`,
    `GROUP BY ${DEDUP_KEYS.join(", ")}`,
  ].join(" ")})`;
};

export interface CatalogPlan {
  window: Window;
  filter: DimensionFilter;
  sql: string;
}

export const planCatalog = (
  table: AnalyticsTable,
  query: MetricWindow,
  limits: MetricsLimits,
): Outcome<CatalogPlan> => {
  const window = windowOf(query);
  if (!window.ok) return window;
  const filter = parseFilter(query.filter);
  if (!filter.ok) return filter;
  const { from, to } = window.value;
  const sql = `SELECT blob1 AS metric, ${stamped("blob2")} AS dimensions FROM ${dedupedFrom(table, undefined, from, to, filter.value)} GROUP BY metric, dimensions ORDER BY metric, dimensions LIMIT ${limits.rowsPerQuery + 1}`;
  return { ok: true, value: { window: window.value, filter: filter.value, sql } };
};

const CatalogRowSchema = z.object({ metric: z.string(), dimensions: z.string() });

export const readCatalog = (
  instruments: readonly Instrument[],
  rows: readonly unknown[],
  query: MetricWindow,
  limits: MetricsLimits,
): Outcome<MetricCatalog> => {
  if (rows.length > limits.rowsPerQuery) return tooManyRows(query, limits.rowsPerQuery, "metric series");
  const facets = new Map<string, Map<string, Map<string, number>>>();
  for (const row of rows) {
    const { metric, dimensions: canonical } = CatalogRowSchema.parse(row);
    const dimensions = facets.get(metric) ?? new Map<string, Map<string, number>>();
    facets.set(metric, dimensions);
    for (const [dimension, value] of Object.entries(dimensionsOf(canonical))) {
      const values = dimensions.get(dimension) ?? new Map<string, number>();
      dimensions.set(dimension, values);
      values.set(value, (values.get(value) ?? 0) + 1);
    }
  }
  const sorted = <T>(entries: Iterable<[string, T]>): [string, T][] =>
    [...entries].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return {
    ok: true,
    value: {
      metrics: instruments
        .filter(({ metric }) => facets.has(metric))
        .sort((left, right) => (left.metric < right.metric ? -1 : left.metric > right.metric ? 1 : 0))
        .map(({ metric, unit, kind, description }) => ({
          metric,
          unit,
          kind,
          description,
          facets: sorted(facets.get(metric) ?? new Map<string, Map<string, number>>()).map(([dimension, values]) => ({
            dimension,
            values: sorted(values).map(([value, seriesCount]) => ({ value, seriesCount })),
          })),
        })),
    },
  };
};

export interface BucketPlan {
  bucket: MetricBucket;
  size: number;
  first: number;
  to: number;
}

const startFor = (bucket: MetricBucket, offset: Offset): ((at: number) => number) => {
  const size = BUCKET_MS[bucket];
  if (bucket === "Day") return (at) => Math.floor((at + offset.ms) / size) * size - offset.ms;
  return (at) => Math.floor(at / size) * size;
};

export const planBuckets = (
  bucket: MetricBucket,
  query: MetricWindow,
  now: number,
  limits: MetricsLimits,
): Outcome<BucketPlan> => {
  const window = windowOf(query);
  if (!window.ok) return window;
  const { from, to, offset } = window.value;
  const size = BUCKET_MS[bucket];
  const first = startFor(bucket, offset)(from);
  const oldest = Math.ceil((now - limits.retentionMs) / size) * size;
  const tooOld = first < oldest;
  const tooMany = Math.ceil((to - first) / size) > MAX_BUCKETS;
  if (tooOld || tooMany) {
    const fitFrom = Math.max(first, oldest);
    const fitTo = Math.min(Math.max(to, fitFrom + size), fitFrom + MAX_BUCKETS * size);
    return refuse(422, {
      code: "MetricRangeTooLarge",
      title: "Metric range too large",
      detail: tooOld
        ? `metrics reach back ${limits.retentionMs / DAY_MS} days, and the window starts at ${query.from}`
        : `the window from ${query.from} to ${query.to} holds more than ${MAX_BUCKETS} ${bucket} buckets`,
      fix: `Query from ${formatAt(fitFrom, offset)} to ${formatAt(fitTo, offset)}, or pick a larger bucket`,
    });
  }
  return { ok: true, value: { bucket, size, first, to } };
};

export interface SeriesQueryPlan {
  plan: BucketPlan;
  groupBy: string[];
  sql: string;
}

export const planSeriesQuery = (
  table: AnalyticsTable,
  metric: string,
  query: MetricSeriesQuery,
  now: number,
  limits: MetricsLimits,
): Outcome<SeriesQueryPlan> => {
  const plan = planBuckets(query.bucket, query, now, limits);
  if (!plan.ok) return plan;
  const filter = parseFilter(query.filter);
  if (!filter.ok) return filter;
  const groupBy = query.groupBy ?? [];
  const badGroup = groupBy.find((dimension) => !SAFE_TEXT.test(dimension));
  if (badGroup !== undefined) return unsafe("group-by dimension", badGroup);
  const { first, size, to } = plan.value;
  const keys = ["bucket", ...groupBy.map((_, index) => `g${index}`), "side", "bin"].join(", ");
  const columns = [
    `floor((double2 - ${first}) / ${size}) AS bucket`,
    ...groupBy.map((dimension, index) => `${groupExpression(dimension)} AS g${index}`),
    "double3 AS side",
    "double4 AS bin",
    `sum(${STAMPED_INTERVAL}) AS weight`,
    `sum(double1 * ${STAMPED_INTERVAL}) AS total`,
    "min(double1) AS low",
    "max(double1) AS high",
  ].join(", ");
  const sql = `SELECT ${columns} FROM ${dedupedFrom(table, metric, first, to, filter.value)} GROUP BY ${keys} ORDER BY ${keys} LIMIT ${limits.rowsPerQuery + 1}`;
  return { ok: true, value: { plan: plan.value, groupBy, sql } };
};

const SeriesRowSchema = z
  .object({
    bucket: z.coerce.number(),
    side: z.coerce.number(),
    bin: z.coerce.number(),
    weight: z.coerce.number(),
    total: z.coerce.number(),
    low: z.coerce.number(),
    high: z.coerce.number(),
  })
  .catchall(z.unknown());

interface Accumulator {
  count: number;
  sum: number;
  min: number;
  max: number;
  bins: HistogramBin[];
}

interface GroupRows {
  group: Record<string, string>;
  total: number;
  buckets: Map<number, Accumulator>;
}

const added = (into: Map<number, Accumulator>, bucketStart: number, row: Accumulator): void => {
  const known = into.get(bucketStart);
  into.set(
    bucketStart,
    known === undefined
      ? row
      : {
          count: known.count + row.count,
          sum: known.sum + row.sum,
          min: Math.min(known.min, row.min),
          max: Math.max(known.max, row.max),
          bins: [...known.bins, ...row.bins],
        },
  );
};

const folded = (groups: GroupRows[], groupBy: readonly string[]): GroupRows[] => {
  const ranked = [...groups].sort(
    (left, right) => right.total - left.total || JSON.stringify(left.group).localeCompare(JSON.stringify(right.group)),
  );
  if (ranked.length <= MAX_GROUPS) return ranked;
  const kept = ranked.slice(0, MAX_GROUPS);
  const other: GroupRows = {
    group: Object.fromEntries(groupBy.map((key) => [key, OTHER_GROUP])),
    total: 0,
    buckets: new Map(),
  };
  for (const rest of ranked.slice(MAX_GROUPS)) {
    other.total += rest.total;
    for (const [bucketStart, accumulator] of rest.buckets) added(other.buckets, bucketStart, accumulator);
  }
  return [...kept, other];
};

const groupOfRow = (row: Record<string, unknown>, groupBy: readonly string[]): Record<string, string> =>
  Object.fromEntries(
    groupBy.flatMap((dimension, index) => {
      const slot = row[`g${index}`];
      if (typeof slot !== "string" || slot === "") return [];
      return [[dimension, slot.slice(dimension.length + 1)]];
    }),
  );

export const seriesSet = (
  instrument: Instrument,
  query: MetricSeriesQuery,
  { plan, groupBy }: SeriesQueryPlan,
  rows: readonly unknown[],
  limits: MetricsLimits,
): Outcome<MetricSeriesSet> => {
  if (rows.length > limits.rowsPerQuery) return tooManyRows(query, limits.rowsPerQuery, instrument.metric);
  const groups = new Map<string, GroupRows>();
  for (const raw of rows) {
    const row = SeriesRowSchema.parse(raw);
    const group = groupOfRow(row, groupBy);
    const key = JSON.stringify(group);
    const rowsOfGroup = groups.get(key) ?? { group, total: 0, buckets: new Map() };
    groups.set(key, rowsOfGroup);
    rowsOfGroup.total += row.weight;
    added(rowsOfGroup.buckets, plan.first + row.bucket * plan.size, {
      count: row.weight,
      sum: row.total,
      min: row.low,
      max: row.high,
      bins: [{ side: row.side, index: row.bin, count: row.weight }],
    });
  }
  const offset = offsetOf(query.from);
  return {
    ok: true,
    value: {
      metric: instrument.metric,
      unit: instrument.unit,
      bucket: query.bucket,
      series: folded([...groups.values()], groupBy).map(({ group, buckets }) => ({
        group,
        points: [...buckets]
          .sort(([left], [right]) => left - right)
          .map(([bucketStart, { count, sum, min, max, bins }]) => {
            const histogram = histogramOfBins(bins);
            return {
              bucketStart: formatAt(bucketStart, offset),
              count,
              sum,
              min,
              max,
              p50: histogramQuantile(histogram, 0.5, { min, max }),
              p90: histogramQuantile(histogram, 0.9, { min, max }),
              p99: histogramQuantile(histogram, 0.99, { min, max }),
            };
          }),
      })),
    },
  };
};

interface TurnCursor {
  at: number;
  turnId: string;
  value: number;
  dimensions: string;
}

export const encodeCursor = ({ at, turnId, value, dimensions }: TurnCursor): string => {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify([at, turnId, value, dimensions]))) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

const isCursorTuple = (value: unknown): value is [number, string, number, string] =>
  Array.isArray(value) &&
  value.length === 4 &&
  Number.isInteger(value[0]) &&
  typeof value[1] === "string" &&
  SAFE_TEXT.test(value[1]) &&
  typeof value[2] === "number" &&
  typeof value[3] === "string";

const cursorJson = (cursor: string): unknown => {
  try {
    const bytes = Uint8Array.from(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
};

export const decodeCursor = (cursor: string): TurnCursor | undefined => {
  const decoded = cursorJson(cursor);
  if (!isCursorTuple(decoded)) return undefined;
  const [at, turnId, value, dimensions] = decoded;
  return { at, turnId, value, dimensions };
};

export const badCursor = (cursor: string): Refused =>
  invalid(
    `the cursor ${JSON.stringify(cursor)} is not one a metrics turns page answered`,
    "Pass the cursor of the previous page, or leave it out to read from the start of the window",
  );

type TurnOrder = NonNullable<MetricTurnQuery["order"]>;
type SortKey = keyof TurnCursor;

const TURN_ORDERS: Record<TurnOrder, { keys: readonly SortKey[]; descending: readonly SortKey[] }> = {
  CreatedAscending: { keys: ["at", "turnId", "value", "dimensions"], descending: [] },
  CreatedDescending: {
    keys: ["at", "turnId", "value", "dimensions"],
    descending: ["at", "turnId", "value", "dimensions"],
  },
  ValueDescending: { keys: ["value", "turnId", "at", "dimensions"], descending: ["value"] },
};

const orderedTurns = (order: TurnOrder): string => {
  const { keys, descending } = TURN_ORDERS[order];
  return keys.map((key) => (descending.includes(key) ? `${key} DESC` : key)).join(", ");
};

const turnsAfter = (order: TurnOrder, after: TurnCursor): string => {
  const { keys, descending } = TURN_ORDERS[order];
  const sides: Record<SortKey, [column: string, value: string | number]> = {
    at: ["double2", after.at],
    turnId: ["blob3", quoted(after.turnId)],
    value: ["double1", after.value],
    dimensions: [stamped("blob2"), quotedCursorText(after.dimensions)],
  };
  return keys.reduceRight((later, key) => {
    const [column, value] = sides[key];
    const follows = `${column} ${descending.includes(key) ? "<" : ">"} ${value}`;
    return later === "" ? follows : `(${follows} OR (${column} = ${value} AND ${later}))`;
  }, "");
};

export interface TurnQueryPlan {
  offset: Offset;
  sql: string;
  pageSize: number;
}

export const planTurnQuery = (
  table: AnalyticsTable,
  metric: string,
  query: MetricTurnQuery,
  pageSize: number = TURN_PAGE_SIZE,
): Outcome<TurnQueryPlan> => {
  const window = windowOf(query);
  if (!window.ok) return window;
  const filter = parseFilter(query.filter);
  if (!filter.ok) return filter;
  if (query.sessionId !== undefined && !SAFE_TEXT.test(query.sessionId)) return unsafe("session id", query.sessionId);
  const after = query.cursor === undefined || query.cursor === "" ? undefined : decodeCursor(query.cursor);
  if (query.cursor !== undefined && query.cursor !== "" && after === undefined) return badCursor(query.cursor);
  const order = query.order ?? "CreatedAscending";
  const { from, to, offset } = window.value;
  const conditions = [
    "blob3 != ''",
    ...(query.sessionId === undefined ? [] : [`blob4 = ${quoted(query.sessionId)}`]),
    ...(after === undefined ? [] : [turnsAfter(order, after)]),
  ];
  const sql = `SELECT double2 AS at, blob3 AS turnId, blob4 AS sessionId, double1 AS value, ${stamped("blob2")} AS dimensions FROM ${dedupedFrom(table, metric, from, to, filter.value, true)} WHERE ${conditions.join(" AND ")} ORDER BY ${orderedTurns(order)} LIMIT ${pageSize + 1}`;
  return { ok: true, value: { offset, sql, pageSize } };
};

const TurnRowSchema = z.object({
  at: z.coerce.number(),
  turnId: z.string(),
  sessionId: z.string(),
  value: z.coerce.number(),
  dimensions: z.string(),
});

export const turnPage = (rows: readonly unknown[], query: MetricTurnQuery, plan: TurnQueryPlan): MetricTurnPage => {
  const page = rows.slice(0, plan.pageSize).map((row) => TurnRowSchema.parse(row));
  const last = page.at(-1);
  return {
    points: page.map((turn) => ({
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      at: formatAt(turn.at, plan.offset),
      value: turn.value,
      dimensions: dimensionsOf(turn.dimensions),
    })),
    cursor:
      last === undefined
        ? (query.cursor ?? "")
        : encodeCursor({ at: last.at, turnId: last.turnId, value: last.value, dimensions: last.dimensions }),
    finished: rows.length <= plan.pageSize,
  };
};

const INSTRUMENT_COLUMNS = {
  metric: instrumentTable.metric,
  unit: instrumentTable.unit,
  kind: instrumentTable.kind,
  description: instrumentTable.description,
};

type InstrumentRow = { metric: string; unit: string; kind: string; description: string };

const instrumentOfRow = (row: InstrumentRow): Instrument => ({
  ...row,
  kind: row.kind === "Turn" ? "Turn" : "Sample",
});

export const instrumentOf = (db: MetricsDb, metric: string): Instrument | undefined =>
  db
    .select(INSTRUMENT_COLUMNS)
    .from(instrumentTable)
    .where(eq(instrumentTable.metric, metric))
    .all()
    .map(instrumentOfRow)[0];

export const instrumentsOf = (db: MetricsDb): Instrument[] =>
  db.select(INSTRUMENT_COLUMNS).from(instrumentTable).all().map(instrumentOfRow);
