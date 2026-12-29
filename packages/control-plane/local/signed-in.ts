import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import type { TenantLimitsSchema } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import type { z } from "zod";
import { sha256Hex } from "../src/crypto.ts";
import { convertManifest } from "../src/github.ts";
import { storeApp } from "../src/github-store.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { CURRENT_RELEASE_KEY } from "../src/releases.ts";
import type { TenantRequest, TenantResponse } from "../src/tenant-api.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { mintTurnToken, TURN_TOKEN_SIGNING_PURPOSE } from "../src/turn-token.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { localRelease } from "./release.ts";
import { supervisorApiAt } from "./supervisor-api.ts";

type LocalTenant = {
  ring(): Promise<void>;
  started(): Promise<number>;
  endNext(by: "Reset" | "Fault"): Promise<void>;
  runOlderCode(): Promise<void>;
  runDeployedCode(): Promise<void>;
  handle(request: TenantRequest): Promise<TenantResponse>;
};
type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown>; first(): Promise<Record<string, unknown> | null> } };
  HOST: { getByName(name: string): { pass(ms: number): Promise<number> } };
  TENANT: { getByName(name: string): LocalTenant };
  RELEASES: { put(key: string, value: string): Promise<unknown> };
};
export type SignedIn = { device: string; session: string; access: string };
export type Point = { metric: string; dimensions: Record<string, string>; index: string };
export type Limits = z.infer<typeof TenantLimitsSchema>;

export const MINUTE = 60_000;
export const DAY = 86_400_000;
export const NEVER = 99_999_999_999_999;
export const NONE = "00000000-0000-4000-8000-000000000000";
export const OPERATOR = "operator";
export const INSTALLATION = 2001;
export const SECRETS_KEK = randomBytes(32).toString("base64");

export const rate = (perMinute: number, burst = perMinute) => ({ perMinute, burst });
export const limit = (soft: number, hard: number) => ({ soft: rate(soft), hard: rate(hard) });

export const refusal = async (response: Response): Promise<{ status: number; code: string; detail: string }> => {
  const { code, detail } = (await response.json()) as { code: string; detail: string };
  return { status: response.status, code, detail };
};

const root = fileURLToPath(new URL("..", import.meta.url));

