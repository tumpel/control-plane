import { mkdirSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, resolve } from "node:path";

register("./hooks.mjs", import.meta.url);

const { DATASET_EPOCH, DATASETS, generate } = await import("./dataset.ts");
const { Runtime } = await import("./runtime.ts");

const directory = resolve(process.argv[2] ?? ".wrangler/seed");
const tenantId = process.env.TUMPEL_SEED_TENANT_ID ?? "tenant-dev";
const principalId = process.env.TUMPEL_SEED_PRINCIPAL_ID ?? "principal-dev";
const secretsKek = process.env.TUMPEL_SEED_SECRETS_KEK ?? Buffer.alloc(32, 7).toString("base64");

mkdirSync(dirname(directory), { recursive: true });
mkdirSync(directory);
const runtime = new Runtime(DATASET_EPOCH);
const dataset = await generate({ profile: DATASETS.local, now: DATASET_EPOCH, tenantId, principalId, secretsKek });
runtime.close();
const written: string[] = [];
const vacuum = (db: { exec(sql: string): void }, name: string): void => {
  const file = join(directory, name);
  db.exec(`VACUUM INTO '${file}'`);
  written.push(file);
};
vacuum(dataset.db, "d1.sqlite");
vacuum(dataset.tenant.sql.db, `tenant-${tenantId}.sqlite`);
vacuum(dataset.metrics.sql.db, `tenant-metrics-${tenantId}.sqlite`);
for (const [hostId, storage] of dataset.hosts) vacuum(storage.sql.db, `host-channel-${hostId}.sqlite`);
for (const [key, body] of dataset.objects) {
  const file = join(directory, "store", key);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}
const senders = Object.fromEntries(
  await Promise.all([...dataset.senders].map(async ([name, storage]) => [name, await storage.get("state")])),
);
writeFileSync(join(directory, "webhook-senders.json"), `${JSON.stringify(senders, null, 2)}\n`);
writeFileSync(join(directory, "analytics-points.json"), `${JSON.stringify(dataset.points)}\n`);
console.log(`seeded profile local with seed ${DATASETS.local.seed} for ${tenantId} into ${directory}:`);
for (const file of written) console.log(`  ${file}`);
