import { Clock, Ring } from "../src/index.ts";

interface Env {
  READ: KVNamespace;
}

type ClockEnv = ConstructorParameters<typeof Clock>[1];

const createBatch = async () => ({ created: [], errors: [{ index: 0, code: 10001, message: "internal error" }] });
const refusing = (env: ClockEnv): ClockEnv => ({
  ...env,
  RING: Object.assign(Object.create(null), { createBatch }),
});

export class RefusingClock extends Clock {
  constructor(ctx: ExecutionContext, env: ClockEnv) {
    super(ctx, refusing(env));
  }
}

export class RefusingRing extends Ring {
  constructor(ctx: ExecutionContext, env: ClockEnv) {
    super(ctx, refusing(env));
  }
}

export default {
  async queue(batch, env): Promise<void> {
    for (const { id, body } of batch.messages) {
      await env.READ.put(id, JSON.stringify({ message: body, readAt: Date.now() }));
    }
  },
} satisfies ExportedHandler<Env>;
