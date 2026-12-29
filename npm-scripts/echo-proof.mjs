#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createECDH, createPublicKey, randomBytes, verify } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import { BoxDiskLimit, BoxMemoryLimit } from "@tumpel/schemas";
import { derivedId } from "../packages/control-plane/src/id.ts";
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
const CODE_UPDATE_SECONDS = 300;
const RECEIVER_PORT = 8790;
const WEBHOOK_PATH = "/echo-proof-webhook";
const PUSH_PATH = "/echo-proof-push";
const CREW_TAG = "echo-proof-crew";
const WEBHOOK_REFUSALS = 3;

class Failed extends Error {}
const fail = (message) => {
  throw new Failed(message);
};

const die = (message) => {
  console.error(`proof:echo: ${message}`);
  process.exit(1);
};

const says = (value, text) =>
  value === text ||
  (typeof value === "object" && value !== null && Object.values(value).some((each) => says(each, text)));

const logged = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const tail = (path) => logged(path).trimEnd().split("\n").slice(-15).join("\n");

const settings = () => {
  const { values } = parseArgs({
    options: { deploy: { type: "string" }, receiver: { type: "string" } },
  });
  const { TUMPEL_PROOF_CLIENT_ID, TUMPEL_PROOF_CLIENT_SECRET, ...callerEnv } = process.env;
  const { TUMPEL_SUPERVISOR_API_URL: endpoint } = process.env;
  const controlPlane = process.env.TUMPEL_API_URL || process.env.TUMPEL_PROOF_ENDPOINT;
  const supervisor = process.env.TUMPEL_PROOF_SUPERVISOR;
  if (!controlPlane) die("TUMPEL_API_URL is unset; set it to the address of the control plane");
  if (!endpoint) die("TUMPEL_SUPERVISOR_API_URL is unset; set it to the address of the supervisor API");
  if (!TUMPEL_PROOF_CLIENT_ID || !TUMPEL_PROOF_CLIENT_SECRET)
    die("set TUMPEL_PROOF_CLIENT_ID and TUMPEL_PROOF_CLIENT_SECRET, or run this through npm run proof");
  if (!supervisor || !existsSync(supervisor))
    die("TUMPEL_PROOF_SUPERVISOR is not a file; set it to a tumpel-supervisor binary that knows run --echo");
  return {
    controlPlane: new URL(controlPlane).origin,
    endpoint: new URL(endpoint).origin,
    deploy: values.deploy,
    receiver: values.receiver && new URL(values.receiver).origin,
    supervisor: resolve(supervisor),
    clientId: TUMPEL_PROOF_CLIENT_ID,
    clientSecret: TUMPEL_PROOF_CLIENT_SECRET,
    repositoryToken: githubToken(die),
    callerEnv,
    echoEnv: {
      ...callerEnv,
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
    name: "wait, a deploy, a restart of the echo, the steer end",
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
  const { controlPlane, endpoint, deploy, receiver, supervisor, clientId, clientSecret, ...own } = settings();
  const { repositoryToken, callerEnv, echoEnv } = own;
  process.env.TUMPEL_API_URL = controlPlane;
  const { api: signedOut, must, signIn } = await import("@tumpel/control-plane-seed/client");
  const { Ledger, remove } = await import("@tumpel/control-plane-seed/run");
  const limited = { onRequest: ({ request }) => new Request(request, { signal: AbortSignal.timeout(REQUEST_MS) }) };
  signedOut.use(limited);
  mkdirSync(STATE, { recursive: true, mode: 0o700 });

  const interrupt = new AbortController();
  let interrupted = interrupt.signal;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.once(signal, () => interrupt.abort(new Failed(`stopped by ${signal}`)));

  const waitFor = async (what, seconds, probe) => {
    const deadline = Date.now() + seconds * 1000;
    let last;
    while (Date.now() < deadline) {
      interrupted?.throwIfAborted();
      const { value, seen } = await probe();
      if (value) return value;
      last = seen;
      await pause(1000);
    }
    return fail(`${what} did not happen within ${seconds} seconds${last === undefined ? "" : `; last seen: ${last}`}`);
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
      for (const { sessionId } of await every("/v1/sessions", { personaId, limit: 50 }))
        await remove(api, "Session", sessionId);
      await remove(api, "Persona", personaId);
    }
    for (const { secretSetId } of await named("/v1/secret-sets", PERSONA)) await remove(api, "SecretSet", secretSetId);
  };

  const enterTenant = async () => {
    const tenantId = await derivedId("tenant", clientId);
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
    const enrolled = spawnSync(supervisor, ["enrol", "--endpoint", endpoint, "--token-file", "-", "--name", HOST], {
      input: `${token}\n`,
      encoding: "utf8",
      env: echoEnv,
      timeout: 60_000,
    });
    if (enrolled.error) fail(`${supervisor} enrol did not run: ${enrolled.error.message}`);
    if (enrolled.status !== 0)
      fail(`enrolling at ${endpoint} ended with ${enrolled.status}: ${enrolled.stderr.trim().split("\n").at(-1)}`);
  };

  const connected = async (from) => {
    const hostId = ownHostId();
    const host = `connected to ${endpoint.replace(/^http/, "ws")}/v1/hosts/${hostId}/orders`;
    await waitFor(`the echo connecting to ${endpoint}`, CONNECT_SECONDS, async () => {
      if (echo.failed) fail(`${supervisor} did not start: ${echo.failed.message}`);
      if (echo.exitCode !== null || echo.signalCode !== null)
        fail(`the echo ended by itself with ${echo.exitCode ?? echo.signalCode}`);
      const log = logged(ECHO_LOG).slice(from);
      return { value: log.includes(host) };
    });
    const { usage } = await waitFor("the echo's host reading Online", CONNECT_SECONDS, async () => {
      const host = await get("/v1/hosts/{hostId}", { path: { hostId } });
      return { value: host.presence === "Online" && host, seen: `the host reads ${host.presence}` };
    });
    if (usage.memoryAvailableMib < HOST_PRESSURE_FLOOR_MIB || usage.memoryBudgetMib < BoxMemoryLimit.MinMib)
      fail(
        `the echo reports ${usage.memoryAvailableMib} MiB of free memory and a budget of ${usage.memoryBudgetMib} MiB, and the control plane places no turn under ${HOST_PRESSURE_FLOOR_MIB} and ${BoxMemoryLimit.MinMib}; use an echo that reports fixed memory, or a machine with more of it`,
      );
  };

  const startEcho = async () => {
    const from = logged(ECHO_LOG).length;
    const log = openSync(ECHO_LOG, "a", 0o600);
    const child = spawn(supervisor, ["run", "--echo"], { stdio: ["ignore", log, log], env: echoEnv });
    child.once("error", (error) => {
      child.failed = error;
    });
    closeSync(log);
    echo = child;
    await connected(from);
  };

  const stopEcho = async () => {
    echo.kill("SIGTERM");
    await waitFor("the echo stopping", 60, async () => ({ value: echo.exitCode !== null || echo.signalCode !== null }));
    if (echo.exitCode !== 0) fail(`the echo stopped with ${echo.exitCode ?? echo.signalCode}, not with 0`);
  };

  const runDeploy = async () => {
    const log = openSync(DEPLOY_LOG, "w", 0o600);
    const command = spawn(deploy, {
      shell: true,
      stdio: ["ignore", log, log],
      env: callerEnv,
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

  const sessionOf = (personaId) => {
    let sessionId;
    const session = () => ({ path: { sessionId } });
    const state = async () => (await get("/v1/sessions/{sessionId}", session())).state;
    const on = {
      id: () => sessionId,
      start: async (prompt, tags = []) => {
        const body = { personaId, repository: REPOSITORY, model: MODEL, noPrebuild: true, prompt, tags };
        const started = await post("/v1/sessions", undefined, body);
        sessionId = started.session.sessionId;
        return started.turn.turnId;
      },
      send: async (prompt) => (await post("/v1/sessions/{sessionId}/turns", session(), { prompt })).turnId,
      steer: (turnId, prompt) => post("/v1/turns/{turnId}/steers", { path: { turnId } }, { prompt }),
      stop: (cancelTurn) => post("/v1/sessions/{sessionId}/stop", { ...session(), query: { cancelTurn } }),
      shows: (turnId, text) =>
        waitFor(`the transcript line "${text}"`, TURN_SECONDS, async () => {
          if ((await linesOf(sessionId, turnId)).some((line) => says(JSON.parse(line.text), text)))
            return { value: true };
          const turn = await turnOf(turnId);
          if (turn.state === "Failed")
            fail(`the turn failed before the line "${text}": ${turn.reason}: ${turn.detail}`);
          return { seen: `the turn reads ${turn.state}` };
        }),
      ended: (turnId) =>
        waitFor("the end of the turn", TURN_SECONDS, async () => {
          const turn = await turnOf(turnId);
          return { value: turn.state === "Completed" || turn.state === "Failed", seen: `the turn reads ${turn.state}` };
        }),
      stored: (turnId) =>
        waitFor("the stored snapshot of the turn", TURN_SECONDS, async () => {
          const snapshots = await every("/v1/sessions/{sessionId}/snapshots", {}, { sessionId });
          return { value: snapshots.some((each) => each.turnId === turnId && each.outcome.state === "Stored") };
        }),
      restart: async () => {
        await stopEcho();
        await startEcho();
      },
      deploy: async () => {
        await runDeploy();
        await pause(CODE_UPDATE_SECONDS * 1000, undefined, { signal: interrupted }).catch(() =>
          interrupted.throwIfAborted(),
        );
        await on.restart();
      },
      record: async () => {
        const turns = await every("/v1/sessions/{sessionId}/turns", { order: "CreatedAscending" }, { sessionId });
        for (const { turnId } of turns) await on.ended(turnId);
        if (!["Stopping", "Stopped", "Failed"].includes(await state())) await on.stop(false);
        const rested = await waitFor("the session stopping", TURN_SECONDS, async () => {
          const now = await state();
          return { value: (now === "Stopped" || now === "Failed") && now, seen: `the session reads ${now}` };
        });
        const records = [];
        for (const { turnId } of turns) {
          const turn = await turnOf(turnId);
          const steers = await every("/v1/turns/{turnId}/steers", { order: "CreatedAscending" }, { turnId });
          records.push({
            state: turn.state,
            reason: turn.reason,
            detail: turn.detail,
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

  const runTurns = async (personaId) => {
    for (const { step, ends, run: drive } of run) {
      console.log(`  ${step}`);
      const started = Date.now();
      const on = sessionOf(personaId);
      await drive(on);
      const result = await on.record();
      const seen = result.turns.map(({ state, reason }) => (reason === undefined ? state : `${state} ${reason}`));
      const delivered = result.turns.every(({ steers }) => steers.every((steer) => steer.endsWith(": Delivered")));
      if (seen.join() !== ends.join() || !delivered)
        fail(
          `turn ${step}: expected ${ends.join(", ")} with every steer Delivered, and got\n${JSON.stringify(result, null, 2)}`,
        );
      console.log(`     ${seen.join(", ")} (${Math.round((Date.now() - started) / 1000)} s)`);
    }
  };

  const listen = async () => {
    const { TUMPEL_RECEIVER_CERT: cert, TUMPEL_RECEIVER_KEY: key } = process.env;
    const calls = [];
    const answer = async (incoming, outgoing) => {
      const { pathname } = new URL(incoming.url, receiver);
      calls.push({ pathname, headers: incoming.headers, body: await buffer(incoming), at: Date.now() });
      const event = incoming.headers["tumpel-event-id"];
      const tries = calls.filter(({ headers }) => headers["tumpel-event-id"] === event).length;
      outgoing.writeHead(pathname === WEBHOOK_PATH && tries <= WEBHOOK_REFUSALS ? 500 : 201).end();
    };
    const server = cert
      ? createSecureServer({ cert: readFileSync(cert), key: readFileSync(key) }, answer)
      : createServer(answer);
    await new Promise((settle, reject) => server.once("error", reject).listen(RECEIVER_PORT, "127.0.0.1", settle));
    return { to: (pathname) => calls.filter((call) => call.pathname === pathname), close: () => server.close() };
  };

  const runListeners = async (personaId) => {
    const calls = await listen();
    const listeners = new Ledger();
    try {
      must(
        await api.PATCH("/v1/personas/{personaId}", { params: { path: { personaId } }, body: { tumpelMcp: true } }),
        "PATCH /v1/personas/{personaId}",
      );
      const lead = sessionOf(personaId);
      await lead.ended(await lead.start("lead"));
      await post("/v1/subscriptions", undefined, {
        sessionId: lead.id(),
        prompt: "the crew is done",
        goal: "the crew is done",
        events: ["TurnCompleted"],
        crewTags: [CREW_TAG],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      const crew = sessionOf(personaId);
      const turnId = await crew.start("wait", [CREW_TAG]);
      await crew.shows(turnId, "wait");
      const { webhookEndpointId } = await post("/v1/webhook-endpoints", undefined, {
        url: `${receiver}${WEBHOOK_PATH}`,
        events: ["TurnCompleted"],
      });
      listeners.record("WebhookEndpoint", webhookEndpointId);
      const { pushSubscriptionId } = await post("/v1/push-subscriptions", undefined, {
        endpoint: `${receiver}${PUSH_PATH}`,
        events: ["SessionAtRest"],
        keys: {
          p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
          auth: randomBytes(16).toString("base64url"),
        },
      });
      listeners.record("PushSubscription", pushSubscriptionId);
      await crew.steer(turnId, "end");

      const woken = await waitFor("the wake of the session that listens", TURN_SECONDS, async () => {
        const query = { order: "CreatedAscending" };
        const [, wake] = await every("/v1/sessions/{sessionId}/turns", query, { sessionId: lead.id() });
        return { value: wake };
      });
      await lead.ended(woken.turnId);
      await waitFor("the push", TURN_SECONDS, async () => ({ value: calls.to(PUSH_PATH).length > 0 }));
      const ofCrew = () => calls.to(WEBHOOK_PATH).filter(({ body }) => JSON.parse(body).turnId === turnId);
      const posts = await waitFor("the webhook's last try", TURN_SECONDS, async () => {
        const seen = ofCrew();
        return { value: seen.length > WEBHOOK_REFUSALS && seen, seen: `${seen.length} requests` };
      });
      const { publicKey } = await get("/v1/webhook-signing-key");
      const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
      const signed = ({ body, headers }) =>
        verify(null, body, key, Buffer.from(headers["tumpel-signature"] ?? "", "base64url"));
      if (!posts.every(signed)) fail("the webhook got a request without a good signature");
      if (woken.createdAt > posts.at(-1).at) fail("the wake waited for the webhook");
      console.log(
        `     the wake and the push arrived, and the webhook took the event at try ${posts.length}, ${Math.round((posts.at(-1).at - posts[0].at) / 1000)} s after the first`,
      );
    } finally {
      calls.close();
      await listeners.clear(api);
    }
  };

  const prove = async () => {
    await enterTenant();
    const personaId = await createPersona();
    await enrol();
    console.log(endpoint);
    await startEcho();
    await runTurns(personaId);
    if (receiver) {
      console.log("a turn's end with a session, a webhook and a device that listen");
      await runListeners(personaId);
    }
    await stopEcho();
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
    if (!receiver) console.log("Left out, because --receiver was not passed: a webhook, a push and a wake");
    if (leftOut.length > 0) {
      console.log(`Left out, because --deploy was not passed: ${leftOut.join("; ")}`);
      console.log("Pass --deploy a command that deploys, and that ends with an error when it did not deploy");
    }
    console.log(`${run.length} of ${turns.length} turns went as expected at ${endpoint}.`);
  }
  process.exit(failure === undefined && unclean === undefined ? 0 : 1);
};

await main();
