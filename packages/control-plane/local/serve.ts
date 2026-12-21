import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";

const harness = createTestHarness({
  root: fileURLToPath(new URL("..", import.meta.url)),
  workers: [{ configPath: "wrangler.jsonc" }],
});
const { url } = await harness.listen();
await harness.getWorker().applyD1Migrations("DB");
console.log(`TUMPEL_API_URL=${url.origin}`);

const stop = (): void => {
  harness.close().then(() => process.exit(0));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
