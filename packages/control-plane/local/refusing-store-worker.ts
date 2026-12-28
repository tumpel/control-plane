import { resendable } from "../src/channel/failure.ts";
import type { HostMessage } from "../src/channel/protocol.ts";
import { type Migration, migrateDurableObject } from "../src/durable-migrate.ts";
import { Tenant as LiveTenant } from "../src/index.ts";
import { tenantApi } from "../src/tenant-api.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

const OVERDUE = 1;

type TenantEnv = ConstructorParameters<typeof LiveTenant>[1];

export class Tenant extends LiveTenant {
  private readonly deleted = new Map<string, () => void>();

  nextDeletion(storageKey: string): Promise<void> {
    return new Promise((resolve) => this.deleted.set(storageKey, resolve));
  }

  override async deleteSnapshot(deletion: Parameters<LiveTenant["deleteSnapshot"]>[0]): Promise<void> {
    await super.deleteSnapshot(deletion);
    this.deleted.get(deletion.storageKey)?.();
  }

  deleteTriggerInNextStart(triggerId: string): void {
    const { env } = this;
    const { RELEASES: releases } = env;
    const get = async (key: string): Promise<R2ObjectBody | null> => {
      this.env = env;
      this.deleteTrigger(triggerId);
      return releases.get(key);
    };
    const RELEASES = new Proxy(releases, {
      get: (bucket, name) => (name === "get" ? get : Reflect.get(bucket, name).bind(bucket)),
    });
    this.env = { ...env, RELEASES };
  }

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

  refuseNextQueued(): Promise<void> {
    const { env } = this;
    return new Promise((resolve) => {
      const sendBatch = async (): Promise<never> => {
        this.env = env;
        resolve();
        throw new Error("the queue refused the batch");
      };
      this.env = { ...env, SESSION_ARCHIVE: Object.assign(Object.create(env.SESSION_ARCHIVE), { sendBatch }) };
    });
  }
}

export class RecoveredTenant extends LiveTenant {
  private readonly letExport: () => void;
  private readonly stored: Promise<string>;
  private readonly armedAtOpen: Promise<number | null>;

  constructor(ctx: DurableObjectState, env: TenantEnv & { TENANT_ID: string }) {
    const { STORE } = env;
    const bookmark = ctx.id.name;
    let letExport = (): void => undefined;
    const exporting = new Promise<void>((resolve) => {
      letExport = resolve;
    });
    let firstStored: ((key: string) => void) | null = null;
    const stored = new Promise<string>((resolve) => {
      firstStored = resolve;
    });
    Object.defineProperty(ctx, "id", { value: { name: env.TENANT_ID } });
    const alarm = ctx.storage.getAlarm.bind(ctx.storage);
    Object.assign(ctx.storage, {
      getAlarm: async () => (await alarm()) ?? OVERDUE,
      getCurrentBookmark: async () => bookmark,
      getBookmarkForTime: async (time: Date) => `${bookmark} at ${time.toISOString()}`,
      onNextSessionRestoreBookmark: (next: string) => STORE.put("next-session", next),
    });
    const openScheduled = async (): Promise<void> => {
      const next = await (await STORE.get("next-session"))?.text();
      if (next !== undefined && next !== bookmark) ctx.abort(`the tenant opens next at ${next}, not at ${bookmark}`);
    };
    let scheduled: Promise<void> | null = null;
    const waiting = new Proxy(STORE, {
      get: (store, name) => {
        if (name === "get")
          return async (key: string) => {
            scheduled ??= openScheduled();
            await scheduled;
            return store.get(key);
          };
        return name === "put"
          ? async (key: string, value: string) => {
              const first = key.endsWith(".sealed") ? firstStored : null;
              if (first !== null) firstStored = null;
              else if (key.endsWith(".sealed")) await exporting;
              const object = await store.put(key, value);
              first?.(key);
              return object;
            }
          : Reflect.get(store, name).bind(store);
      },
    });
    super(ctx, { ...env, STORE: waiting });
    this.letExport = letExport;
    this.stored = stored;
    this.armedAtOpen = ctx.blockConcurrencyWhile(() => ctx.storage.getAlarm());
  }

  async become(oldest: Migration[], rows: string, newest: Migration[]): Promise<void> {
    await this.ctx.storage.deleteAll();
    await migrateDurableObject(this.ctx.storage, oldest);
    this.ctx.storage.sql.exec(rows);
    await migrateDurableObject(this.ctx.storage, newest);
  }

  alarmAtOpen(): Promise<number | null> {
    return this.armedAtOpen;
  }

  async hostKeeps(message: Extract<HostMessage, { type: "TurnComplete" }>): Promise<boolean> {
    const itself = this.env.TENANT.getByName(await this.ctx.storage.getCurrentBookmark());
    const tenantId = String(this.ctx.id.name);
    return tenantApi({ getByName: () => itself }, tenantId)
      .call("hostMessage", { tenantId, hostId: "host", message })
      .then(
        () => false,
        (error) => resendable(error, message.type),
      );
  }

  restart(): void {
    this.ctx.abort("the test restarts the tenant");
  }

  firstPart(): Promise<string> {
    return this.stored;
  }

  finishExport(): void {
    this.letExport();
  }

  stopped(): Promise<never> {
    return Promise.race<never>([]);
  }

  seedRefusal(): Promise<string> {
    return this.recoveryRehearsalSeed(1).then(() => "none", String);
  }
}
