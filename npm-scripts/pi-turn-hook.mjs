import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

const HOOK_VARIABLE = "TUMPEL_END_OF_TURN_HOOK";
const USAGE_VARIABLE = "TUMPEL_TURN_USAGE";
const HOOK_TIMEOUT_MS = 30_000;
const HOOK_MAX_BUFFER = 64 * 1024;

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

const createTurnUsage = () => {
  let usage = emptyUsage();
  return {
    add(message) {
      if (message.role !== "assistant") return;
      usage.input += message.usage.input;
      usage.output += message.usage.output;
      usage.cacheRead += message.usage.cacheRead;
      usage.cacheWrite += message.usage.cacheWrite;
      usage.cost += message.usage.cost.total;
    },
    reset() {
      usage = emptyUsage();
    },
    take() {
      const taken = usage;
      usage = emptyUsage();
      return taken;
    },
  };
};

const killGroup = (pid) => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};

const runHook = (command, report) =>
  new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      detached: true,
      env: { ...process.env, [USAGE_VARIABLE]: report },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    let buffered = 0;
    let truncated = false;
    let timedOut = false;
    let failure;
    let code = null;
    let signal = null;
    let settled = false;
    let cleaning = false;
    let deadline;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        truncated,
        error: failure,
      });
    };
    const stop = () => {
      try {
        killGroup(child.pid);
      } catch (error) {
        failure ??= error;
      }
    };
    const cleanup = () => {
      if (cleaning) return;
      cleaning = true;
      stop();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      finish();
    };
    const append = (parts, chunk) => {
      const remaining = HOOK_MAX_BUFFER - buffered;
      if (remaining > 0) {
        const kept = chunk.subarray(0, remaining);
        parts.push(kept);
        buffered += kept.length;
      }
      if (chunk.length > remaining) {
        truncated = true;
        cleanup();
      }
    };
    const streamFailure = (error) => {
      failure ??= error;
      cleanup();
    };
    child.stdout.on("data", (chunk) => append(stdout, chunk));
    child.stderr.on("data", (chunk) => append(stderr, chunk));
    child.stdout.on("error", streamFailure);
    child.stderr.on("error", streamFailure);
    child.stdin.on("error", (error) => {
      if (error.code === "EPIPE") return;
      streamFailure(error);
    });
    child.on("error", (error) => {
      failure ??= error;
      cleanup();
    });
    deadline = setTimeout(() => {
      timedOut = true;
      cleanup();
    }, HOOK_TIMEOUT_MS);
    child.once("close", (exitCode, exitSignal) => {
      code = exitCode;
      signal = exitSignal;
      if (timedOut || settled) return;
      clearTimeout(deadline);
      if (code !== 0 || signal !== null || truncated || failure) {
        cleanup();
        return;
      }
      finish();
    });
    child.stdin.end(report);
  });

const fail = (message) => {
  writeSync(
    2,
    `Pi end-of-turn hook failed: ${message}\nFix the command in ${HOOK_VARIABLE}, then send the turn again.\n`,
  );
  process.exit(1);
};

export default function (pi) {
  const turn = createTurnUsage();
  pi.on("session_start", () => turn.reset());
  pi.on("message_end", (event) => turn.add(event.message));
  pi.on("agent_settled", async () => {
    const usage = turn.take();
    const command = process.env[HOOK_VARIABLE];
    if (command === undefined || command.trim() === "") return;
    const report = JSON.stringify({
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite,
      costUsd: usage.cost,
    });
    const result = await runHook(command, report);
    if (result.code === 0 && result.signal === null && !result.timedOut && !result.truncated && !result.error) return;
    const reason = result.error
      ? `the command could not run: ${result.error.message}`
      : result.truncated
        ? "the command produced more than 64 KiB of output"
        : result.timedOut
          ? "the command did not finish within 30 seconds"
          : result.signal
            ? `the command was terminated by ${result.signal}`
            : `the command exited with status ${result.code}`;
    const output = (result.stderr.trim() || result.stdout.trim()).slice(-4096);
    fail(`${reason}${output ? `: ${output}` : ""}`);
  });
}
