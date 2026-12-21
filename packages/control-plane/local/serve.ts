import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";
import { listenAccessEdge } from "./access-edge.ts";

const worker = Promise.withResolvers<URL>();
const edge = await listenAccessEdge(worker.promise);
const harness = createTestHarness({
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
      },
    },
  ],
});
const { url } = await harness.listen();
await harness.getWorker().applyD1Migrations("DB");
worker.resolve(url);
console.log(`TUMPEL_PROOF_CLIENT_ID=${edge.clientId}`);
console.log(`TUMPEL_PROOF_CLIENT_SECRET=${edge.clientSecret}`);
console.log(`TUMPEL_API_URL=${edge.origin}`);

const stop = (): void => {
  harness.close().then(() => process.exit(0));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
