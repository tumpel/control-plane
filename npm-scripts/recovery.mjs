#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const USAGE = `usage: npm run recovery -- <preflight|run|read|status|roll-forward|rehearse> --endpoint <origin> --tenant <id> --token-file <path> [--at <iso>] [--run-id <id>] [--table <name>] [--fault None|CrashAfterRollback|SkipRollForward] [--rows <n>]

preflight     resolves the bookmark for --at, writes a new probe key under recovery/<tenant>/, reads every table digest; restores nothing
run           saves the current bookmark to R2, restores --at, exports every table as it was then, sealed with the tenant's key, and rolls forward; the tenant refuses every call that writes meanwhile. Checks for the end at most 10 times in about 17 minutes, and fails unless the export is complete and the digest identical. A run that takes longer goes on: read it with status
read          prints the rows of --table from the complete export of --run-id, one JSON object per line, opened: they can hold secrets
status        reads the tenant's recovery runs, its current bookmark and every table digest
roll-forward  restores the saved bookmark of the unfinished run --run-id (the abort plan) and waits like run
rehearse      on a rehearsal tenant: writes --rows rows, drops the tables, then runs preflight and run with --fault`;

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
const STATUS_CHECKS = 10;
const FIRST_WAIT_MS = 1000;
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

const unwatched = (runId, reason) =>
  new Error(
    `stopped watching run ${runId}: ${reason}. This does not mean that its export failed: the run goes on without this command. Read how it ends with the status command`,
  );

const settledRun = async (runId) => {
  console.log(`watching run ${runId}; it goes on if this command stops, and the status command shows how it ends`);
  for (let check = 0; check < STATUS_CHECKS; check += 1) {
    await pause(FIRST_WAIT_MS * 2 ** check);
    const result = await call({ mode: "Status" });
    if (result.status === 503) {
      show("the tenant cannot answer yet", result);
      continue;
    }
    if (result.status !== 200)
      throw unwatched(runId, `status answered ${result.status}: ${JSON.stringify(result.body)}`);
    const run = runOf(result.body, runId);
    if (run.phase === "Finished" || run.phase === "Incomplete") return run;
    console.log(JSON.stringify({ step: "waiting", runId, phase: run.phase }));
  }
  throw unwatched(runId, `it had not ended after ${STATUS_CHECKS} checks`);
};

const at = () => {
  if (!values.at) throw new Error("--at is required, for example --at 2026-11-21T23:50:00.000Z");
  return new Date(values.at).toISOString();
};

const REHEARSAL_TABLES = ["transcript_pending", "transcript_chunks"];

const runOnce = async (atIso) => {
  const { started } = required("run", await call({ mode: "Run", at: atIso, fault: values.fault }));
  if (values.fault === "SkipRollForward") {
    console.log(
      `held at the restore point; the abort plan is: npm run recovery -- roll-forward --run-id ${started.runId}`,
    );
    return { started, run: null };
  }
  const run = await settledRun(started.runId);
  const { phase, finished, exported } = run;
  show("settled", { runId: started.runId, phase, identical: finished.identical, rows: exported?.rows });
  if (phase === "Incomplete" && values.fault !== "CrashAfterRollback")
    throw new Error(
      `run ${started.runId} is incomplete: its export was cut off, so its files are not a copy of the tenant; the tenant is back in the present`,
    );
  if (!finished.identical) throw new Error(`run ${started.runId} ended with a digest that differs from before the run`);
  return { started, run };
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
  case "status":
    required("status", await call({ mode: "Status" }));
    break;
  case "roll-forward":
    required("roll-forward", await call({ mode: "RollForward", runId: values["run-id"] }));
    show("settled", await settledRun(values["run-id"]));
    break;
  case "read":
    await readTable(values["run-id"], values.table);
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
    const { started, run } = await runOnce(restorePoint);
    if (run === null) break;
    const rows = Number(values.rows);
    if (run.phase === "Finished") {
      for (const table of REHEARSAL_TABLES) {
        const exported = run.exported.rows[table];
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
