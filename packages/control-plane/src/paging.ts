import { asc, type Column, desc, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { fromBase64, toBase64 } from "./envelope.ts";
import { issues, type Parsed, problem, queryOf } from "./http.ts";

export interface PageQuery {
  search?: string | undefined;
  order?: string | undefined;
  limit?: number | undefined;
  after?: string | undefined;
  withTotal?: boolean | undefined;
}

export interface Page<Item> {
  items: Item[];
  nextCursor: string | null;
  total?: number | undefined;
}

export type Key = string | number;

export interface Position {
  id: string;
  key: Key | readonly Key[];
}

export const PAGE_LIMIT = 100;

const TEXT_ORDER =
  /^(?:Name|Email|Harness|Kind|AccountLogin|ClientName|Id|Repository|Status|Branch|Provider|Model)(?:Ascending|Descending)$/;

const isTextOrder = (order: string): boolean => TEXT_ORDER.test(order);

const isDescending = (order: string): boolean => order.endsWith("Descending");

export const absentKey = (order: string): number => (isDescending(order) ? -1 : Number.MAX_SAFE_INTEGER);

export const keysOf = (key: Key | readonly Key[]): readonly Key[] =>
  typeof key === "string" || typeof key === "number" ? [key] : key;

const CursorSchema = z.tuple([z.string(), z.string()], z.union([z.string(), z.number()]));

const parsedCursor = (after: string): unknown => {
  if (!/^[A-Za-z0-9_-]+$/.test(after)) return null;
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        fromBase64(after.replaceAll("-", "+").replaceAll("_", "/")),
      ),
    );
  } catch {
    return null;
  }
};

export const cursorOf = (order: string, { id, key }: Position): string =>
  toBase64(new TextEncoder().encode(JSON.stringify([order, id, ...keysOf(key)])))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

export const cursorPosition = (after: string, order: string): Position | null => {
  const cursor = CursorSchema.safeParse(parsedCursor(after));
  if (!cursor.success) return null;
  const [cursorOrder, id, ...key] = cursor.data;
  if (cursorOrder !== order || key.length === 0) return null;
  const [only] = key;
  return { id, key: key.length === 1 && only !== undefined ? only : key };
};

export const CURSOR_ISSUE = { path: ["after"], message: "Use the next cursor from a page in the same order" };

type AcceptsPosition = (position: Position, order: string) => boolean;

const oneKey: AcceptsPosition = (position) => keysOf(position.key).length === 1;

export const readableCursor =
  (defaultOrder: string, accepts = oneKey) =>
  ({ after, order = defaultOrder }: PageQuery): boolean => {
    if (after === undefined) return true;
    const position = cursorPosition(after, order);
    return position !== null && accepts(position, order);
  };

export const pagedQuery = <Shape extends z.ZodRawShape>(
  schema: z.ZodObject<Shape>,
  defaultOrder: string,
  accepts?: AcceptsPosition,
) => schema.strict().refine(readableCursor(defaultOrder, accepts), CURSOR_ISSUE);

export interface QueryShape {
  flags?: readonly string[];
  lists?: readonly string[];
}

export const listQuery = <Output>(
  url: URL,
  schema: z.ZodType<Output>,
  operation: string,
  { flags = ["withTotal"], lists = [] }: QueryShape = {},
): Parsed<Output> => {
  const parsed = schema.safeParse(queryOf(url, ["limit"], flags, lists));
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    response: problem(400, {
      code: "InvalidRequest",
      title: "Invalid list query",
      detail: `${operation} refused the query: ${issues(parsed.error)}`,
      fix: "Use 1 to 200 characters for search, 1 to 100 for limit and a listed order, and pass the previous page's nextCursor as after",
    }),
  };
};

export interface Keyset {
  where: SQL | undefined;
  orderBy: SQL[];
}

