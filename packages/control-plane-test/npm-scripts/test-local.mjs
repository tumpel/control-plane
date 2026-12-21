#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVE = fileURLToPath(new URL("../../control-plane/local/serve.ts", import.meta.url));
const READY = "TUMPEL_API_URL";

const server = spawn(process.execPath, [SERVE], { stdio: ["ignore", "pipe", "inherit"] });
const printed = await new Promise((resolve, reject) => {
  const variables = {};
  createInterface({ input: server.stdout }).on("line", (line) => {
    const match = /^(TUMPEL_[A-Z_]+)=(.*)$/.exec(line);
    if (match === null) return console.log(line);
    variables[match[1]] = match[2];
    if (match[1] === READY) resolve(variables);
  });
  server.once("exit", (code) =>
    reject(new Error(`the local control plane exited with ${code} before it printed ${READY}`)),
  );
});

const suite = spawn(process.execPath, ["--test", "--test-timeout=60000", "test/**/*.test.ts"], {
  cwd: ROOT,
  stdio: "inherit",
  env: { ...process.env, ...printed },
});
const [status] = await once(suite, "exit");
if (server.exitCode === null && server.signalCode === null) {
  server.kill("SIGTERM");
  await once(server, "exit");
}
process.exit(status ?? 1);
