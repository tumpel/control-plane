#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BoxDiskLimit, BoxMemoryLimit } from "@tumpel/schemas";
import { HOST_PRESSURE_FLOOR_MIB } from "../packages/control-plane/src/placement.ts";
import { githubToken } from "./credentials.mjs";

const LIVE_TENANT = "13648761-0cbe-413a-9edf-989c480ef4dd";
const PROOF_TENANT_NAME = "Tumpel proof";
const HOST = "echo-proof";
const PERSONA = "echo";
const REPOSITORY = "https://github.com/mvhenten/drawio-headless";
const MODEL = "claude-haiku-4-5";
const STATE = join(homedir(), ".local", "state", "tumpel-echo-proof");
const HOST_DIR = join(STATE, "host");
const HOST_CONFIG = join(HOST_DIR, "supervisor.json");
const ECHO_LOG = join(STATE, "echo.log");
const DEPLOY_LOG = join(STATE, "deploy.log");
const REQUEST_MS = 30_000;
const TURN_SECONDS = 180;
const CONNECT_SECONDS = 90;
const DEPLOY_SECONDS = 1800;
const RECONNECT_SECONDS = 300;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})/g;
const TIME_FIELD = /"(\w*(?:duration|timestamp|_ms|_at))":\s*(?:"[^"]*"|[\d.]+)/g;
const VERSION = /\bv?\d+\.\d+\.\d+(?:-rc\.\d+)?\b/g;

export const scrub = (text, addresses) =>
  addresses
    .reduce((left, address) => left.replaceAll(address, "<address>"), text)
    .replace(UUID, "<id>")
    .replace(ISO_TIME, "<time>")
    .replace(TIME_FIELD, '"$1":"<time>"')
    .replace(VERSION, "<version>");

class Failed extends Error {}
const fail = (message) => {
  throw new Failed(message);
};

const says = (value, text) =>
  value === text ||
  (typeof value === "object" && value !== null && Object.values(value).some((each) => says(each, text)));

const logged = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const tail = (path) => logged(path).trimEnd().split("\n").slice(-15).join("\n");

const settings = () => {
  const { values } = parseArgs({ options: { new: { type: "string" }, deploy: { type: "string" } } });
  const { TUMPEL_PROOF_CLIENT_ID, TUMPEL_PROOF_CLIENT_SECRET, ...childEnv } = process.env;
  const old = process.env.TUMPEL_API_URL || process.env.TUMPEL_PROOF_ENDPOINT;
  const next = values.new || process.env.TUMPEL_SUPERVISOR_API_URL;
  const supervisor = process.env.TUMPEL_PROOF_SUPERVISOR;
  if (!old) fail("TUMPEL_API_URL is unset; set it to the address of the control plane");
  if (!next) fail("pass --new, or set TUMPEL_SUPERVISOR_API_URL, with the address of the supervisor API");
  if (new URL(old).origin === new URL(next).origin) fail(`the new address ${next} is the old address`);
  if (!TUMPEL_PROOF_CLIENT_ID || !TUMPEL_PROOF_CLIENT_SECRET)
    fail("set TUMPEL_PROOF_CLIENT_ID and TUMPEL_PROOF_CLIENT_SECRET, or run this through npm run proof");
  if (!supervisor || !existsSync(supervisor))
    fail("TUMPEL_PROOF_SUPERVISOR is not a file; set it to a tumpel-supervisor binary that knows run --echo");
  return {
    old: new URL(old).origin,
    next: new URL(next).origin,
    deploy: values.deploy,
    supervisor: resolve(supervisor),
    clientId: TUMPEL_PROOF_CLIENT_ID,
    clientSecret: TUMPEL_PROOF_CLIENT_SECRET,
    repositoryToken: githubToken(fail),
    childEnv: {
      ...childEnv,
      TUMPEL_SUPERVISOR_DIR: HOST_DIR,
      XDG_CACHE_HOME: join(HOST_DIR, "cache"),
      XDG_CONFIG_HOME: join(HOST_DIR, "config"),
      XDG_DATA_HOME: join(HOST_DIR, "data"),
    },
  };
};

