#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { runIdOf } from "./run-id.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

if (process.env.TUMPEL_STAGE === "prod") {
  console.error("test:target refuses to run against prod; point TUMPEL_API_URL at dev or a local server");
  process.exit(1);
}
if (!process.env.TUMPEL_API_URL) {
  console.error("TUMPEL_API_URL is unset; set it to the origin of the control plane to test");
  process.exit(1);
}
const runId = runIdOf(process.env);
if (runId === null) {
  console.error(
    "TUMPEL_RUN_ID is unset; set it, or GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT, so every name this run creates carries it",
  );
  process.exit(1);
}

const suite = spawn(process.execPath, ["--test", "--test-timeout=60000", "test/**/*.contract.test.ts"], {
  cwd: ROOT,
  stdio: "inherit",
  env: { ...process.env, TUMPEL_RUN_ID: runId },
});
const [status] = await once(suite, "exit");
process.exit(status ?? 1);
