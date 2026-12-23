import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type LimitsProfileSchema, TenantApiProtocol } from "@tumpel/schemas";
import { Webhook } from "standardwebhooks";
import type { z } from "zod";
import { TURN_TOKEN_PURPOSE, turnToken } from "../src/connector-oauth.ts";
import { seal } from "../src/envelope.ts";
import { keyStoreOf } from "../src/key-store.ts";
import {
  DAY,
  INSTALLATION,
  type Limits,
  MINUTE,
  NONE,
  OPERATOR,
  openWorker,
  SECRETS_KEK,
  statusesOf,
} from "./signed-in.ts";

type Profile = z.infer<typeof LimitsProfileSchema>;

const provider = { calls: 0, meanwhile: (): Promise<unknown> => Promise.resolve() };
const providerServer = createServer(async (_, outgoing) => {
  provider.calls += 1;
  await provider.meanwhile();
  const probabilities = { yes: 1, no: 0 };
  outgoing.setHeader("content-type", "application/json");
  outgoing.end(
    JSON.stringify({
      model: "model",
      answers: { ruling: { type: "choice", choice: "yes", confidence: 1, probabilities } },
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  );
});
await new Promise<void>((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
const providerOrigin = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}`;

const {
  harness,
  worker,
  db,
  origin,
  points,
  webhookSecret,
  pass,
  ring,
  inTenant,
  runTurn,
  signIn,
  request,
  connectGitHub,
  readLimits,
  tenant,
} = await openWorker(1_000_000, { SYSTEM_ONE_BASE: { TypeSafe: providerOrigin, OpenRouter: providerOrigin } });

const SECOND = 1_000;
const DELETE_CREW = "DELETE /v1/crews/{crewId}";
const deleteCrew = (token: string): Promise<Response> => request("DELETE", `/v1/crews/${NONE}`, token);
const rate = (perMinute: number, burst = perMinute) => ({ perMinute, burst });
const limit = (soft: number, hard: number) => ({ soft: rate(soft), hard: rate(hard) });

const setLimits = async (token: string, change: object): Promise<Limits> => {
  const response = await request("PUT", "/v1/limits", token, change);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body as Limits;
};

const setDeployment = async (token: string, change: object): Promise<void> => {
  const response = await request("PATCH", "/v1/deployment-limits", token, change);
  assert.equal(response.status, 200, await response.text());
};

const readDeployment = async (token: string): Promise<{ configured: Profile; ceiling: Profile; free: Profile }> =>
  (await (await request("GET", "/v1/deployment-limits", token)).json()) as {
    configured: Profile;
    ceiling: Profile;
    free: Profile;
  };

const refusal = async (response: Response): Promise<{ status: number; code: string; detail: string }> => {
  const { code, detail } = (await response.json()) as { code: string; detail: string };
  return { status: response.status, code, detail };
};

const boxCall = async (tenantId: string, path: string, holder: string): Promise<Response> => {
  const key = await keyStoreOf({ SECRETS_KEK }).signingKey(TURN_TOKEN_PURPOSE);
  return fetch(new URL(`/v1/turns/a/${path}`, origin), {
    method: "POST",
    headers: { authorization: `Bearer ${await turnToken(key, tenantId, "a", holder)}` },
  });
};

const answered = (): { call: string; status: number }[] =>
  harness.getLogs().flatMap(({ message }) => {
    const { message: kind, ...line } = message.startsWith("{") ? JSON.parse(message) : { message };
    return kind === "RequestAnswered" ? [line] : [];
  });

const operator = await signIn(OPERATOR);

after(async () => {
  providerServer.close();
  await harness.close();
});

test("a session bursts to its soft and hard limit and gets quiet, while another client keeps writing", async () => {
  const tenantId = "table";
  const { device, access, session } = await signIn(tenantId);
  await setLimits(device, { writes: { soft: rate(20, 40), hard: rate(40, 70) } });
  const signals = async () => (await readLimits(device)).signals;
  const start = await pass(0);

  await statusesOf(29, () => request("DELETE", `/v1/arbiters/${NONE}`, session));
  await statusesOf(11, () => deleteCrew(session));
  assert.deepEqual(await signals(), []);
  assert.deepEqual(await statusesOf(30, () => deleteCrew(session)), { 404: 30 });
  const refused = await fetch(new URL(`/v1/crews/${NONE}`, origin), {
    method: "DELETE",
    headers: { authorization: `Bearer ${session}`, origin: "http://dashboard.localhost" },
  });
  assert.equal(refused.headers.get("retry-after"), "2");
  assert.match(refused.headers.get("access-control-expose-headers") ?? "", /retry-after/);
  assert.deepEqual(await refusal(refused), {
    status: 429,
    code: "RateLimited",
    detail:
      "Session a passed its hard limit of 70 writes at once and 40 a minute. Nothing of this request was written. Send it again after 2 seconds",
  });
  assert.equal((await deleteCrew(access)).status, 404);
  const first = {
    event: "SoftLimitPassed",
    eventId: 1,
    tenantId,
    createdAt: start,
    sessionId: "a",
    limit: "Writes",
    scope: "Client",
    softPerMinute: 20,
    softBurst: 40,
    used: 41,
    since: start,
    most: {
      client: { kind: "Session", sessionId: "a" },
      used: 41,
      calls: [
        { call: "DELETE /v1/arbiters/{arbiterId}", used: 29 },
        { call: DELETE_CREW, used: 12 },
      ],
    },
  };
  assert.deepEqual(await signals(), [first]);

  await pass(2 * SECOND);
  assert.equal((await deleteCrew(session)).status, 404);
  for (let minute = 1; minute <= 3; minute += 1) {
    await pass(MINUTE);
    assert.deepEqual(await statusesOf(30, () => deleteCrew(session)), { 404: 30 });
  }
  assert.deepEqual(await signals(), [first]);

  await pass(2 * MINUTE);
  const again = await pass(0);
  await statusesOf(41, () => deleteCrew(session));
  const calls = [{ call: DELETE_CREW, used: 41 }];
  const second = { ...first, eventId: 2, createdAt: again, since: again, most: { ...first.most, calls } };
  assert.deepEqual(await signals(), [second, first]);
});

test("an Owner's limit and a deployment's default take effect without a restart, and the old shape sets hard values", async () => {
  const { device } = await signIn("owned");
  const before = await readLimits(device);
  assert.equal(before.source, "Configured");
  assert.equal(before.own, undefined);

  const own = { writes: limit(1, 2) };
  const set = await setLimits(device, own);
  assert.deepEqual([set.source, set.own, set.limits?.writes], ["Custom", own, own.writes]);
  assert.deepEqual(set.limits?.reads, before.limits?.reads);
  await pass(MINUTE);
  assert.deepEqual(await statusesOf(3, () => deleteCrew(device)), { 404: 2, 429: 1 });

  const usage = before.profile.usage.map((budget) => ({ ...budget, limit: budget.limit - 1 }));
  await pass(MINUTE);
  const old = await setLimits(device, { writesPerMinute: 100, hostFramesPerMinute: 50, usage });
  assert.deepEqual(old.profile, { writesPerMinute: 100, hostFramesPerMinute: 50, usage });
  assert.deepEqual(old.limits?.writes, { soft: rate(1), hard: rate(100) });
  assert.deepEqual(old.limits?.hostFrames, { soft: rate(50), hard: rate(50) });
  assert.deepEqual((await setLimits(device, { reset: true })).limits, before.limits);

  const { configured } = await readDeployment(operator.device);
  await setDeployment(operator.device, { configured: { writes: limit(1, 3) } });
  assert.deepEqual((await readLimits(device)).limits?.writes, configured.writes);
  await pass(MINUTE);
  assert.deepEqual((await readLimits(device)).limits?.writes, limit(1, 3));
  assert.deepEqual(await statusesOf(4, () => deleteCrew(device)), { 404: 3, 429: 1 });
  await pass(MINUTE);
  await setDeployment(operator.device, { configured: { writes: configured.writes } });
});

test("a limit past the ceiling, a soft value past its hard one and a misspelled name are refused and store nothing", async () => {
  const { device } = await signIn("refused");
  const { configured, ceiling } = await readDeployment(device);
  const over = { soft: ceiling.reads.soft, hard: { ...ceiling.reads.hard, burst: ceiling.reads.hard.burst + 1 } };
  const wrong: [object, RegExp][] = [
    [{ reads: over }, /past the ceiling of this deployment: reads\.hard\.burst 1201 is over 1200/],
    [{ reads: { soft: rate(9), hard: rate(8) } }, /reads\.soft\.perMinute 9 is over its hard value 8/],
    [{ wakeTriggersPerTenant: { soft: 9, hard: 8 } }, /wakeTriggersPerTenant\.soft 9 is over its hard value 8/],
    [{ usage: configured.usage.slice(1) }, /usage needs RowsWritten per hour/],
    [{ usage: [...configured.usage, ...configured.usage.slice(1)] }, /usage names RowsRead per hour more than once/],
    [{ write: limit(1, 2) }, /limits\.set/],
    [{}, /limits\.set/],
  ];
  for (const [change, detail] of wrong) {
    const refused = await refusal(await request("PUT", "/v1/limits", device, change));
    assert.deepEqual([refused.status, refused.code], [400, "InvalidRequest"], JSON.stringify(change));
    assert.match(refused.detail, detail);
  }
  assert.equal((await readLimits(device)).own, undefined);
  const past = { configured: { reads: over } };
  assert.equal((await request("PATCH", "/v1/deployment-limits", operator.device, past)).status, 400);
  assert.deepEqual(await readDeployment(device), await readDeployment(operator.device));
  assert.deepEqual((await readDeployment(device)).configured, configured);
});

test("two changes at once both stay, and a ceiling that drops and rises again leaves the Owner's own values", async () => {
  const { device, access } = await signIn("merged");
  const [writes, reads] = [limit(50, 100), limit(60, 110)];
  await Promise.all([setLimits(device, { writes }), setLimits(access, { reads })]);
  const own = { writes, reads };
  assert.deepEqual((await readLimits(device)).own, own);

  const { ceiling } = await readDeployment(device);
  await setDeployment(operator.device, { ceiling: { writes: limit(10, 40) } });
  await pass(MINUTE);
  const lowered = await readLimits(device);
  assert.deepEqual([lowered.own, lowered.limits?.writes], [own, limit(10, 40)]);
  await setDeployment(operator.device, { ceiling: { writes: ceiling.writes } });
  await pass(MINUTE);
  const raised = await readLimits(device);
  assert.deepEqual([raised.own, raised.limits?.writes], [own, writes]);
});

test("a Free tenant runs up to the Free preset, also above the ceiling, and no further", async () => {
  const { device } = await signIn("free", "Free");
  const { free } = await readDeployment(device);
  const above = limit(300, 900);
  await setDeployment(operator.device, { free: { writes: above } });
  await pass(MINUTE);
  const read = await readLimits(device);
  assert.deepEqual([read.source, read.limits?.writes], ["Free", above]);
  assert.deepEqual((await setLimits(device, { writes: limit(300, 800) })).limits?.writes, limit(300, 800));
  const refused = await refusal(await request("PUT", "/v1/limits", device, { writes: limit(300, 901) }));
  assert.deepEqual([refused.status, refused.code], [403, "AboveFreeTier"]);
  await setDeployment(operator.device, { free: { writes: free.writes } });
});

test("only an Owner signed in to the operator's tenant changes the limits of the deployment", async () => {
  const { device } = await signIn("stranger");
  const change = { configured: { writes: limit(1, 2) } };
  const patchAs = async (token: string) =>
    (await refusal(await request("PATCH", "/v1/deployment-limits", token, change))).code;
  assert.equal(await patchAs(device), "OperatorRequired");
  assert.equal(await patchAs(operator.session), "Forbidden");
  const isOperator = async (token: string) =>
    ((await (await request("GET", "/v1/whoami", token)).json()) as { operator: boolean }).operator;
  assert.deepEqual(
    [await isOperator(operator.device), await isOperator(operator.session), await isOperator(device)],
    [true, false, false],
  );
});

test("a refused ruling asks no provider, an admitted one is stored past a spent budget, and the API raises that budget", async () => {
  const { device, session } = await signIn("arbiter");
  const secrets = [{ kind: "ApiKey", name: "KEY", provider: "TypeSafe", value: "key" }];
  const set = (await (await request("POST", "/v1/secret-sets", device, { name: "s", secrets })).json()) as {
    secretSetId: string;
  };
  const arbiter = { name: "a", provider: "TypeSafe", model: "model", secretSetId: set.secretSetId };
  const { arbiterId } = (await (await request("POST", "/v1/arbiters", device, arbiter)).json()) as {
    arbiterId: string;
  };
  const choices = [
    { key: "yes", description: "yes" },
    { key: "no", description: "no" },
  ];
  const rule = () =>
    request("POST", `/v1/arbiters/${arbiterId}/rulings`, session, { question: "?", state: "s", choices });
  const { usage } = (await readDeployment(device)).ceiling;
  const spent = usage.map((budget) => ({ ...budget, soft: 1, hard: 1 }));

  provider.meanwhile = () => setLimits(device, { usage: spent });
  const ruled = await rule();
  assert.equal(ruled.status, 200, await ruled.clone().text());
  const { rulingId } = (await ruled.json()) as { rulingId: string };
  assert.equal(provider.calls, 1);
  assert.equal((await refusal(await rule())).code, "UsageLimitReached");
  assert.equal((await request("GET", `/v1/rulings/${rulingId}`, device)).status, 429);

  await setLimits(device, { usage, writes: limit(1, 1) });
  assert.equal((await request("GET", `/v1/rulings/${rulingId}`, device)).status, 200);
  assert.equal((await rule()).status, 200);
  assert.equal((await refusal(await rule())).code, "RateLimited");
  assert.equal(provider.calls, 2);
});

test("a refused limits change stores nothing", async () => {
  const { device, access } = await signIn("stuck");
  const { own } = await setLimits(device, { writes: limit(1, 1) });
  await setLimits(access, { writes: limit(1, 1) });
  assert.equal((await request("PUT", "/v1/limits", access, { reset: true })).status, 429);
  assert.deepEqual((await readLimits(device)).own, own);
});

test("the calls of a box count as reads of its session", async () => {
  const tenantId = "box";
  const { device } = await signIn(tenantId);
  await setLimits(device, { reads: limit(1, 2), writes: limit(1, 1) });
  await inTenant(
    tenantId,
    `INSERT INTO personas (persona_id, tenant_id, name, harness, tumpel_mcp, box_memory_mib, box_disk_mib, created_at, updated_at)
     VALUES ('persona', '${tenantId}', 'persona', 'ClaudeCode', 1, 4096, 20480, 1, 1)`,
  );
  const tokenCall = await boxCall(tenantId, "connectors/tumpel/token", "tumpel");
  assert.equal(tokenCall.status, 200, await tokenCall.text());
  assert.equal((await boxCall(tenantId, "connectors/tumpel/token", "tumpel")).status, 200);
  assert.equal((await boxCall(tenantId, "connectors/tumpel/token", "tumpel")).status, 429);
  const [signal] = (await readLimits(device)).signals ?? [];
  assert.ok(signal?.event === "SoftLimitPassed");
  assert.deepEqual(
    [signal.sessionId, signal.limit, signal.most?.calls],
    ["a", "Reads", [{ call: "POST /v1/turns/{turnId}/connectors/{connectorId}/token", used: 2 }]],
  );
});

test("ten refused writes of a turn store one wake, and counting a request writes no row", async () => {
  const tenantId = "wakes";
  const { device, session } = await signIn(tenantId);
  await setLimits(device, { writes: limit(1, 1) });
  const now = await pass(0);
  assert.equal((await deleteCrew(session)).status, 404);
  const rowsWritten = async () => (await inTenant(tenantId, "SELECT total_changes() AS rows"))[0]?.rows as number;
  const before = await rowsWritten();
  assert.equal((await deleteCrew(session)).status, 429);
  const refusedOnce = await rowsWritten();
  assert.ok(refusedOnce > before);
  assert.deepEqual(await statusesOf(9, () => deleteCrew(session)), { 429: 9 });
  assert.deepEqual(await statusesOf(5, () => request("GET", "/v1/crews", session)), { 200: 5 });
  assert.equal(await rowsWritten(), refusedOnce);
  const [row] = await inTenant(tenantId, "SELECT details ->> '$.rateLimitWakes' AS wakes FROM session_records");
  const refusedAt = new Date(now).toISOString();
  const wakeAt = new Date(now + MINUTE).toISOString();
  assert.deepEqual(JSON.parse(String(row?.wakes)), [{ wakeAt, action: DELETE_CREW, refusedAt, attempts: 0 }]);
});

test("a turn whose writes are refused while they fit again within a second is woken once a minute", async () => {
  const tenantId = "looping";
  const { device, session } = await signIn(tenantId);
  await setLimits(device, { writes: { soft: rate(1), hard: rate(200, 1) } });
  const refuse = async () => assert.deepEqual(await statusesOf(2, () => deleteCrew(session)), { 404: 1, 429: 1 });
  const wakes = async (): Promise<unknown> => {
    await ring(tenantId);
    return (await inTenant(tenantId, "SELECT count(*) AS turns FROM turn_records WHERE turn_id <> 'a'"))[0]?.turns;
  };
  await refuse();
  await pass(SECOND);
  assert.equal(await wakes(), 0);
  await refuse();
  await pass(MINUTE - SECOND);
  assert.equal(await wakes(), 1);
  await refuse();
  await pass(MINUTE - SECOND);
  assert.equal(await wakes(), 1);
  await pass(SECOND);
  assert.equal(await wakes(), 2);
});

test("a tenant that cannot read its limits keeps them and reads them again a minute later", async () => {
  const { device } = await signIn("unread");
  await setLimits(device, { reads: limit(5, 50) });
  const hardReads = async () => (await readLimits(device)).limits?.reads.hard.perMinute;
  await db.prepare("ALTER TABLE deployment_limits RENAME TO unreadable").run();
  await pass(MINUTE);
  assert.equal(await hardReads(), 50);
  await db.prepare("ALTER TABLE unreadable RENAME TO deployment_limits").run();
  await db
    .prepare(
      "UPDATE tenant_limit_overrides SET overrides = json_set(overrides, '$.reads.hard.perMinute', 40) WHERE tenant_id = 'unread'",
    )
    .run();
  assert.equal(await hardReads(), 50);
  await pass(MINUTE);
  assert.equal(await hardReads(), 40);
});

test("a busy webhook source is refused while a session still writes, and a wrong signature takes nothing from it", async () => {
  const tenantId = "hooks";
  const { device, session } = await signIn(tenantId);
  await connectGitHub(tenantId);
  await setLimits(device, { webhookDeliveries: limit(2, 3) });
  const body = JSON.stringify({
    ref: "refs/heads/main",
    installation: { id: INSTALLATION },
    repository: { html_url: "https://github.com/local-user/sandbox" },
  });
  const deliver = (signature: string) =>
    fetch(new URL("/github/webhook", origin), {
      method: "POST",
      headers: { "x-github-event": "status", "x-github-delivery": "d", "x-hub-signature-256": `sha256=${signature}` },
      body,
    });
  const signature = createHmac("sha256", webhookSecret).update(body).digest("hex");
  assert.deepEqual(await statusesOf(5, () => deliver("0".repeat(64))), { 403: 5 });
  assert.deepEqual(await statusesOf(4, () => deliver(signature)), { 204: 3, 429: 1 });
  assert.equal((await deleteCrew(session)).status, 404);
  const [signal] = (await readLimits(device)).signals ?? [];
  assert.ok(signal?.event === "SoftLimitPassed");
  const source = `GitHub installation ${INSTALLATION}`;
  assert.deepEqual(signal.most, { client: { kind: "Webhook", source }, used: 3, calls: [{ call: "status", used: 3 }] });
  assert.deepEqual(
    points.filter(({ metric, index }) => metric === "controlplane.rate.refused" && index.endsWith(`:${tenantId}`)),
    [
      {
        metric: "controlplane.rate.refused",
        index: `control-plane:${tenantId}`,
        dimensions: { clientKind: "Webhook", limit: "WebhookDeliveries" },
      },
    ],
  );
});

test("a tenant past its lowered limit on wake-up triggers renews a list, refuses a longer one and still takes a schedule", async () => {
  const tenantId = "waking";
  const { device } = await signIn(tenantId);
  const [mine, others] = ["00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"];
  const [session, other] = [await runTurn(tenantId, mine), await runTurn(tenantId, others)];
  const secrets = [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-key" }];
  const { secretSetId } = (await (await request("POST", "/v1/secret-sets", device, { name: "s", secrets })).json()) as {
    secretSetId: string;
  };
  const persona = { name: "p", harness: "ClaudeCode", connectorIds: [], secretSetId };
  const { personaId } = (await (await request("POST", "/v1/personas", device, persona)).json()) as {
    personaId: string;
  };
  await inTenant(tenantId, `UPDATE session_records SET persona_id = '${personaId}'`);
  const status = { kind: "GitHub", event: "status", conditions: [] };
  const setWakes = (sessionId: string, token: string, prompts: string[]) =>
    request("PUT", `/v1/sessions/${sessionId}/wake-triggers/pr-1`, token, {
      triggers: prompts.map((prompt) => ({ source: status, prompt })),
    });
  assert.equal((await setWakes(others, other, ["1", "2", "3"])).status, 200);
  assert.equal((await setWakes(mine, session, ["1", "2"])).status, 200);
  await setLimits(device, {
    wakeTriggersPerSession: { soft: 3, hard: 3 },
    wakeTriggersPerTenant: { soft: 2, hard: 2 },
  });

  assert.deepEqual(await refusal(await setWakes(mine, session, ["1", "2", "3", "4"])), {
    status: 409,
    code: "TriggerLimitReached",
    detail:
      "your tenant may have at most 2 wake-up triggers and holds 3 without the ones this list replaces, so there is room for 0 and the list has 4. Trigger 1 of the list is the first that does not fit. Nothing changed for pr-1, so this list wakes nobody",
  });
  assert.equal((await setWakes(mine, session, ["3", "4"])).status, 200);

  const create = (name: string, source: object) =>
    request("POST", "/v1/triggers", session, { name, source, personaId, sessionId: mine, prompt: "Look" });
  assert.deepEqual(await refusal(await create("review", status)), {
    status: 409,
    code: "TriggerLimitReached",
    detail: `your tenant may have at most 2 wake-up triggers and holds 5, so there is no room for one more. review was not created, so it never wakes session ${mine}`,
  });
  const at = new Date((await pass(0)) + DAY).toISOString();
  const scheduled = await create("later", { kind: "Schedule", when: { kind: "At", at } });
  assert.equal(scheduled.status, 200, await scheduled.text());

  const past = await refusal(
    await request("PUT", "/v1/limits", device, { wakeTriggersPerTenant: { soft: 2, hard: 291 } }),
  );
  assert.deepEqual([past.status, past.code], [400, "InvalidRequest"]);
  assert.match(past.detail, /past the ceiling of this deployment: wakeTriggersPerTenant\.hard 291 is over 290/);
  assert.deepEqual(
    points
      .filter(({ metric, index }) => metric === "controlplane.rate.refused" && index.endsWith(`:${tenantId}`))
      .map(({ dimensions }) => dimensions),
    Array.from({ length: 2 }, () => ({ clientKind: "Session", limit: "WakeTriggersPerTenant" })),
  );
});

test("a call of the Worker of the release before is served and counts for no client", async () => {
  const tenantId = "older";
  const { device } = await signIn(tenantId);
  await setLimits(device, { writes: limit(1, 1) });
  const { TENANT } = (await worker.getEnv()) as {
    TENANT: { getByName(name: string): { handleForTenant(...input: unknown[]): Promise<object> } };
  };
  const by = { client: { kind: "Device", deviceId: "d", name: "laptop" }, call: DELETE_CREW };
  const input = { tenantId, crewId: NONE };
  for (let call = 0; call < 3; call += 1) {
    const served = await TENANT.getByName(tenantId).handleForTenant(
      { tenantApiVersion: 108, operation: "deleteCrew", input },
      1,
      null,
      by,
      1,
    );
    assert.ok("result" in served, JSON.stringify(served));
  }
  assert.deepEqual((await readLimits(device)).signals, []);
});

test("a signal and the request log name a device and an MCP sign-in, and a connector's delivery counts once it is verified", async (t) => {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const { device, access } = await signIn(tenantId);
  await setLimits(device, { webhookDeliveries: limit(3, 4), writes: limit(1, 2) });
  const secret = `whsec_${randomBytes(24).toString("base64")}`;
  const source = createServer((_, outgoing) => outgoing.end(JSON.stringify({ events: [] })));
  t.after(() => source.close());
  await new Promise<void>((resolve) => source.listen(0, "127.0.0.1", resolve));
  const { port } = source.address() as AddressInfo;
  const [key] = await inTenant(tenantId, "SELECT wrapped FROM data_keys");
  const dataKey = await keyStoreOf({ SECRETS_KEK }).unwrap(String(key?.wrapped));
  const token = await seal(dataKey, "token", `connector/${NONE}/credential`);
  for (const statement of [
    `INSERT INTO connector_names VALUES ('${NONE}', 'recall', 1, 1)`,
    `INSERT INTO static_connectors VALUES ('${NONE}', 'http://127.0.0.1:${port}/mcp')`,
    `INSERT INTO static_connector_tokens VALUES ('${NONE}', '${token}', 1)`,
    `INSERT INTO recall_webhooks VALUES ('${NONE}', 'http://127.0.0.1:${port}', 'account', 'hook', '${secret}', 0)`,
  ])
    await inTenant(tenantId, statement);
  const since = await pass(MINUTE);
  const deliver = (signature: string): Promise<Response> =>
    fetch(new URL(`/v1/recall/webhook/${tenantId}/${NONE}`, origin), {
      method: "POST",
      headers: {
        "webhook-id": "delivery",
        "webhook-timestamp": String(Math.floor(since / 1000)),
        "webhook-signature": signature,
      },
      body: "{}",
    });
  const deleteOverMcp = async (): Promise<void> => {
    const params = { name: "tumpel_crew_delete", arguments: { crewId: NONE } };
    await request("POST", "/mcp", access, { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  };
  const signature = new Webhook(secret).sign("delivery", new Date(since), "{}");
  assert.deepEqual(await statusesOf(5, () => deliver("v1,none")), { 401: 5 });
  assert.deepEqual(await statusesOf(3, () => deliver(signature)), { 204: 3 });
  assert.deepEqual((await readLimits(device)).signals, []);

  harness.clearLogs();
  const delivery = await deliver(signature);
  assert.equal(delivery.status, 204);
  const late = await refusal(await deliver(signature));
  assert.deepEqual([late.status, late.code], [429, "RateLimited"]);
  await deleteOverMcp();
  await deleteOverMcp();
  const passed = { event: "SoftLimitPassed", tenantId, createdAt: since, scope: "Client", since };
  assert.deepEqual((await readLimits(device)).signals, [
    {
      ...passed,
      eventId: 2,
      limit: "Writes",
      softPerMinute: 1,
      softBurst: 1,
      used: 2,
      most: {
        client: { kind: "SignIn", grantId: `grant-${tenantId}`, name: "Claude" },
        used: 2,
        calls: [{ call: DELETE_CREW, used: 2 }],
      },
    },
    {
      ...passed,
      eventId: 1,
      limit: "WebhookDeliveries",
      softPerMinute: 3,
      softBurst: 3,
      used: 4,
      most: {
        client: { kind: "Webhook", source: `connector ${NONE}` },
        used: 4,
        calls: [{ call: "webhook delivery", used: 4 }],
      },
    },
  ]);

  await deleteCrew(device);
  await deleteOverMcp();
  await fetch(new URL("/v1/crews", origin), { method: "OPTIONS" });
  await fetch(new URL("/v1/crews/quiet/river", origin));
  const tooLarge = "x".repeat(4_000_001);
  await fetch(new URL(`/v1/crews/${NONE}`, origin), { method: "PUT", body: tooLarge });
  await fetch(new URL("/v1/crews/quiet/river", origin), { method: "PUT", body: tooLarge });
  const byDevice = { tenantId, clientKind: "Device", clientId: `device-${tenantId}` };
  const bySignIn = { tenantId, clientKind: "SignIn", clientId: `grant-${tenantId}` };
  assert.deepEqual(answered(), [
    { call: "POST /v1/recall/webhook/{tenantId}/{connectorId}", status: 204 },
    { call: "POST /v1/recall/webhook/{tenantId}/{connectorId}", status: 429 },
    { call: DELETE_CREW, status: 404, ...bySignIn },
    { call: "POST /mcp", status: 200, ...bySignIn },
    { call: DELETE_CREW, status: 404, ...bySignIn },
    { call: "POST /mcp", status: 200, ...bySignIn },
    { call: "GET /v1/limits", status: 200, ...byDevice },
    { call: DELETE_CREW, status: 404, ...byDevice },
    { call: DELETE_CREW, status: 429, ...bySignIn },
    { call: "POST /mcp", status: 200, ...bySignIn },
    { call: "Unrouted", status: 204 },
    { call: "Unrouted", status: 404 },
    { call: "PUT /v1/crews/{crewId}", status: 413 },
    { call: "Unrouted", status: 413 },
  ]);
});

test("the limits show a usage warning that the event log already holds, until the log drops it", async () => {
  const tenantId = "warned";
  const { device } = await signIn(tenantId);
  const createdAt = await pass(MINUTE);
  const resetsAt = new Date(createdAt + DAY).toISOString();
  const use = { tier: "Configured", measure: "RowsRead", window: "Day", used: 80, limit: 100, resetsAt };
  const warning = { event: "UsageNearLimit", ...use };
  const store = async (eventId: number, at: number, payload: object): Promise<unknown> =>
    inTenant(
      tenantId,
      `INSERT INTO event_pages VALUES (${eventId}, ${eventId}, ${at}, '${JSON.stringify([{ eventId, createdAt: at, payload }])}')`,
    );

  await store(1, createdAt, warning);
  await store(2, createdAt, { event: "HostOnline", hostId: "host" });
  assert.deepEqual((await readLimits(device)).signals, [{ ...warning, eventId: 1, tenantId, createdAt }]);
  await store(3, createdAt + 8 * DAY, { event: "HostOnline", hostId: "host" });
  assert.deepEqual((await readLimits(device)).signals, []);
});

const outcome = async (response: Response) => {
  const { title } = (await response.json()) as { title?: string };
  return { status: response.status, title, retryAfter: response.headers.get("retry-after") };
};
const restarted = { status: 503, title: "Restarted during the request", retryAfter: "30" };

test("a request that a reset of the tenant ends gets 503 whatever the reset says, and a fault stays a 500", async () => {
  const { device } = await signIn("reset");
  const read = async () => outcome(await request("GET", "/v1/limits", device));
  await tenant("reset").endNext("Reset");
  harness.clearLogs();
  assert.deepEqual(await read(), restarted);
  const reason = "DurableObjectReset: Error: the platform reset the tenant";
  assert.ok(harness.getLogs().some(({ message }) => message.startsWith(reason)));
  await tenant("reset").endNext("Fault");
  assert.deepEqual(await read(), { status: 500, title: "Unexpected fault", retryAfter: null });
  assert.equal((await read()).status, 200);
});

test("a tenant still on older code answers 503 until the deploy reaches it, and restarts once every five seconds", async () => {
  const { device } = await signIn("rollout");
  const read = async () => outcome(await request("GET", "/v1/limits", device));
  const deploying = { status: 503, title: "Deploy in progress", retryAfter: "30" };
  const started = () => tenant("rollout").started();
  assert.equal((await read()).status, 200);
  await tenant("rollout").runOlderCode();
  await pass(5 * SECOND);

  assert.deepEqual([await read(), await started()], [restarted, 2]);
  assert.deepEqual([await read(), await read(), await started()], [deploying, deploying, 2]);
  const olderWorker = { tenantApiVersion: TenantApiProtocol.Version - 1, operation: "readLimits" };
  assert.ok("result" in (await tenant("rollout").handle({ ...olderWorker, input: { tenantId: "rollout" } })));
  await pass(5 * SECOND);
  assert.deepEqual([await read(), await started()], [restarted, 3]);

  await tenant("rollout").runDeployedCode();
  assert.equal((await read()).status, 200);
});

test("the request log names every operation the Worker serves by its published path", async () => {
  const document = readFileSync(fileURLToPath(import.meta.resolve("@tumpel/openapi/openapi.json")), "utf8");
  const { paths } = JSON.parse(document) as { paths: Record<string, object> };
  const issuerPaths = ["/.well-known/jwks.json", "/.well-known/openid-configuration"];
  const wrong: string[] = [];
  for (const [path, operations] of Object.entries(paths)) {
    const url = path.replace(/\{\w+\}/g, "Quiet%20River");
    for (const method of Object.keys(operations).map((name) => name.toUpperCase())) {
      harness.clearLogs();
      if (issuerPaths.includes(path)) await worker.fetch(`http://issuer.localhost${url}`);
      else await fetch(new URL(url, origin), { method, redirect: "manual" });
      const [line] = answered();
      if (line?.call !== `${method} ${path}`) wrong.push(`${method} ${path}: ${line?.call} ${line?.status}`);
    }
  }
  assert.deepEqual(wrong, [
    "POST /v1/connector-webhooks/{tenantId}/{connectorId}: Unrouted 404",
    "POST /v1/tools: Unrouted 404",
    "GET /v1/tools: Unrouted 404",
    "GET /v1/tools/{toolId}: Unrouted 404",
    "PATCH /v1/tools/{toolId}: Unrouted 404",
    "POST /v1/tools/{toolId}/versions: Unrouted 404",
    "GET /v1/tools/{toolId}/versions: Unrouted 404",
  ]);
});
