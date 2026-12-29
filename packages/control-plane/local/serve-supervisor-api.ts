import supervisorApi from "../../supervisor-api/src/index.ts";
import type { BatchedStatement, CentralDatabase } from "./serve-worker.ts";

export { HostOrders } from "../../supervisor-api/src/index.ts";

type Handled = Parameters<typeof supervisorApi.fetch>;
type LocalEnv = Omit<Handled[1], "DB"> & { DB: Service<CentralDatabase> };

const statementOf = (db: LocalEnv["DB"], query: string, values: unknown[] = []) => ({
  query,
  values,
  bind: (...bound: unknown[]) => statementOf(db, query, bound),
  raw: () =>
    db
      .prepare(query)
      .bind(...values)
      .raw(),
});

const databaseOf = (db: LocalEnv["DB"]) => ({
  prepare: (query: string) => statementOf(db, query),
  batch: (statements: BatchedStatement[]) => db.batch(statements.map(({ query, values }) => ({ query, values }))),
});

export default {
  fetch: (request: Handled[0], env: LocalEnv, ctx: Handled[2]): Promise<Response> =>
    supervisorApi.fetch(request, { ...env, DB: databaseOf(env.DB) as unknown as D1Database }, ctx),
};
