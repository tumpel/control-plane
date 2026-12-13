import type { D1Database, DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import { drizzle as drizzleD1 } from "drizzle-orm/d1";
import { drizzle as drizzleDurable } from "drizzle-orm/durable-sqlite";
import * as central from "./central-schema.ts";

export const centralDb = (db: D1Database) => drizzleD1(db, { schema: central });

export const durableDb = <Schema extends Record<string, unknown>>(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  schema: Schema,
) => drizzleDurable(storage as DurableObjectStorage, { schema });

export type CentralDb = ReturnType<typeof centralDb>;
export type DurableDb<Schema extends Record<string, unknown>> = ReturnType<typeof durableDb<Schema>>;

export type Written<T> = { ok: true; value: T } | { ok: false; constraint: string };

const UNIQUE_FAILED = "UNIQUE constraint failed: ";

export const uniquely = <T>(write: () => T): Written<T> => {
  try {
    return { ok: true, value: write() };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const at = error.message.indexOf(UNIQUE_FAILED);
    if (at === -1) throw error;
    return { ok: false, constraint: error.message.slice(at + UNIQUE_FAILED.length).split(":")[0] ?? "" };
  }
};
