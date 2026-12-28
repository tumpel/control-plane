#!/usr/bin/env node
import "./receiver-certificate.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runIdOf } from "./run-id.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVE = fileURLToPath(new URL("../../control-plane/local/serve.ts", import.meta.url));
const READY = "TUMPEL_API_URL";
const STARTUP_SECONDS = 120;

const server = spawn(process.execPath, [SERVE], {
  stdio: ["ignore", "pipe", "inherit"],
});
const printed = await new Promise((resolve, reject) => {
  const variables = {};
  const deadline = setTimeout(() => {
    server.kill("SIGKILL");
    reject(new Error(`the local control plane did not print ${READY} within ${STARTUP_SECONDS} seconds`));
  }, STARTUP_SECONDS * 1000);
  createInterface({ input: server.stdout }).on("line", (line) => {
    const match = /^(TUMPEL_[A-Z_]+)=(.*)$/.exec(line);
    if (match === null) return console.log(line);
    variables[match[1]] = match[2];
    if (match[1] !== READY) return;
    clearTimeout(deadline);
    resolve(variables);
  });
  server.once("exit", (code) => {
    clearTimeout(deadline);
    reject(new Error(`the local control plane exited with ${code} before it printed ${READY}`));
  });
});

const suite = spawn(process.execPath, ["--test", "--test-timeout=60000", "test/**/*.test.ts"], {
  cwd: ROOT,
  stdio: "inherit",
  env: { ...process.env, ...printed, TUMPEL_RUN_ID: runIdOf(process.env) ?? "local" },
});
const [status] = await once(suite, "exit");
if (server.exitCode === null && server.signalCode === null) {
  server.kill("SIGTERM");
  await once(server, "exit");
}
process.exit(status ?? 1);
