import { type Migration, migrateDurableObject } from "../src/durable-migrate.ts";
import { Tenant as LiveTenant } from "../src/index.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

type TenantEnv = ConstructorParameters<typeof LiveTenant>[1];

export class Tenant extends LiveTenant {
  refuseNextDelete(): void {
    const { env } = this;
    const { STORE } = env;
    const refuse = async (): Promise<never> => {
      this.env = env;
      throw new Error("object storage refused the delete");
    };
    const refusing = new Proxy(STORE, {
      get: (store, name) => (name === "delete" ? refuse : Reflect.get(store, name).bind(store)),
    });
    this.env = { ...env, STORE: refusing };
  }
}

export class RecoveredTenant extends LiveTenant {
  private readonly letExport: () => void;

  constructor(ctx: DurableObjectState, env: TenantEnv & { TENANT_ID: string }) {
    const { STORE } = env;
    const bookmark = ctx.id.name;
    let letExport = (): void => undefined;
    const exporting = new Promise<void>((resolve) => {
      letExport = resolve;
    });
    Object.defineProperty(ctx, "id", { value: { name: env.TENANT_ID } });
    Object.assign(ctx.storage, {
      getCurrentBookmark: async () => bookmark,
      getBookmarkForTime: async (time: Date) => `${bookmark} at ${time.toISOString()}`,
      onNextSessionRestoreBookmark: (next: string) => STORE.put("next-session", next),
    });
    const waiting = new Proxy(STORE, {
      get: (store, name) =>
        name === "put"
          ? async (key: string, value: string) => {
              if (key.endsWith(".sealed")) await exporting;
              return store.put(key, value);
            }
          : Reflect.get(store, name).bind(store),
    });
    super(ctx, { ...env, STORE: waiting });
    this.letExport = letExport;
  }

  async become(oldest: Migration[], rows: string, newest: Migration[]): Promise<void> {
    await this.ctx.storage.deleteAll();
    await migrateDurableObject(this.ctx.storage, oldest);
    this.ctx.storage.sql.exec(rows);
    await migrateDurableObject(this.ctx.storage, newest);
  }

  restart(): void {
    this.ctx.abort("the test restarts the tenant");
  }

  finishExport(): Promise<never> {
    this.letExport();
    return Promise.race<never>([]);
  }
}
