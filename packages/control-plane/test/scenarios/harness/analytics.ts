export interface AnalyticsPoint {
  indexes?: string[];
  blobs?: string[];
  doubles?: number[];
}

type Row = Record<string, string | number>;

const SLOT_BLOBS = Array.from({ length: 8 }, (_, slot) => `blob${5 + slot}`);
const PERSONA_PREFIXES = ["personaId=", "personaName="];

const splitTopLevel = (text: string, separator: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (depth === 0 && text.startsWith(separator, index)) {
      parts.push(text.slice(start, index));
      index += separator.length - 1;
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
};

const unquote = (text: string): string => text.slice(1, -1);

const rowOf = (point: AnalyticsPoint): Row => {
  const blobs = point.blobs ?? [];
  const row: Row = {
    index1: point.indexes?.[0] ?? "",
    double1: point.doubles?.[0] ?? 0,
    double2: point.doubles?.[1] ?? 0,
    double3: point.doubles?.[2] ?? 0,
    double4: point.doubles?.[3] ?? 0,
    _sample_interval: 1,
  };
  for (let index = 0; index < 12; index += 1) row[`blob${index + 1}`] = blobs[index] ?? "";
  return row;
};

const slotsOf = (row: Row): string[] => SLOT_BLOBS.map((blob) => String(row[blob]));

const stampedOf = (row: Row): boolean => slotsOf(row).some((slot) => slot.startsWith("personaId="));

const identityOf = (row: Row): string =>
  slotsOf(row)
    .map((slot) => (PERSONA_PREFIXES.some((prefix) => slot.startsWith(prefix)) ? "" : slot))
    .join("");

const subqueryOf = (sql: string): { inner: string; outer: string } => {
  const start = sql.indexOf("FROM (SELECT ");
  if (start < 0)
    throw new Error(`the harness analytics evaluator reads only planner queries, got: ${sql.slice(0, 120)}`);
  let depth = 0;
  let end = -1;
  for (let index = start + 5; index < sql.length; index += 1) {
    if (sql[index] === "(") depth += 1;
    else if (sql[index] === ")") {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  if (end < 0) throw new Error("unbalanced subquery in planner SQL");
  return { inner: sql.slice(start + 5, end), outer: sql.slice(end + 1) };
};

interface Filters {
  tenant?: string;
  metric?: string;
  catalogExclusion: boolean;
  markerEquals?: string;
  markerNotEquals?: string;
  from: number;
  to: number;
  dimensions: Set<string>[];
}

const filtersOf = (where: string): Filters => {
  const filters: Filters = { catalogExclusion: false, from: -Infinity, to: Infinity, dimensions: [] };
  for (const condition of splitTopLevel(where, " AND ")) {
    let match = /^index1 = '(.*)'$/.exec(condition);
    if (match) {
      filters.tenant = unquote(match[1] ?? "");
      continue;
    }
    match = /^blob1 = '(.*)'$/.exec(condition);
    if (match) {
      filters.metric = unquote(match[1] ?? "");
      continue;
    }
    if (condition.startsWith("(blob1 <>")) {
      filters.catalogExclusion = true;
      continue;
    }
    match = /^blob3 = '(.*)'$/.exec(condition);
    if (match) {
      filters.markerEquals = unquote(match[1] ?? "");
      continue;
    }
    match = /^blob3 <> '(.*)'$/.exec(condition);
    if (match) {
      filters.markerNotEquals = unquote(match[1] ?? "");
      continue;
    }
    if (condition.startsWith("timestamp >=")) continue;
    match = /^double2 >= (-?\d+)$/.exec(condition);
    if (match) {
      filters.from = Number(match[1]);
      continue;
    }
    match = /^double2 < (-?\d+)$/.exec(condition);
    if (match) {
      filters.to = Number(match[1]);
      continue;
    }
    if (condition.startsWith("(blob")) {
      const wanted = new Set<string>();
      for (const [, values] of condition.matchAll(/blob\d+ IN \(([^)]*)\)/g)) {
        for (const value of String(values ?? "").split(", ")) wanted.add(unquote(value));
      }
      filters.dimensions.push(wanted);
      continue;
    }
    throw new Error(`the harness analytics evaluator cannot read the condition: ${condition}`);
  }
  return filters;
};

const selectedOf = (inner: string): { where: string; keys: string[] } => {
  const fromAt = inner.indexOf(" FROM ");
  const whereAt = inner.indexOf(" WHERE ", fromAt);
  const groupAt = inner.indexOf(" GROUP BY ", whereAt);
  if (fromAt < 0 || whereAt < 0 || groupAt < 0) throw new Error("malformed dedup subquery");
  return {
    where: inner.slice(whereAt + 7, groupAt),
    keys: splitTopLevel(inner.slice(groupAt + 10), ", "),
  };
};

const dedupedRows = (sql: string, points: readonly AnalyticsPoint[]): Row[] => {
  const { inner } = subqueryOf(sql);
  const { where } = selectedOf(inner);
  const filters = filtersOf(where);
  const kept = points.map(rowOf).filter((row) => {
    if (filters.tenant !== undefined && row.index1 !== filters.tenant) return false;
    if (filters.metric !== undefined && row.blob1 !== filters.metric) return false;
    if (filters.catalogExclusion && row.blob1 === "change.merged" && row.blob3 === "control-plane") return false;
    if (filters.markerEquals !== undefined && row.blob3 !== filters.markerEquals) return false;
    if (filters.markerNotEquals !== undefined && row.blob3 === filters.markerNotEquals) return false;
    if (Number(row.double2) < filters.from || Number(row.double2) >= filters.to) return false;
    for (const wanted of filters.dimensions) {
      if (![...wanted].some((value) => slotsOf(row).includes(value))) return false;
    }
    return true;
  });
  const groups = new Map<string, Row[]>();
  for (const row of kept) {
    const key = [
      row.blob1,
      row.double2,
      row.blob3,
      row.blob4,
      row.double1,
      row.double3,
      row.double4,
      identityOf(row),
    ].join("|");
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => group.find(stampedOf) ?? group[0] ?? ({} as Row));
};

const limitOf = (text: string): number => {
  const match = /LIMIT (\d+)$/.exec(text.trim());
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
};

const catalogRows = (sql: string, points: readonly AnalyticsPoint[]): Row[] => {
  const rows = dedupedRows(sql, points);
  const groups = new Map<string, Row>();
  for (const row of rows) {
    const key = `${row.blob1}|${row.blob2}`;
    if (!groups.has(key)) groups.set(key, { metric: String(row.blob1), dimensions: String(row.blob2) });
  }
  return [...groups.values()]
    .sort((left, right) => `${left.metric}|${left.dimensions}`.localeCompare(`${right.metric}|${right.dimensions}`))
    .slice(0, limitOf(sql));
};

const turnRows = (sql: string, points: readonly AnalyticsPoint[]): Row[] => {
  const { outer } = subqueryOf(sql);
  const whereAt = outer.indexOf(" WHERE ");
  const orderAt = outer.indexOf(" ORDER BY ");
  const conditions = whereAt >= 0 && orderAt >= 0 ? splitTopLevel(outer.slice(whereAt + 7, orderAt), " AND ") : [];
  const rows = dedupedRows(sql, points).filter((row) => {
    for (const condition of conditions) {
      if (condition === "blob3 != ''" && row.blob3 === "") return false;
      const session = /^blob4 = '(.*)'$/.exec(condition);
      if (session && row.blob4 !== unquote(session[1] ?? "")) return false;
      const cursor = /^\(double2 > (-?\d+) OR \(double2 = \1 AND blob3 > '(.*)'\)\)$/.exec(condition);
      if (cursor) {
        const at = Number(cursor[1]);
        const turnId = unquote(cursor[2] ?? "");
        if (!(Number(row.double2) > at || (Number(row.double2) === at && String(row.blob3) > turnId))) return false;
      }
    }
    return true;
  });
  return rows
    .map((row) => ({
      at: Number(row.double2),
      turnId: String(row.blob3),
      sessionId: String(row.blob4),
      value: Number(row.double1),
      dimensions: String(row.blob2),
    }))
    .sort(
      (left, right) => Number(left.at) - Number(right.at) || String(left.turnId).localeCompare(String(right.turnId)),
    )
    .slice(0, limitOf(sql));
};

const groupValue = (row: Row, dimension: string): string =>
  slotsOf(row).find((slot) => slot.startsWith(`${dimension}=`)) ?? "";

const seriesDimensionsOf = (sql: string): string[] => {
  const selectList = sql.slice(sql.indexOf("SELECT ") + 7, sql.indexOf(" FROM ("));
  return splitTopLevel(selectList, ", ").flatMap((part) => {
    if (!/ AS g\d+$/.test(part)) return [];
    const dimension = /startsWith\(blob\d+, '([^=]+)='/.exec(part);
    return dimension === null ? [] : [dimension[1] ?? ""];
  });
};

const seriesRows = (sql: string, points: readonly AnalyticsPoint[]): Row[] => {
  const bucket = /floor\(\(double2 - (-?\d+)\) \/ (-?\d+)\) AS bucket/.exec(sql);
  if (!bucket) throw new Error("the harness analytics evaluator cannot read the series bucket");
  const first = Number(bucket[1]);
  const size = Number(bucket[2]);
  const dimensions = seriesDimensionsOf(sql);
  const rows = dedupedRows(sql, points);
  const groups = new Map<string, { row: Row; count: number; total: number; low: number; high: number }>();
  for (const row of rows) {
    const bucketIndex = Math.floor((Number(row.double2) - first) / size);
    const groupKey = [
      bucketIndex,
      ...dimensions.map((dimension) => groupValue(row, dimension)),
      row.double3,
      row.double4,
    ].join("|");
    const group = groups.get(groupKey) ?? {
      row: {
        bucket: bucketIndex,
        ...Object.fromEntries(dimensions.map((dimension, index) => [`g${index}`, groupValue(row, dimension)])),
        side: Number(row.double3),
        bin: Number(row.double4),
      },
      count: 0,
      total: 0,
      low: Number.POSITIVE_INFINITY,
      high: Number.NEGATIVE_INFINITY,
    };
    group.count += 1;
    group.total += Number(row.double1);
    group.low = Math.min(group.low, Number(row.double1));
    group.high = Math.max(group.high, Number(row.double1));
    groups.set(groupKey, group);
  }
  return [...groups.values()]
    .map(({ row, count, total, low, high }): Row => ({ ...row, weight: count, total, low, high }))
    .sort((left, right) =>
      [left.bucket, ...dimensions.map((_, index) => left[`g${index}`]), left.side, left.bin]
        .join("|")
        .localeCompare(
          [right.bucket, ...dimensions.map((_, index) => right[`g${index}`]), right.side, right.bin].join("|"),
        ),
    )
    .slice(0, limitOf(sql));
};

export const runAnalyticsSql = (sql: string, points: readonly AnalyticsPoint[]): Row[] => {
  const query = sql.replace(/ FORMAT JSON$/, "");
  if (query.startsWith("SELECT blob1 AS metric")) return catalogRows(query, points);
  if (query.startsWith("SELECT double2 AS at")) return turnRows(query, points);
  return seriesRows(query, points);
};

export const analyticsSqlFetch = (points: () => readonly AnalyticsPoint[], original: typeof fetch): typeof fetch =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== "https://api.cloudflare.com") return original(input, init);
    return Response.json({ data: runAnalyticsSql(String(init?.body ?? ""), points()) });
  }) as typeof fetch;