export const keyset = (
  order: string,
  key: Column | SQL | readonly (Column | SQL)[],
  id: Column | SQL,
  after: string | undefined,
): Keyset => {
  const sortKeys = (Array.isArray(key) ? key : [key]).map((each: Column | SQL) =>
    isTextOrder(order) ? sql`${each} COLLATE NOCASE` : sql`${each}`,
  );
  const sort = isDescending(order) ? desc : asc;
  const position = after === undefined ? null : cursorPosition(after, order);
  const columns = sql.join([...sortKeys, sql`${id}`], sql`, `);
  const values =
    position === null
      ? null
      : sql.join(
          [...keysOf(position.key), position.id].map((value) => sql`${value}`),
          sql`, `,
        );
  const where =
    values === null
      ? undefined
      : isDescending(order)
        ? sql`(${columns}) < (${values})`
        : sql`(${columns}) > (${values})`;
  return { where, orderBy: [...sortKeys.map((each) => sort(each)), sort(id)] };
};

export const searched = (search: string | undefined, ...fields: (Column | SQL)[]): SQL | undefined =>
  search === undefined
    ? undefined
    : or(...fields.map((field) => sql`instr(lower(${field}), ${search.toLowerCase()}) > 0`));

export const pageOf = <Row, Item>(
  rows: Row[],
  limit: number,
  order: string,
  position: (row: Row) => Position,
  item: (row: Row) => Item,
): Page<Item> => {
  const kept = rows.slice(0, limit);
  const last = kept.at(-1);
  return {
    items: kept.map(item),
    nextCursor: rows.length > limit && last !== undefined ? cursorOf(order, position(last)) : null,
  };
};

export const textMatches = (search: string | undefined, ...values: string[]): boolean =>
  search === undefined || values.some((value) => value.toLowerCase().includes(search.toLowerCase()));

const compareKeys = (left: string | number, right: string | number): number => {
  if (typeof left === "number" && typeof right === "number") return left - right;
  const a = String(left).toLowerCase();
  const b = String(right).toLowerCase();
  return a < b ? -1 : a > b ? 1 : 0;
};

const comparePositions = (left: Position, right: Position): number => {
  const leftKeys = [...keysOf(left.key), left.id];
  const rightKeys = [...keysOf(right.key), right.id];
  for (const [at, part] of leftKeys.entries()) {
    const compared = compareKeys(part, rightKeys[at] ?? "");
    if (compared !== 0) return compared;
  }
  return 0;
};

export const pageItems = <Item>(
  items: readonly Item[],
  { order, limit, after }: { order: string; limit: number; after?: string | undefined },
  position: (item: Item) => Position,
): Page<Item> => {
  const direction = isDescending(order) ? -1 : 1;
  const start = after === undefined ? null : cursorPosition(after, order);
  const sorted = items
    .map((item) => ({ item, at: position(item) }))
    .filter(({ at }) => start === null || comparePositions(at, start) * direction > 0)
    .sort((left, right) => comparePositions(left.at, right.at) * direction);
  return pageOf(
    sorted,
    limit,
    order,
    ({ at }) => at,
    ({ item }) => item,
  );
};

export const listedPage = <Item>(
  items: readonly Item[],
  { order, limit = PAGE_LIMIT, after, withTotal }: PageQuery,
  defaultOrder: string,
  position: (item: Item, order: string) => Position,
): Page<Item> => {
  const ordered = order ?? defaultOrder;
  const page = pageItems(items, { order: ordered, limit, after }, (item) => position(item, ordered));
  return withTotal ? { ...page, total: items.length } : page;
};

export const orderedBy = <Field extends string>(order: string, fields: Readonly<Record<string, Field>>): Field => {
  const field = fields[order.replace(/(?:Ascending|Descending)$/, "")];
  if (field === undefined) throw new Error(`the order ${order} names no sort field`);
  return field;
};

export const everyPage = async <Item>(read: (after: string | undefined) => Promise<Page<Item>>): Promise<Item[]> => {
  const items: Item[] = [];
  let after: string | undefined;
  do {
    const page = await read(after);
    items.push(...page.items);
    after = page.nextCursor ?? undefined;
  } while (after !== undefined);
  return items;
};

export const CREATED_ORDER = { Created: "createdAt" } as const;
export const TIMESTAMP_ORDER = { Created: "createdAt", Updated: "updatedAt" } as const;
export const NAMED_ORDER = { Created: "createdAt", Updated: "updatedAt", Name: "name" } as const;
