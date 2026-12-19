import { type SQL, sql } from "drizzle-orm";

export const singleRow: SQL = sql`(values (1))`;

export const boundValue = <Value extends string | number>(value: Value): SQL<Value> => sql<Value>`${value}`;
