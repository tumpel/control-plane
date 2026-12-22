#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const USAGE = `usage: npm run recovery -- <preflight|run|read|status|roll-forward|rehearse> --endpoint <origin> --tenant <id> --token-file <path> [--at <iso>] [--run-id <id>] [--table <name>] [--fault None|CrashAfterRollback|SkipRollForward] [--rows <n>]

preflight     resolves the bookmark for --at, writes a new probe key under recovery/<tenant>/, reads every table digest; restores nothing
run           saves the current bookmark to R2, restores --at, exports every table as it was then, sealed with the tenant's key, and rolls forward; the tenant refuses every call that writes meanwhile. Prints the run id and does not wait for the end
read          prints the rows of --table from the complete export of --run-id, one JSON object per line, opened: they can hold secrets
status        reads the tenant's recovery runs, its current bookmark and every table digest, and says how each run ended; fails if a run left the tenant different from before. A restarted tenant opens at the next call it gets, and this is one, so read it until the run has ended
roll-forward  restores the saved bookmark of the unfinished run --run-id (the abort plan)
rehearse      on a rehearsal tenant: writes --rows rows, drops the tables, then runs preflight and run with --fault; status then shows --rows rows of transcript_pending and transcript_chunks in the export`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    endpoint: { type: "string" },
    tenant: { type: "string" },
    "token-file": { type: "string" },
    at: { type: "string" },
    "run-id": { type: "string" },
    table: { type: "string" },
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

const runOf = ({ status }, runId) => {
  const run = status.runs.find((each) => each.started.runId === runId);
  if (run === undefined) {
    throw new Error(`run ${runId} is not in the tenant's recovery runs; read them with the status command`);
  }
  return run;
};

const at = () => {
  if (!values.at) throw new Error("--at is required, for example --at 2026-11-21T23:50:00.000Z");
  return new Date(values.at).toISOString();
};

const startRun = async (atIso) => {
  const { started } = required("run", await call({ mode: "Run", at: atIso, fault: values.fault }));
  console.log(
    `run ${started.runId} started; read how it ends with status, or abort it with roll-forward --run-id ${started.runId}`,
  );
};

const outcomeOf = ({ phase, finished }) => {
  if (finished === undefined) return "has not ended; read the status again later";
  if (!finished.identical) return "ended, but the tenant did NOT come back as it was: its digest differs from before";
  if (phase === "Incomplete")
    return "is incomplete: its export was cut off and cannot be read; the tenant came back unchanged";
  return "is complete, and the tenant came back unchanged";
};

const readTable = async (runId, table) => {
  const status = await call({ mode: "Status" });
  if (status.status !== 200) throw new Error(`status answered ${status.status}: ${JSON.stringify(status.body)}`);
  const { phase, started, exported } = runOf(status.body, runId);
  if (phase !== "Finished") throw new Error(`run ${runId} is ${phase} and has no complete export; start a new run`);
  if (exported.rows[table] === undefined) throw new Error(`run ${runId} found no table ${table} at its point in time`);
  let lines = 0;
  for (const part of exported.parts.filter((key) => key.includes(`/${table}-`))) {
    const { status: code, body } = await call({ mode: "Read", at: started.at, runId, part });
    if (code !== 200) throw new Error(`read of ${part} answered ${code}: ${JSON.stringify(body)}`);
    process.stdout.write(body.rows);
    lines += body.rows.split("\n").length - 1;
  }
  if (lines !== exported.rows[table])
    throw new Error(`run ${runId} holds ${lines} rows of ${table}, expected ${exported.rows[table]}`);
};

switch (command) {
  case "preflight":
    required("preflight", await call({ mode: "Preflight", at: at() }));
    break;
  case "status": {
    const { runs } = required("status", await call({ mode: "Status" })).status;
    for (const run of runs) console.log(`run ${run.started.runId} ${outcomeOf(run)}`);
    if (runs.some(({ finished }) => finished?.identical === false))
      throw new Error("a recovery run left the tenant different from before; the lines above name it");
    break;
  }
  case "roll-forward":
    required("roll-forward", await call({ mode: "RollForward", runId: values["run-id"] }));
    console.log(`run ${values["run-id"]} is being aborted; read how it ends with status`);
    break;
  case "read":
    await readTable(values["run-id"], values.table);
    break;
  case "run":
    required("preflight", await call({ mode: "Preflight", at: at() }));
    await startRun(at());
    break;
  case "rehearse": {
    required("seed", await call({ mode: "RehearsalSeed", rows: Number(values.rows) }));
    await pause(REHEARSAL_GAP_MS);
    const restorePoint = new Date().toISOString();
    console.log(JSON.stringify({ step: "restore point", at: restorePoint }));
    await pause(REHEARSAL_GAP_MS);
    required("drop", await call({ mode: "RehearsalDrop" }));
    required("preflight", await call({ mode: "Preflight", at: restorePoint }));
    await startRun(restorePoint);
    break;
  }
  default:
    console.error(USAGE);
    process.exit(2);
}
