import { type Column, type SQL, sql } from "drizzle-orm";

export const singleRow: SQL = sql`(values (1))`;

export const boundValue = <Value extends string | number>(alias: string, value: Value): SQL.Aliased<Value> =>
  sql<Value>`${value}`.as(alias);

export const equalsIgnoringCase = (column: Column, value: string): SQL => sql`${column} = ${value} COLLATE NOCASE`;
