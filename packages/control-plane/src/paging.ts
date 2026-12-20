import { asc, type Column, desc, or, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { issues, type Parsed, problem } from "./http.ts";

export interface PageQuery {
  search?: string | undefined;
  order?: string | undefined;
  limit?: number | undefined;
  after?: string | undefined;
}

export interface Page<Item> {
  items: Item[];
  nextCursor: string | null;
}

export interface Position {
  id: string;
  key: string | number;
}

export const PAGE_LIMIT = 100;

const TEXT_ORDER = /^(?:Name|Email|Harness|Kind|AccountLogin|ClientName|Id)(?:Ascending|Descending)$/;

const isTextOrder = (order: string): boolean => TEXT_ORDER.test(order);

const isDescending = (order: string): boolean => order.endsWith("Descending");

export const cursorOf = (order: string, { id, key }: Position): string => `${order}:${encodeURIComponent(id)}:${key}`;

export const cursorPosition = (after: string, order: string): Position | null => {
  const [, cursorOrder, id, key] = /^([^:]+):((?:[^:%]|%[0-9A-F]{2})+):(.+)$/s.exec(after) ?? [];
  if (cursorOrder !== order || id === undefined || key === undefined) return null;
  if (isTextOrder(order)) return { id: decodeURIComponent(id), key };
  return /^-?\d{1,16}$/.test(key) ? { id: decodeURIComponent(id), key: Number(key) } : null;
};

const CURSOR_ISSUE = { path: ["after"], message: "Use the next cursor from a page in the same order" };

export const pagedQuery = <Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>, defaultOrder: string) =>
  schema.strict().refine((query: PageQuery) => {
    const { after, order = defaultOrder } = query;
    return after === undefined || cursorPosition(after, order) !== null;
  }, CURSOR_ISSUE);

export interface QueryShape {
  flags?: readonly string[];
  lists?: readonly string[];
}

export const listQuery = <Output>(
  url: URL,
  schema: z.ZodType<Output>,
  operation: string,
  { flags = [], lists = [] }: QueryShape = {},
): Parsed<Output> => {
  const raw: Record<string, unknown> = {};
  for (const name of new Set(url.searchParams.keys())) {
    const value = url.searchParams.get(name) ?? "";
    if (lists.includes(name)) raw[name] = url.searchParams.getAll(name);
    else if (name === "limit" && /^\d+$/.test(value)) raw[name] = Number(value);
    else if (flags.includes(name) && (value === "true" || value === "false")) raw[name] = value === "true";
    else raw[name] = value;
  }
  const parsed = schema.safeParse(raw);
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

export const keyset = (order: string, key: Column | SQL, id: Column | SQL, after: string | undefined): Keyset => {
  const sortKey = isTextOrder(order) ? sql`${key} COLLATE NOCASE` : sql`${key}`;
  const sort = isDescending(order) ? desc : asc;
  const position = after === undefined ? null : cursorPosition(after, order);
  const where =
    position === null
      ? undefined
      : isDescending(order)
        ? sql`(${sortKey}, ${id}) < (${position.key}, ${position.id})`
        : sql`(${sortKey}, ${id}) > (${position.key}, ${position.id})`;
  return { where, orderBy: [sort(sortKey), sort(id)] };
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

const comparePositions = (left: Position, right: Position): number =>
  compareKeys(left.key, right.key) || compareKeys(left.id, right.id);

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
  { order, limit = PAGE_LIMIT, after }: PageQuery,
  defaultOrder: string,
  position: (item: Item, order: string) => Position,
): Page<Item> => {
  const ordered = order ?? defaultOrder;
  return pageItems(items, { order: ordered, limit, after }, (item) => position(item, ordered));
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
