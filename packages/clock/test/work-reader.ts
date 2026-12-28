import { Clock } from "../src/index.ts";

interface Env {
  READ: KVNamespace;
}

export class RefusingClock extends Clock {
  constructor(ctx: ExecutionContext, env: ConstructorParameters<typeof Clock>[1]) {
    const createBatch = async () => ({ created: [], errors: [{ index: 0, code: 10001, message: "internal error" }] });
    super(ctx, { ...env, RING: Object.assign(Object.create(null), { createBatch }) });
  }
}

export default {
  async queue(batch, env): Promise<void> {
    for (const { id, body } of batch.messages) {
      await env.READ.put(id, JSON.stringify({ message: body, readAt: Date.now() }));
    }
  },
} satisfies ExportedHandler<Env>;
