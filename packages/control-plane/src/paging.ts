import { asc, type Column, desc, or, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { issues, type Parsed, problem, queryOf } from "./http.ts";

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

export type Key = string | number;

export interface Position {
  id: string;
  key: Key | readonly Key[];
}

export const PAGE_LIMIT = 100;

const TEXT_ORDER = /^(?:Name|Email|Harness|Kind|AccountLogin|ClientName|Id)(?:Ascending|Descending)$/;

const isTextOrder = (order: string): boolean => TEXT_ORDER.test(order);

const isDescending = (order: string): boolean => order.endsWith("Descending");

const keysOf = (key: Key | readonly Key[]): readonly Key[] =>
  typeof key === "string" || typeof key === "number" ? [key] : key;

const isKey = (part: Key | null): part is Key => part !== null;

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const encodePart = (part: Key): string =>
  typeof part === "number" ? `n${part}` : `s${hexOf(new TextEncoder().encode(part))}`;

const decodePart = (part: string): Key | null => {
  if (/^n-?\d{1,16}$/.test(part)) return Number(part.slice(1));
  if (!/^s(?:[0-9a-f]{2})*$/.test(part)) return null;
  const bytes = Uint8Array.from(part.slice(1).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  const text = new TextDecoder().decode(bytes);
  return hexOf(new TextEncoder().encode(text)) === part.slice(1) ? text : null;
};

export const cursorOf = (order: string, { id, key }: Position): string =>
  [order, ...[id, ...keysOf(key)].map(encodePart)].join(":");

export const cursorPosition = (after: string, order: string): Position | null => {
  const [cursorOrder, ...parts] = after.split(":");
  if (cursorOrder !== order || parts.length < 2) return null;
  const [id, ...decoded] = parts.map(decodePart);
  const key = decoded.filter(isKey);
  if (typeof id !== "string" || key.length !== decoded.length) return null;
  const [only] = key;
  return { id, key: key.length === 1 && only !== undefined ? only : key };
};

const CURSOR_ISSUE = { path: ["after"], message: "Use the next cursor from a page in the same order" };

export const pagedQuery = <Shape extends z.ZodRawShape>(
  schema: z.ZodObject<Shape>,
  defaultOrder: string,
  keyCount: (order: string) => number = () => 1,
) =>
  schema.strict().refine((query: PageQuery) => {
    const { after, order = defaultOrder } = query;
    if (after === undefined) return true;
    const position = cursorPosition(after, order);
    return position !== null && keysOf(position.key).length === keyCount(order);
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
