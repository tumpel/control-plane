import { type Column, is, SQL, sql } from "drizzle-orm";
import { type SQLiteTable, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqliteMaster = sqliteTable("sqlite_master", { name: text("name"), type: text("type") });

export const dropTable = (table: SQLiteTable): SQL => sql`drop table ${table}`;

export const singleRow: SQL = sql`(values (1))`;

export const rowId = (table: SQLiteTable): SQL<number> => sql<number>`${table}.rowid`;

export const containsIgnoringCase = (column: Column, value: string): SQL =>
  sql`instr(lower(${column}), ${value.toLowerCase()}) > 0`;

export const boundValue = <Value extends string | number>(alias: string, value: Value): SQL.Aliased<Value> =>
  sql<Value>`${value}`.as(alias);

export const equalsIgnoringCase = (column: Column, value: string): SQL => sql`${column} = ${value} COLLATE NOCASE`;

export const epochMillis = (column: Column): SQL<number> =>
  sql<number>`cast((julianday(${column}) - 2440587.5) * 86400000 + 0.5 as integer)`;

export const inJsonList = (expression: Column | SQL, values: readonly string[]): SQL =>
  sql`${expression} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;

export const columnDefault = (alias: string, column: Column): SQL.Aliased => {
  if (!is(column.default, SQL)) throw new Error(`column ${column.name} has no SQL default`);
  return column.default.as(alias);
};