const listenRecorder = async (points: Point[]): Promise<string> => {
  const server = createServer(async (incoming, outgoing) => {
    const { indexes, blobs } = JSON.parse(await text(incoming));
    points.push({ index: indexes[0], metric: blobs[0], dimensions: JSON.parse(blobs[1]) });
    outgoing.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  server.on("connection", (socket) => socket.unref());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

type Budgets = Partial<Record<string, number>>;

const withBudgets = <C extends { ratelimits: { name: string; simple: object }[] }>(
  config: C,
  budget: number,
  others: Budgets,
): C => ({
  ...config,
  ratelimits: config.ratelimits.map((limited) => ({
    ...limited,
    simple: { ...limited.simple, limit: others[limited.name] ?? budget },
  })),
});

export const openWorker = async (budget: number, vars: Record<string, unknown> = {}, others: Budgets = {}) => {
  const config = unstable_readConfig({ config: `${root}/wrangler.jsonc` });
  const gitHub = await listenGitHubStub();
  const points: Point[] = [];
  const harness = createTestHarness({
    root,
    workers: [
      {
        config: {
          ...withBudgets(config, budget, others),
          main: "local/clocked-worker.ts",
          triggers: { crons: [] },
          analytics_engine_datasets: [],
          services: [{ binding: "METRICS", service: "metrics-recorder" }],
          vars: {
            ...config.vars,
            DASHBOARD_ORIGIN: "http://dashboard.localhost",
            ISSUER_HOSTNAME: "issuer.localhost",
            GITHUB_API_ORIGIN: gitHub.origin,
            OPERATOR_TENANT_ID: OPERATOR,
            SECRETS_KEK,
            ...vars,
          },
        },
      },
      {
        config: {
          name: "metrics-recorder",
          main: "local/metrics-recorder.ts",
          compatibility_date: "2026-10-01",
          vars: { RECORDER_ORIGIN: await listenRecorder(points) },
        },
      },
      { config: withBudgets(supervisorApiAt("localhost").config, budget, others) },
    ],
  });
  const worker = harness.getWorker();
  const origin = (await harness.listen()).url.href;
  await worker.applyD1Migrations("DB");
  const env = (await worker.getEnv()) as LocalEnv;
  await env.RELEASES.put(CURRENT_RELEASE_KEY, JSON.stringify(localRelease()));

  const inTenant = async (tenantId: string, statement: string): Promise<Record<string, unknown>[]> =>
    (await (await worker.getDurableObjectStorage("TENANT", { name: tenantId })).exec(statement)) as Record<
      string,
      unknown
    >[];

  const runTurn = async (tenantId: string, id: string): Promise<string> => {
    const running = { ...emptySessionDetails, endpoint: origin, modelSource: "Call", boxRetention: "Off" };
    const details = JSON.stringify({ ...running, newestTurnId: id, openTurnIds: [id] });
    await inTenant(
      tenantId,
      `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
         model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
       VALUES ('${id}', 1, 'Running', 1, 'person-${tenantId}', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
         'model', 'host', 'box', 64, 1024, '${id}', 'Open', 1, 1, 1, '${details}')`,
    );
    await inTenant(
      tenantId,
      `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
       VALUES ('${id}', '${id}', 1, 'Running', 'Working', 1, 'host', 'box', 1, 1, 'prompt',
         '${JSON.stringify({ ...emptyTurnDetails, model: "model", modelSource: "Call" })}')`,
    );
    const key = await keyStoreOf({ SECRETS_KEK }).signingKey(TURN_TOKEN_SIGNING_PURPOSE);
    const claims = { tenantId, principalId: `person-${tenantId}`, sessionId: id, turnId: id, expiresAt: NEVER };
    return mintTurnToken(key, claims);
  };

  const signIn = async (tenantId: string, tier = "Configured"): Promise<SignedIn> => {
    const [device, access] = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
    const person = `person-${tenantId}`;
    for (const statement of [
      `INSERT INTO tenants (tenant_id, name, tier, created_at, updated_at) VALUES ('${tenantId}', 'named', '${tier}', 1, 1)`,
      `INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('${person}', '${person}@localhost', 1, 1)`,
      `INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('${tenantId}', '${person}', 'Owner', 1)`,
      `INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at)
       VALUES ('device-${tenantId}', '${await sha256Hex(device)}', '${tenantId}', '${person}', 'laptop', 1, 1)`,
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES ('${tenantId}', 'Claude', '[]', 1)`,
      `INSERT INTO oauth_tokens (token_sha256, grant_id, client_id, tenant_id, principal_id, kind, created_at, expires_at)
       VALUES ('${await sha256Hex(access)}', 'grant-${tenantId}', '${tenantId}', '${tenantId}', '${person}', 'access', 1, ${NEVER})`,
    ])
      await env.DB.prepare(statement).run();
    return { device, access, session: await runTurn(tenantId, "a") };
  };

  const request = (method: string, path: string, token: string, body?: object): Promise<Response> =>
    fetch(new URL(path, origin), {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const answered = (): { call: string; status: number }[] =>
    harness.getLogs().flatMap(({ message }) => {
      const { message: kind, ...line } = message.startsWith("{") ? JSON.parse(message) : { message };
      return kind === "RequestAnswered" ? [line] : [];
    });

  const setLimits = async (token: string, change: object): Promise<Limits> => {
    const response = await request("PUT", "/v1/limits", token, change);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body as Limits;
  };

  const connectGitHub = async (tenantId: string): Promise<void> => {
    const converted = await convertManifest(fetch, gitHub.origin, "code");
    if (!converted.ok) throw new Error("the GitHub stub converted no manifest");
    const keyStore = keyStoreOf({ SECRETS_KEK });
    await storeApp(env.DB as Parameters<typeof storeApp>[0], keyStore, converted.value, null, 1);
    await env.DB.prepare(
      `INSERT INTO github_installations (installation_id, tenant_id, account_login, account_type, status, created_at, updated_at)
       VALUES (${INSTALLATION}, '${tenantId}', 'local-user', 'User', 'Active', 1, 1)`,
    ).run();
  };

  return {
    harness,
    worker,
    db: env.DB,
    origin,
    supervisorApi: origin.replace(new URL(origin).hostname, "localhost"),
    points,
    webhookSecret: gitHub.webhookSecret,
    pass: (ms: number): Promise<number> => env.HOST.getByName("clock").pass(ms),
    ring: (tenantId: string): Promise<void> => env.TENANT.getByName(tenantId).ring(),
    tenant: (tenantId: string): LocalTenant => env.TENANT.getByName(tenantId),
    inTenant,
    runTurn,
    signIn,
    request,
    answered,
    setLimits,
    deleteCrew: (token: string): Promise<Response> => request("DELETE", `/v1/crews/${NONE}`, token),
    connectGitHub,
    readLimits: async (token: string): Promise<Limits> =>
      (await (await request("GET", "/v1/limits", token)).json()) as Limits,
  };
};

export const statusesOf = async (count: number, send: () => Promise<Response>): Promise<Record<number, number>> => {
  const statuses: Record<number, number> = {};
  for (const { status } of await Promise.all(Array.from({ length: count }, send)))
    statuses[status] = (statuses[status] ?? 0) + 1;
  return statuses;
};