const TURNS = [
  {
    name: "start, and the end of a turn",
    ends: ["Completed"],
    run: async (on) => {
      await on.start("one\ntwo");
    },
  },
  {
    name: "wait, a steer, the steer end",
    ends: ["Completed"],
    run: async (on) => {
      const turn = await on.start("wait");
      await on.shows(turn, "wait");
      await on.steer(turn, "go on");
      await on.shows(turn, "go on");
      await on.steer(turn, "end");
    },
  },
  {
    name: "wait, a stop",
    ends: ["Failed Cancelled"],
    run: async (on) => {
      await on.shows(await on.start("wait"), "wait");
      await on.stop(true);
    },
  },
  {
    name: "fail",
    ends: ["Failed HarnessExited"],
    run: async (on) => {
      await on.start("fail");
    },
  },
  {
    name: "wait, a second prompt for the busy session, the steer end",
    ends: ["Completed", "Completed"],
    run: async (on) => {
      const turn = await on.start("wait");
      await on.shows(turn, "wait");
      await on.send("second");
      await on.steer(turn, "end");
    },
  },
  {
    name: "a restart of the echo between two turns",
    ends: ["Completed", "Completed"],
    run: async (on) => {
      const turn = await on.start("before");
      await on.ended(turn);
      await on.stored(turn);
      await on.restart();
      await on.send("after");
    },
  },
  {
    name: "wait, a deploy, the steer end",
    ends: ["Completed"],
    deploys: true,
    run: async (on) => {
      const turn = await on.start("wait");
      await on.shows(turn, "wait");
      await on.deploy();
      await on.steer(turn, "end");
    },
  },
];

