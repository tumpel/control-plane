#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runIdOf } from "./run-id.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVE = fileURLToPath(new URL("../../control-plane/local/serve.ts", import.meta.url));
const READY = "TUMPEL_API_URL";
const STARTUP_SECONDS = 120;

const receiver = mkdtempSync(join(tmpdir(), "tumpel-receiver-"));
const RECEIVER = { TUMPEL_RECEIVER_CERT: join(receiver, "cert.pem"), TUMPEL_RECEIVER_KEY: join(receiver, "key.pem") };
const { TUMPEL_RECEIVER_CERT: cert, TUMPEL_RECEIVER_KEY: key } = RECEIVER;
const OPENSSL = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1"];
const minted = spawnSync(
  "openssl",
  [...OPENSSL, "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
  { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
);
if (minted.status !== 0) {
  throw new Error(
    `openssl exited with ${minted.status} while it minted the local receiver certificate: ${minted.stderr}`,
  );
}

const server = spawn(process.execPath, [SERVE], {
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, NODE_EXTRA_CA_CERTS: RECEIVER.TUMPEL_RECEIVER_CERT },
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

const suite = spawn(process.execPath, ["--test", "--test-timeout=60000", "--test-name-pattern=lost transcript lines", "test/session.local.test.ts"], {
  cwd: ROOT,
  stdio: "inherit",
  env: { ...process.env, ...printed, ...RECEIVER, TUMPEL_RUN_ID: runIdOf(process.env) ?? "local" },
});
const [status] = await once(suite, "exit");
if (server.exitCode === null && server.signalCode === null) {
  server.kill("SIGTERM");
  await once(server, "exit");
}
rmSync(receiver, { recursive: true });
process.exit(status ?? 1);
