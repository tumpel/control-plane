import { Tenant as LiveTenant } from "../src/index.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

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
}
