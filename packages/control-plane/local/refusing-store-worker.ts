import { Tenant as LiveTenant } from "../src/index.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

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
