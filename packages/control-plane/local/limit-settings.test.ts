import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import type { LimitsProfileSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { DAY, limit, MINUTE, OPERATOR, openWorker, rate, refusal, statusesOf } from "./signed-in.ts";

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

const { harness, db, deleteCrew, inTenant, pass, points, readLimits, request, runTurn, setLimits, signIn } =
  await openWorker(1_000_000, { SYSTEM_ONE_BASE: { TypeSafe: providerOrigin, OpenRouter: providerOrigin } });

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

const operator = await signIn(OPERATOR);

after(async () => {
  providerServer.close();
  await harness.close();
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
