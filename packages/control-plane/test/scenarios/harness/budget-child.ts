import { readFileSync } from "node:fs";
import { register } from "node:module";
import { deserialize, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { config } from "zod";
import { copiedDatabase, D1Database, R2Bucket, Runtime, Storage } from "./runtime.ts";
import type { BudgetCase, Seeded } from "./world.ts";

config({ jitless: true });
register("./hooks.mjs", import.meta.url);
setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

const [path = "", given = ""] = process.argv.slice(2);
const seeded = deserialize(readFileSync(path)) as Seeded;
const budgetCase = JSON.parse(given) as BudgetCase;
const source = new URL("../../../src/", import.meta.url);
const { Tenant } = await import(new URL("tenant.ts", source).href);
const { tenantApi } = await import(new URL("tenant-api.ts", source).href);

const runtime = new Runtime(seeded.now);
const env: Record<string, unknown> = {
  ...seeded.vars,
  DB: new D1Database(copiedDatabase(seeded.db)),
  STORE: new R2Bucket(seeded.store),
};
const tenants = runtime.namespace(Tenant, () => env);
env.TENANT = tenants;
const { object, ctx } = tenants.open(seeded.tenantId, new Storage(seeded.tenant));
await ctx.unblocked();
await runtime.settle();
const api = tenantApi(tenants, seeded.tenantId);
await api.call("listPins", {});
await runtime.settle();

const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

const timed = async (step: () => Promise<unknown>): Promise<number> => {
  collectGarbage();
  const started = cpuMs();
  await step();
  return cpuMs() - started;
};

const alarm = async (): Promise<boolean> => {
  const at = ctx.storage.alarmAt;
  if (at === null || at > Date.now()) return false;
  ctx.storage.alarmAt = null;
  await ctx.unblocked();
  return true;
};

const measured = async (): Promise<number | null> => {
  if (budgetCase.kind === "Operation") {
    return timed(() =>
      api.call(budgetCase.operation, budgetCase.input).catch((error: unknown) => {
        if (error instanceof Error && /as invalid:/.test(error.message)) throw error;
      }),
    );
  }
  const run = () => (object as { alarm(): Promise<void> }).alarm();
  for (let step = 1; step < budgetCase.step; step++) {
    if (!(await alarm())) return null;
    await run();
    await runtime.settle();
  }
  if (!(await alarm())) return null;
  return timed(run);
};

process.stdout.write(`${JSON.stringify({ ms: await measured() })}\n`);
process.exit(0);
