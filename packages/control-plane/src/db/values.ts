import { type Column, is, SQL, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

export const singleRow: SQL = sql`(values (1))`;

export const rowId = (table: SQLiteTable): SQL<number> => sql<number>`${table}.rowid`;

export const containsIgnoringCase = (column: Column, value: string): SQL =>
  sql`instr(lower(${column}), ${value.toLowerCase()}) > 0`;

export const boundValue = <Value extends string | number>(alias: string, value: Value): SQL.Aliased<Value> =>
  sql<Value>`${value}`.as(alias);

export const equalsIgnoringCase = (column: Column, value: string): SQL => sql`${column} = ${value} COLLATE NOCASE`;

export const inJsonList = (expression: Column | SQL, values: readonly string[]): SQL =>
  sql`${expression} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;

export const jsonEach = (values: readonly string[]): SQL => sql`json_each(${JSON.stringify(values)})`;

export const jsonEachValue = (alias: string): SQL.Aliased<string> => sql<string>`value`.as(alias);

export const columnDefault = (alias: string, column: Column): SQL.Aliased => {
  if (!is(column.default, SQL)) throw new Error(`column ${column.name} has no SQL default`);
  return column.default.as(alias);
};
