import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { unstable_readConfig } from "wrangler";
import { derivedId } from "../src/id.ts";
import { baseManifestKey, CURRENT_RELEASE_KEY, kernelKey, rootfsKey } from "../src/releases.ts";
import { listenAccessEdge } from "./access-edge.ts";
import { type Bucket, listenBlockStore } from "./block-store.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { createLocalHarness, localKek } from "./persistent-harness.ts";
import { listenProviderStub } from "./provider-stub.ts";
import { localBaseManifest, localRelease } from "./release.ts";
import { listenRowCounter } from "./row-counter.ts";

const SUPERVISOR_API_HOST = "supervisor-api.localhost";

type LocalEnv = { STORE: Bucket; RELEASES: Bucket; R2_BUCKET_NAME: string; RELEASES_BUCKET_NAME: string };

const { values } = parseArgs({ allowPositionals: false, options: { "data-dir": { type: "string" } } });
const dataDir = values["data-dir"];
if (dataDir !== undefined && dataDir.trim() === "") throw new Error("--data-dir requires a folder path");

const worker = Promise.withResolvers<URL>();
const buckets = Promise.withResolvers<Record<string, Bucket>>();
const edge = await listenAccessEdge(worker.promise);
const supervisorApi = await listenAccessEdge(worker.promise, SUPERVISOR_API_HOST);
const blockStore = await listenBlockStore(buckets.promise);
const gitHub = await listenGitHubStub();
const providers = await listenProviderStub();
const harness = createLocalHarness(dataDir, {
  root: fileURLToPath(new URL("..", import.meta.url)),
  workers: [
    {
      configPath: "wrangler.jsonc",
      vars: {
        ACCESS_ISSUER: edge.origin,
        ACCESS_AUD: edge.audience,
        ACCESS_PROOF_COMMON_NAME: edge.clientId,
        API_ORIGIN: edge.origin,
        DASHBOARD_ORIGIN: "http://dashboard.localhost",
        R2_STUB_ORIGIN: blockStore,
        GITHUB_API_ORIGIN: gitHub.origin,
        GITHUB_WEB_ORIGIN: gitHub.origin,
        OPENROUTER_ORIGIN: providers,
        MISTRAL_CONSOLE_ORIGIN: providers,
      },
      secrets: { SECRETS_KEK: localKek(dataDir) },
    },
    {
      config: {
        ...unstable_readConfig({
          config: fileURLToPath(new URL("../../supervisor-api/wrangler.jsonc", import.meta.url)),
        }),
        triggers: { crons: [] },
        routes: [`${SUPERVISOR_API_HOST}/*`],
      },
    },
    { configPath: "../clock/wrangler.jsonc" },
  ],
});
const { url } = await harness.listen();
await harness.getWorker().applyD1Migrations("DB");
const env = await harness.getWorker<LocalEnv>().getEnv();
const release = localRelease();
await env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(JSON.stringify(release)));
for (const base of release.bases) {
  await env.RELEASES.put(baseManifestKey(base), new TextEncoder().encode(JSON.stringify(localBaseManifest())));
  await env.RELEASES.put(rootfsKey(base), new Uint8Array());
  await env.RELEASES.put(kernelKey(base), new Uint8Array());
}
buckets.resolve({ [env.R2_BUCKET_NAME]: env.STORE, [env.RELEASES_BUCKET_NAME]: env.RELEASES });
worker.resolve(url);
const rowCounter = await listenRowCounter((tenantId) =>
  harness.getWorker().getDurableObjectStorage("TENANT", { name: tenantId }),
);
console.log(`TUMPEL_ROW_COUNTER=${rowCounter}`);
console.log(`TUMPEL_PROOF_CLIENT_ID=${edge.clientId}`);
console.log(`TUMPEL_PROOF_CLIENT_SECRET=${edge.clientSecret}`);
console.log(`TUMPEL_PROOF_TENANT_ID=${await derivedId("tenant", edge.clientId)}`);
console.log(`TUMPEL_GITHUB_WEBHOOK_SECRET=${gitHub.webhookSecret}`);
console.log(`TUMPEL_SUPERVISOR_API_URL=${supervisorApi.origin}`);
console.log(`TUMPEL_API_URL=${edge.origin}`);

setInterval(() => {
  for (const { level, message } of harness.getLogs()) {
    if (level === "error" || level === "warn") writeSync(2, `[worker ${level}] ${message}\n`);
  }
  harness.clearLogs();
}, 1000).unref();

const stop = (): void => {
  harness.close().then(() => process.exit(0));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
