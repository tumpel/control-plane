interface Env {
  READ: KVNamespace;
}

export default {
  async queue(batch, env): Promise<void> {
    for (const { id, body } of batch.messages) {
      await env.READ.put(id, JSON.stringify({ message: body, readAt: Date.now() }));
    }
  },
} satisfies ExportedHandler<Env>;
