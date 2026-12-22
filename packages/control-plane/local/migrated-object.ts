import { DurableObject } from "cloudflare:workers";
import { type Migration, migrateDurableObject } from "../src/durable-migrate.ts";

type Env = { OBJECT: DurableObjectNamespace<MigratedObject> };

export class MigratedObject extends DurableObject<Env> {
  migrate(migrations: Migration[]): Promise<void> {
    return this.ctx.blockConcurrencyWhile(() => migrateDurableObject(this.ctx.storage, migrations));
  }
}

export default {
  async fetch(request, env) {
    const { object, migrations } = await request.json<{ object: string; migrations: Migration[] }>();
    const failure = await env.OBJECT.getByName(object)
      .migrate(migrations)
      .then(() => "", String);
    return new Response(failure);
  },
} satisfies ExportedHandler<Env>;
