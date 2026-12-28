#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalServer } from "../test/local-server.ts";
import { runIdOf } from "./run-id.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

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

const server = await startLocalServer([], { ...process.env, NODE_EXTRA_CA_CERTS: RECEIVER.TUMPEL_RECEIVER_CERT });

const suite = spawn(process.execPath, ["--test", "--test-timeout=60000", "test/**/*.test.ts"], {
  cwd: ROOT,
  stdio: "inherit",
  env: { ...process.env, ...server.vars, ...RECEIVER, TUMPEL_RUN_ID: runIdOf(process.env) ?? "local" },
});
const [status] = await once(suite, "exit");
await server.stop();
rmSync(receiver, { recursive: true });
process.exit(status ?? 1);
