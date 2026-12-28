import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const LOCAL_SERVER_SCRIPT = fileURLToPath(new URL("../../control-plane/local/serve.ts", import.meta.url));
const READY = "TUMPEL_API_URL";
const STARTUP_SECONDS = 120;

export type LocalServer = {
  vars: Record<string, string>;
  stop: () => Promise<void>;
};

export const startLocalServer = async (
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalServer> => {
  const server = spawn(process.execPath, [LOCAL_SERVER_SCRIPT, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let stderr = "";
  server.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stderr += text;
    process.stderr.write(text);
  });
  const vars = await new Promise<Record<string, string>>((resolve, reject) => {
    const variables: Record<string, string> = {};
    const deadline = setTimeout(() => {
      server.kill("SIGKILL");
      reject(new Error(`the local control plane did not print ${READY} within ${STARTUP_SECONDS} seconds`));
    }, STARTUP_SECONDS * 1000);
    createInterface({ input: server.stdout }).on("line", (line) => {
      const match = /^(TUMPEL_[A-Z_]+)=(.*)$/.exec(line);
      if (match?.[1] === undefined || match[2] === undefined) return console.log(line);
      variables[match[1]] = match[2];
      if (match[1] !== READY) return;
      clearTimeout(deadline);
      resolve(variables);
    });
    server.once("exit", (code) => {
      clearTimeout(deadline);
      reject(new Error(`the local control plane exited with ${code} before it printed ${READY}: ${stderr.trim()}`));
    });
  });
  const stop = async (): Promise<void> => {
    if (server.exitCode !== null || server.signalCode !== null) return;
    server.kill("SIGTERM");
    await once(server, "exit");
  };
  return { vars, stop };
};