const main = async () => {
  const { old, next, deploy, supervisor, clientId, clientSecret, repositoryToken, childEnv } = settings();
  process.env.TUMPEL_API_URL = old;
  const { api: signedOut, must, signIn } = await import("@tumpel/control-plane-seed/client");
  const { remove } = await import("@tumpel/control-plane-seed/run");
  const limited = { onRequest: ({ request }) => new Request(request, { signal: AbortSignal.timeout(REQUEST_MS) }) };
  signedOut.use(limited);
  mkdirSync(STATE, { recursive: true, mode: 0o700 });

  const interrupt = new AbortController();
  let interrupted = interrupt.signal;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.once(signal, () => interrupt.abort(new Failed(`stopped by ${signal}`)));

  const waitFor = async (what, seconds, probe) => {
    const deadline = Date.now() + seconds * 1000;
    let last = "";
    while (Date.now() < deadline) {
      interrupted?.throwIfAborted();
      const { value, error } = await probe().then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      if (error instanceof Failed) throw error;
      if (value) return value;
      last = error === undefined ? "" : `; last seen: ${error.message}`;
      await pause(1000);
    }
    return fail(`${what} did not happen within ${seconds} seconds${last}`);
  };

  let api;
  let device;
  let ownsTenant = false;
  let echo;
  process.once("exit", () => echo?.kill("SIGKILL"));

  const get = async (path, params = {}) => must(await api.GET(path, { params }), `GET ${path}`);
  const post = async (path, params, body) => must(await api.POST(path, { params, body }), `POST ${path}`);
  const every = async (path, query, pathParams = {}) => {
    const items = [];
    for (let after; ; ) {
      const page = await get(path, { path: pathParams, query: { ...query, after } });
      items.push(...page.items);
      if (!page.nextCursor) return items;
      after = page.nextCursor;
    }
  };
  const named = async (path, name) => (await every(path, { search: name })).filter((each) => each.name === name);
  const ownHostId = () => (existsSync(HOST_CONFIG) ? JSON.parse(readFileSync(HOST_CONFIG, "utf8")).hostId : undefined);

  const refuseOtherHosts = async () => {
    const own = ownHostId();
    const others = (await every("/v1/hosts", {})).filter(
      ({ hostId, presence }) => hostId !== own && presence !== "Offline",
    );
    if (others.length === 0) return;
    const list = others.map(({ name, hostId }) => `${name} (${hostId})`).join(", ");
    fail(`the proof tenant has another host online: ${list}; stop its supervisor, wait 2 minutes and run this again`);
  };

  const clear = async () => {
    for (const { hostId } of await named("/v1/hosts", HOST)) await remove(api, "Host", hostId);
    for (const { personaId } of await named("/v1/personas", PERSONA)) {
      const sessions = () => every("/v1/sessions", { personaId, limit: 50 });
      await waitFor("deleting the echo's sessions", 120, async () => {
        for (const { sessionId } of await sessions()) await remove(api, "Session", sessionId);
        return (await sessions()).length === 0;
      });
      await remove(api, "Persona", personaId);
    }
    for (const { secretSetId } of await named("/v1/secret-sets", PERSONA)) await remove(api, "SecretSet", secretSetId);
  };

  const sameRelease = async () => {
    const [before, after] = await Promise.all(
      [old, next].map(async (address) => {
        const url = `${address}/v1/releases/current`;
        const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_MS) }).catch((error) =>
          fail(`GET ${url} failed: ${error.cause?.message ?? error.message}`),
        );
        const body = await response.text();
        if (response.status !== 200) fail(`GET ${url} answered ${response.status}: ${body.slice(0, 300)}`);
        return body;
      }),
    );
    if (before !== after) fail(`/v1/releases/current gives other bytes at ${next} than at ${old}`);
  };

  const enterTenant = async () => {
    const hex = createHash("sha256").update(`tenant:${clientId}`).digest("hex");
    const tenantId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join(
      "-",
    );
    const deviceName = `${HOST}-${randomBytes(4).toString("hex")}`;
    api = await signIn(deviceName, {
      tenantId,
      headers: { "cf-access-client-id": clientId, "cf-access-client-secret": clientSecret },
    });
    api.use(limited);
    const devices = await every("/v1/devices", { search: `${HOST}-` });
    device = devices.find(({ name }) => name === deviceName);
    const { tenant } = await get("/v1/whoami");
    if (tenant.tenantId === LIVE_TENANT || tenant.tenantId !== tenantId || tenant.name !== PROOF_TENANT_NAME)
      fail(`the sign-in leads to tenant ${tenant.name} (${tenant.tenantId}), which is not the proof tenant`);
    await refuseOtherHosts();
    ownsTenant = true;
    for (const { deviceId, name } of devices)
      if (name.startsWith(`${HOST}-`) && name !== deviceName) await remove(api, "Device", deviceId);
    await clear();
  };

  const createPersona = async () => {
    const value = `sk-ant-${randomBytes(16).toString("hex")}`;
    const { secretSetId } = await post("/v1/secret-sets", undefined, {
      name: PERSONA,
      secrets: [
        { kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value },
        { kind: "Variable", name: "GITHUB_TOKEN", value: repositoryToken },
      ],
    });
    const { personaId } = await post("/v1/personas", undefined, {
      name: PERSONA,
      harness: "ClaudeCode",
      secretSetId,
      connectorIds: [],
      boxMemoryMib: BoxMemoryLimit.MinMib,
      boxDiskMib: BoxDiskLimit.MinMib,
    });
    return personaId;
  };

  const enrol = async () => {
    rmSync(HOST_DIR, { recursive: true, force: true });
    rmSync(ECHO_LOG, { force: true });
    const { token } = await post("/v1/enrolment-tokens", undefined, { expiresInSeconds: 600 });
    const enrolled = spawnSync(supervisor, ["enrol", "--endpoint", next, "--token-file", "-", "--name", HOST], {
      input: `${token}\n`,
      encoding: "utf8",
      env: childEnv,
      timeout: 60_000,
    });
    if (enrolled.error) fail(`${supervisor} enrol did not run: ${enrolled.error.message}`);
    if (enrolled.status !== 0)
      fail(`enrolling at ${next} ended with ${enrolled.status}: ${enrolled.stderr.trim().split("\n").at(-1)}`);
  };

  const connected = async (endpoint, from, seconds, what) => {
    const hostId = ownHostId();
    const line = `connected to ${endpoint.replace(/^http/, "ws")}/v1/hosts/${hostId}/channel`;
    await waitFor(what, seconds, async () => {
      if (echo.failed) fail(`${supervisor} did not start: ${echo.failed.message}`);
      if (echo.exitCode !== null || echo.signalCode !== null)
        fail(`the echo ended by itself with ${echo.exitCode ?? echo.signalCode}`);
      return logged(ECHO_LOG).slice(from).includes(line);
    });
    const { usage } = await waitFor("the echo's host reading Online", CONNECT_SECONDS, async () => {
      const host = await get("/v1/hosts/{hostId}", { path: { hostId } });
      return host.presence === "Online" && host;
    });
    if (usage.memoryAvailableMib < HOST_PRESSURE_FLOOR_MIB || usage.memoryBudgetMib < BoxMemoryLimit.MinMib)
      fail(
        `the echo reports ${usage.memoryAvailableMib} MiB of free memory and a budget of ${usage.memoryBudgetMib} MiB, and the control plane places no turn under ${HOST_PRESSURE_FLOOR_MIB} and ${BoxMemoryLimit.MinMib}; use an echo that reports fixed memory, or a machine with more of it`,
      );
  };

  const startEcho = async (endpoint) => {
    writeFileSync(HOST_CONFIG, JSON.stringify({ ...JSON.parse(readFileSync(HOST_CONFIG, "utf8")), endpoint }));
    const from = logged(ECHO_LOG).length;
    const log = openSync(ECHO_LOG, "a", 0o600);
    const child = spawn(supervisor, ["run", "--echo"], { stdio: ["ignore", log, log], env: childEnv });
    child.once("error", (error) => {
      child.failed = error;
    });
    closeSync(log);
    echo = child;
    await connected(endpoint, from, CONNECT_SECONDS, `the echo connecting to ${endpoint}`);
  };

  const stopEcho = async () => {
    echo.kill("SIGTERM");
    await waitFor("the echo stopping", 60, async () => echo.exitCode !== null || echo.signalCode !== null);
    if (echo.exitCode !== 0) fail(`the echo stopped with ${echo.exitCode ?? echo.signalCode}, not with 0`);
  };

  const runDeploy = async () => {
    const log = openSync(DEPLOY_LOG, "w", 0o600);
    const command = spawn(deploy, {
      shell: true,
      stdio: ["ignore", log, log],
      env: childEnv,
      signal: AbortSignal.any([interrupted, AbortSignal.timeout(DEPLOY_SECONDS * 1000)]),
    });
    closeSync(log);
    const status = await new Promise((settle) => {
      command.once("error", (error) => settle(error.cause?.message ?? error.message));
      command.once("close", settle);
    });
    interrupted.throwIfAborted();
    if (status !== 0) fail(`the --deploy command ended with ${status}; its last lines:\n${tail(DEPLOY_LOG)}`);
  };

  const turnOf = (turnId) => get("/v1/turns/{turnId}", { path: { turnId } });

  const linesOf = async (sessionId, turnId) => {
    const query = { turnId, limit: 1000, maxBytes: 1_048_576 };
    return (await get("/v1/sessions/{sessionId}/transcript", { path: { sessionId }, query })).lines;
  };

  const sessionAt = (endpoint, personaId) => {
    let sessionId;
    const session = () => ({ path: { sessionId } });
    const state = async () => (await get("/v1/sessions/{sessionId}", session())).state;
    const on = {
      start: async (prompt) => {
        const body = { personaId, repository: REPOSITORY, model: MODEL, noPrebuild: true, prompt };
        const started = await post("/v1/sessions", undefined, body);
        sessionId = started.session.sessionId;
        return started.turn.turnId;
      },
      send: async (prompt) => (await post("/v1/sessions/{sessionId}/turns", session(), { prompt })).turnId,
      steer: (turnId, prompt) => post("/v1/turns/{turnId}/steers", { path: { turnId } }, { prompt }),
      stop: (cancelTurn) => post("/v1/sessions/{sessionId}/stop", { ...session(), query: { cancelTurn } }),
      shows: (turnId, text) =>
        waitFor(`the transcript line "${text}"`, TURN_SECONDS, async () => {
          if ((await linesOf(sessionId, turnId)).some((line) => says(JSON.parse(line.text), text))) return true;
          const turn = await turnOf(turnId);
          if (turn.state === "Failed")
            fail(`the turn failed before the line "${text}": ${turn.reason}: ${turn.detail}`);
          throw new Error(`the turn reads ${turn.state}`);
        }),
      ended: (turnId) =>
        waitFor("the end of the turn", TURN_SECONDS, async () => {
          const turn = await turnOf(turnId);
          if (turn.state === "Completed" || turn.state === "Failed") return true;
          throw new Error(`the turn reads ${turn.state}`);
        }),
      stored: (turnId) =>
        waitFor("the stored snapshot of the turn", TURN_SECONDS, async () =>
          (await every("/v1/sessions/{sessionId}/snapshots", {}, { sessionId })).some(
            (snapshot) => snapshot.turnId === turnId && snapshot.outcome.state === "Stored",
          ),
        ),
      restart: async () => {
        await stopEcho();
        await startEcho(endpoint);
      },
      deploy: async () => {
        const from = logged(ECHO_LOG).length;
        await runDeploy();
        await connected(endpoint, from, RECONNECT_SECONDS, "the deploy dropping the echo's line and the echo's return");
      },
      record: async () => {
        const turns = await every("/v1/sessions/{sessionId}/turns", { order: "CreatedAscending" }, { sessionId });
        for (const { turnId } of turns) await on.ended(turnId);
        if (!["Stopping", "Stopped", "Failed"].includes(await state())) await on.stop(false);
        const rested = await waitFor("the session stopping", TURN_SECONDS, async () => {
          const now = await state();
          if (now === "Stopped" || now === "Failed") return now;
          throw new Error(`the session reads ${now}`);
        });
        const records = [];
        for (const { turnId } of turns) {
          const turn = await turnOf(turnId);
          const steers = await every("/v1/turns/{turnId}/steers", { order: "CreatedAscending" }, { turnId });
          const lines = await linesOf(sessionId, turnId);
          records.push({
            state: turn.state,
            reason: turn.reason,
            detail: turn.detail && scrub(turn.detail, [old, next]),
            lines: lines.map(({ lineSeq, text }) => `${lineSeq} ${scrub(text, [old, next])}`),
            steers: steers.map((steer) => `${steer.prompt}: ${steer.state}`),
          });
        }
        return { session: rested, turns: records };
      },
    };
    return on;
  };

  const turns = TURNS.map((turn, index) => ({ ...turn, step: `${index + 1}. ${turn.name}` }));
  const run = turns.filter(({ deploys }) => !deploys || deploy);
  const leftOut = turns.filter((turn) => !run.includes(turn)).map(({ step }) => step);

  const runTurns = async (endpoint, personaId) => {
    const results = [];
    for (const { step, ends, run: drive } of run) {
      const started = Date.now();
      const on = sessionAt(endpoint, personaId);
      const result = await drive(on)
        .then(on.record)
        .catch((error) => fail(`at ${endpoint}, turn ${step}: ${error.message}`));
      const seen = result.turns.map(({ state, reason }) => (reason === undefined ? state : `${state} ${reason}`));
      const delivered = result.turns.every(({ steers }) => steers.every((steer) => steer.endsWith(": Delivered")));
      if (seen.join() !== ends.join() || !delivered)
        fail(
          `at ${endpoint}, turn ${step}: expected ${ends.join(", ")} with every steer Delivered, and got\n${JSON.stringify(result, null, 2)}`,
        );
      results.push({ turn: step, ...result });
      console.log(`  ${step}: ${seen.join(", ")} (${Math.round((Date.now() - started) / 1000)} s)`);
    }
    return `${JSON.stringify(results, null, 2)}\n`;
  };

  const difference = (one, other) =>
    spawnSync("git", ["diff", "--no-index", "--no-color", one, other], { encoding: "utf8", timeout: 30_000 }).stdout;

  const prove = async () => {
    await sameRelease();
    await enterTenant();
    const personaId = await createPersona();
    await enrol();
    const passes = [
      { file: join(STATE, "1-old.json"), endpoint: old },
      { file: join(STATE, "2-new.json"), endpoint: next },
      { file: join(STATE, "3-old.json"), endpoint: old },
    ];
    const results = [];
    for (const { file, endpoint } of passes) {
      console.log(endpoint);
      await refuseOtherHosts();
      await startEcho(endpoint);
      const result = await runTurns(endpoint, personaId);
      writeFileSync(file, result);
      results.push(result);
      await stopEcho();
    }
    const [first, second, third] = results;
    if (first !== third)
      fail(
        `the old address gave two different results, so this run says nothing about the new one:\n${difference(passes[0].file, passes[2].file)}`,
      );
    if (first !== second) fail(`the new address behaves differently:\n${difference(passes[0].file, passes[1].file)}`);
  };

  const outcomeOf = (work) =>
    work.then(
      () => undefined,
      (error) => error,
    );
  const failure = await outcomeOf(prove());
  interrupted = undefined;
  if (failure !== undefined) {
    console.error(`proof:echo: FAILED: ${failure instanceof Failed ? failure.message : failure.stack}`);
    if (echo !== undefined) console.error(`The echo's last lines, from ${ECHO_LOG}:\n${tail(ECHO_LOG)}`);
  }
  echo?.kill("SIGKILL");
  const unclean = await outcomeOf(
    (ownsTenant ? clear() : Promise.resolve()).then(() => device && remove(api, "Device", device.deviceId)),
  );
  if (unclean !== undefined)
    console.error(`proof:echo: cleaning up failed, and the next run cleans up first: ${unclean.message}`);
  if (failure === undefined) {
    if (leftOut.length > 0) console.log(`Left out, because --deploy was not passed: ${leftOut.join("; ")}`);
    console.log(
      `No difference: ${run.length} of ${turns.length} turns went the same at ${old}, ${next} and ${old} again.`,
    );
  }
  process.exit(failure === undefined && unclean === undefined ? 0 : 1);
};

if (process.argv[1] === fileURLToPath(import.meta.url))
  await main().catch((error) => {
    console.error(`proof:echo: FAILED: ${error instanceof Failed ? error.message : error.stack}`);
    process.exit(1);
  });
