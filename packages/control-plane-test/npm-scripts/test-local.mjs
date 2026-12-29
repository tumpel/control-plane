#!/usr/bin/env node
import "./receiver-certificate.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { startLocalServer } from "../test/local-server.ts";
import { runIdOf } from "./run-id.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const server = await startLocalServer();

const suite = spawn(process.execPath, ["--test", "--test-timeout=60000", "test/**/*.test.ts"], {
  cwd: ROOT,
  stdio: "inherit",
  env: { ...process.env, ...server.vars, TUMPEL_RUN_ID: runIdOf(process.env) ?? "local" },
});
const [status] = await once(suite, "exit");
await server.stop();
process.exit(status ?? 1);
