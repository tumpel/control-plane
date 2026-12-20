import { type Column, is, SQL, sql } from "drizzle-orm";

export const singleRow: SQL = sql`(values (1))`;

export const boundValue = <Value extends string | number>(alias: string, value: Value): SQL.Aliased<Value> =>
  sql<Value>`${value}`.as(alias);

export const equalsIgnoringCase = (column: Column, value: string): SQL => sql`${column} = ${value} COLLATE NOCASE`;

export const columnDefault = (alias: string, column: Column): SQL.Aliased => {
  if (!is(column.default, SQL)) throw new Error(`column ${column.name} has no SQL default`);
  return column.default.as(alias);
};

export const jsonValues = (values: readonly (string | number)[]): SQL =>
  sql`(SELECT value FROM json_each(${JSON.stringify(values)}))`;

export const earlierInstant = (earlier: Column, later: Column): SQL => sql`julianday(${earlier}) < julianday(${later})`;
