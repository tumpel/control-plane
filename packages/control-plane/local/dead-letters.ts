import type { WorkMessage } from "../src/work.ts";

type Env = { READ: KVNamespace };

export default {
  async queue({ messages }, env): Promise<void> {
    for (const { body } of messages) await env.READ.put(body.workId, "dead");
  },
} satisfies ExportedHandler<Env, WorkMessage>;
