import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../src/index.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

class Statement extends RpcTarget {
  private readonly statement: D1PreparedStatement;

  constructor(statement: D1PreparedStatement) {
    super();
    this.statement = statement;
  }

  bind(...values: unknown[]): Statement {
    return new Statement(this.statement.bind(...values));
  }

  raw(): Promise<unknown[]> {
    return this.statement.raw();
  }
}

export class CentralDatabase extends WorkerEntrypoint<Env> {
  prepare(query: string): Statement {
    return new Statement(this.env.DB.prepare(query));
  }
}
