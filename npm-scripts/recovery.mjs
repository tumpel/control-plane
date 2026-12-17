#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const USAGE = `usage: npm run recovery -- <preflight|run|status|roll-forward|rehearse> --endpoint <origin> --tenant <id> --token-file <path> [--at <iso>] [--run-id <id>] [--fault None|CrashAfterRollback|SkipRollForward] [--rows <n>]

preflight     resolves the bookmark for --at, writes a new probe key under recovery/<tenant>/, reads every table digest; restores nothing
run           saves the current bookmark to R2, restores --at, exports transcript_pending and transcript_chunks, rolls forward, then reads the run once and fails unless it finished with an identical digest and a completed export
status        reads the tenant's recovery runs, its current bookmark and every table digest
roll-forward  restores the saved bookmark of the unfinished run --run-id (the abort plan)
rehearse      on a rehearsal tenant: writes --rows rows, drops the tables, then runs preflight and run with --fault`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    endpoint: { type: "string" },
    tenant: { type: "string" },
    "token-file": { type: "string" },
    at: { type: "string" },
    "run-id": { type: "string" },
    fault: { type: "string", default: "None" },
    rows: { type: "string", default: "25" },
  },
});
const [command] = positionals;
if (!command || !values.endpoint || !values.tenant || !values["token-file"]) {
  console.error(USAGE);
  process.exit(2);
}
const token = readFileSync(values["token-file"], "utf8").trim();
const tenantId = values.tenant;
const WAIT_MS = 3000;
const REHEARSAL_GAP_MS = 15000;

const call = async (body) => {
  const response = await fetch(`${values.endpoint}/ops/recovery`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ tenantId, ...body }),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
};

const show = (label, result) => console.log(JSON.stringify({ step: label, ...result }, null, 2));

const required = (label, result) => {
  show(label, result);
  if (result.status !== 200) throw new Error(`${label} answered ${result.status}; read the problem above`);
  return result.body;
};

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const statusRun = async (runId) => {
  const result = required("status", await call({ mode: "Status" }));
  const run = result.status.runs.find((each) => each.started.runId === runId);
  if (run === undefined) {
    throw new Error(`run ${runId} is not in the tenant's recovery runs; read them with the status command`);
  }
  return run;
};

const at = () => {
  if (!values.at) throw new Error("--at is required, for example --at 2026-11-21T23:50:00.000Z");
  return new Date(values.at).toISOString();
};

const RECOVERY_TABLES = ["transcript_pending", "transcript_chunks"];

const runOnce = async (atIso) => {
  const { started } = required("run", await call({ mode: "Run", at: atIso, fault: values.fault }));
  const run = await statusRun(started.runId);
  const summary =
    run.phase === "Finished"
      ? {
          runId: started.runId,
          phase: run.phase,
          identical: run.finished.identical,
          exported: run.finished.exported,
          rows: run.exported?.rows ?? null,
        }
      : { runId: started.runId, phase: run.phase };
  console.log(JSON.stringify(summary, null, 2));
  if (run.phase !== "Finished") {
    throw new Error(`run ${started.runId} is ${run.phase}, not finished; watch it with the status command`);
  }
  if (!run.finished.identical)
    throw new Error(`run ${started.runId} ended with a digest that differs from before the run`);
  if (!run.finished.exported && values.fault !== "CrashAfterRollback")
    throw new Error(`run ${started.runId} finished without a completed export; the recovered JSONL is missing`);
  return { started, run };
};

switch (command) {
  case "preflight":
    required("preflight", await call({ mode: "Preflight", at: at() }));
    break;
  case "status":
    required("status", await call({ mode: "Status" }));
    break;
  case "roll-forward":
    required("roll-forward", await call({ mode: "RollForward", runId: values["run-id"] }));
    await pause(WAIT_MS);
    required("status", await call({ mode: "Status" }));
    break;
  case "run":
    required("preflight", await call({ mode: "Preflight", at: at() }));
    await runOnce(at());
    break;
  case "rehearse": {
    required("seed", await call({ mode: "RehearsalSeed", rows: Number(values.rows) }));
    await pause(REHEARSAL_GAP_MS);
    const restorePoint = new Date().toISOString();
    console.log(JSON.stringify({ step: "restore point", at: restorePoint }));
    await pause(REHEARSAL_GAP_MS);
    required("drop", await call({ mode: "RehearsalDrop" }));
    const preflighted = required("preflight", await call({ mode: "Preflight", at: restorePoint }));
    if (values.fault === "SkipRollForward") {
      const { started } = required("run", await call({ mode: "Run", at: restorePoint, fault: values.fault }));
      console.log(
        `held at the restore point; the abort plan is: npm run recovery -- roll-forward --run-id ${started.runId}`,
      );
      break;
    }
    const { started, run } = await runOnce(restorePoint);
    const rows = Number(values.rows);
    if (run.phase === "Finished" && run.finished.exported) {
      for (const table of RECOVERY_TABLES) {
        const exported = run.exported?.rows?.[table] ?? 0;
        if (exported !== rows)
          throw new Error(`run ${started.runId} exported ${exported} ${table} rows, expected ${rows}`);
      }
    }
    const current = required("status", await call({ mode: "Status" }));
    if (JSON.stringify(current.status.digest) !== JSON.stringify(preflighted.digest))
      throw new Error(
        `the tenant digest after run ${started.runId} differs from its preflight digest; it was not restored`,
      );
    break;
  }
  default:
    console.error(USAGE);
    process.exit(2);
}
