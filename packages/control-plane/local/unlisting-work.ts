import work from "../../work/src/index.ts";

const UNLISTED = "the work Worker lists no files";

export default {
  queue: (batch, env) =>
    work.queue(batch, {
      ...env,
      STORE: new Proxy(env.STORE, {
        get: (store, name) => {
          if (name === "list") throw new Error(UNLISTED);
          return Reflect.get(store, name).bind(store);
        },
      }),
    }),
} satisfies typeof work;
