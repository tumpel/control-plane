import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../src/index.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

export type BatchedStatement = { query: string; values: unknown[] };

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

  batch(statements: BatchedStatement[]): Promise<D1Result[]> {
    return this.env.DB.batch(statements.map(({ query, values }) => this.env.DB.prepare(query).bind(...values)));
  }
}

export class ReleaseStore extends WorkerEntrypoint<Env> {
  async get(key: string): Promise<{ text: () => string } | null> {
    const object = await this.env.RELEASES.get(key);
    if (object === null) return null;
    const text = await object.text();
    return { text: () => text };
  }
}

export class SessionStore extends WorkerEntrypoint<Env> {
  async put(key: string, value: string | Uint8Array, options?: R2PutOptions): Promise<{ key: string } | null> {
    const stored: R2Object | null = await this.env.STORE.put(key, value, options);
    return stored && { key };
  }

  async head(key: string): Promise<Pick<R2Object, "size" | "customMetadata"> | null> {
    const object = await this.env.STORE.head(key);
    return object && { size: object.size, customMetadata: object.customMetadata };
  }

  async get(key: string): Promise<{ size: number; text: () => string } | null> {
    const object = await this.env.STORE.get(key);
    if (object === null) return null;
    const text = await object.text();
    return { size: object.size, text: () => text };
  }

  async delete(key: string): Promise<void> {
    await this.env.STORE.delete(key);
  }

  async list(options?: R2ListOptions) {
    const { objects, ...page } = await this.env.STORE.list(options);
    return { ...page, objects: objects.map(({ key, size, customMetadata }) => ({ key, size, customMetadata })) };
  }
}
