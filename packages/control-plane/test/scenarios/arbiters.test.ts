import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  ArbiterSchema,
  PersonaSchema,
  PersonaSummarySchema,
  ProblemSchema,
  RulingMetadataSchema,
  RulingPageSchema,
  RulingSchema,
  SecretSetPageSchema,
  SecretSetSchema,
} from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";
import { claimedForeman, tool } from "./trigger-fixtures.ts";

test("a person creates, reads, lists, replaces and deletes an arbiter, a taken name is refused Conflict, and a secret set an arbiter names is not deleted", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const send = (method: string, path: string, body?: unknown) =>
    world.fetch(world.owner, method, path, body === undefined ? undefined : JSON.stringify(body));
  const [persona] = listItems(PersonaSummarySchema).parse(await (await send("GET", "/v1/personas")).json());
  assert.ok(persona);
  const madeSet = await send("POST", "/v1/secret-sets", { name: "typesafe", secrets: [] });
  assert.equal(madeSet.status, 200, await madeSet.clone().text());
  const { secretSetId: typesafeSet } = SecretSetSchema.parse(await madeSet.json());

  const before = world.rowsWritten(world.owner);
  const created = await send("POST", "/v1/arbiters", {
    name: "judge",
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId: persona.secretSetId,
  });
  assert.equal(created.status, 200, await created.clone().text());
  assert.equal(world.rowsWritten(world.owner) - before, 3);
  const arbiter = ArbiterSchema.parse(await created.json());
  assert.deepEqual(
    [arbiter.name, arbiter.provider, arbiter.model, arbiter.secretSetId],
    ["judge", "OpenRouter", "typesafe/jev-1.14", persona.secretSetId],
  );
  const path = `/v1/arbiters/${arbiter.arbiterId}`;
  assert.deepEqual(ArbiterSchema.parse(await (await send("GET", path)).json()), arbiter);
  assert.deepEqual(listItems(ArbiterSchema).parse(await (await send("GET", "/v1/arbiters")).json()), [arbiter]);

  const replaced = await send("PUT", path, {
    name: "jev",
    provider: "TypeSafe",
    model: "jev-latest",
    secretSetId: typesafeSet,
  });
  assert.equal(replaced.status, 200, await replaced.clone().text());
  const jev = ArbiterSchema.parse(await replaced.json());
  assert.deepEqual(
    [jev.arbiterId, jev.name, jev.provider, jev.model, jev.secretSetId, jev.createdAt],
    [arbiter.arbiterId, "jev", "TypeSafe", "jev-latest", typesafeSet, arbiter.createdAt],
  );

  const taken = await send("POST", "/v1/arbiters", {
    name: "jev",
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId: persona.secretSetId,
  });
  assert.equal(taken.status, 409, await taken.clone().text());
  assert.equal(ProblemSchema.parse(await taken.json()).code, "Conflict");
  const setInUse = await send("DELETE", `/v1/secret-sets/${typesafeSet}`);
  assert.equal(setInUse.status, 409, await setInUse.clone().text());
  assert.match(ProblemSchema.parse(await setInUse.json()).detail, /named by arbiter jev/);

  assert.equal((await send("DELETE", path)).status, 204);
  assert.equal((await send("GET", path)).status, 404);
  assert.equal((await send("DELETE", path)).status, 404);
  assert.equal((await send("DELETE", `/v1/secret-sets/${typesafeSet}`)).status, 204);
});

test("a turn names only a secret set of its session's persona on create and update, and is refused Forbidden for any other, even the one an arbiter already names", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { token } = await claimedForeman(world, host, personaId);
  const persona = PersonaSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json(),
  );
  const madeSet = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "other", secrets: [] }),
  );
  assert.equal(madeSet.status, 200, await madeSet.clone().text());
  const { secretSetId: otherSet } = SecretSetSchema.parse(await madeSet.json());
  const judge = (name: string, secretSetId: string) => ({
    name,
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId,
  });

  const own = await tool(world, token, "tumpel_arbiter_create", judge("own", persona.secretSetId));
  assert.equal(own.ok, true, own.text);
  const { arbiterId: ownId } = ArbiterSchema.parse(JSON.parse(own.text));
  const foreign = await world.fetch(token, "POST", "/v1/arbiters", JSON.stringify(judge("foreign", otherSet)));
  assert.equal(foreign.status, 403, await foreign.clone().text());
  assert.equal(ProblemSchema.parse(await foreign.json()).code, "Forbidden");
  const moved = await world.fetch(token, "PUT", `/v1/arbiters/${ownId}`, JSON.stringify(judge("own", otherSet)));
  assert.equal(moved.status, 403, await moved.clone().text());
  assert.equal(ProblemSchema.parse(await moved.json()).code, "Forbidden");

  const byPerson = await world.fetch(world.owner, "POST", "/v1/arbiters", JSON.stringify(judge("person", otherSet)));
  assert.equal(byPerson.status, 200, await byPerson.clone().text());
  const { arbiterId: personId } = ArbiterSchema.parse(await byPerson.json());
  const renamed = await world.fetch(
    token,
    "PUT",
    `/v1/arbiters/${personId}`,
    JSON.stringify({ ...judge("renamed", otherSet), model: "typesafe/jev-1.15" }),
  );
  assert.equal(renamed.status, 403, await renamed.clone().text());
  assert.equal(ProblemSchema.parse(await renamed.json()).code, "Forbidden");
  const kept = ArbiterSchema.parse(await (await world.fetch(token, "GET", `/v1/arbiters/${personId}`)).json());
  assert.deepEqual([kept.name, kept.model], ["person", "typesafe/jev-1.14"]);

  const deleted = await tool(world, token, "tumpel_arbiter_delete", { arbiterId: ownId });
  assert.equal(deleted.ok, true, deleted.text);
  const listed = await tool(world, token, "tumpel_arbiter_list", {});
  assert.deepEqual(
    listItems(ArbiterSchema)
      .parse(JSON.parse(listed.text))
      .map(({ name }) => name),
    ["person"],
  );
});

test("a config apply that would delete a secret set an arbiter names is refused Conflict naming the arbiter and changes nothing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const [persona] = listItems(PersonaSummarySchema).parse(
    await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
  );
  assert.ok(persona);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/arbiters",
    JSON.stringify({
      name: "judge",
      provider: "OpenRouter",
      model: "typesafe/jev-1.14",
      secretSetId: persona.secretSetId,
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());

  const applied = await world.fetch(
    world.owner,
    "POST",
    "/v1/tenant-config/apply",
    JSON.stringify({
      config: { personas: [], secretSets: [], harnessPins: [], hosts: [] },
      files: [],
      secretValues: [],
      expiryValues: [],
    }),
  );
  assert.equal(applied.status, 409, await applied.clone().text());
  const refusal = ProblemSchema.parse(await applied.json());
  assert.equal(refusal.code, "Conflict");
  assert.match(refusal.detail, new RegExp(`secret set ${persona.secretSetId}, which arbiter judge names`));
  const personas = listItems(PersonaSummarySchema).parse(
    await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
  );
  assert.deepEqual(
    personas.map(({ personaId }) => personaId),
    [persona.personaId],
  );
  const sets = SecretSetPageSchema.parse(await (await world.fetch(world.owner, "GET", "/v1/secret-sets")).json()).items;
  assert.deepEqual(
    sets.map(({ secretSetId }) => secretSetId),
    [persona.secretSetId],
  );
});

const SYSTEM_ONE_URL = "https://openrouter.ai/api/v1/systemone";

const stubProvider = (t: TestContext, reply: () => Response): string[] => {
  const asked: string[] = [];
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== SYSTEM_ONE_URL) return outbound(input, init);
    asked.push(String(init?.body));
    return Promise.resolve(reply());
  });
  return asked;
};

const pointsOf = (world: World): { metric: string | undefined; dimensions: string[]; value: number | undefined }[] =>
  world.dataPoints
    .filter(({ blobs }) => blobs?.[0]?.startsWith("arbiter.") ?? false)
    .map(({ blobs = [], doubles = [] }) => ({
      metric: blobs[0],
      dimensions: blobs.slice(4).filter((slot) => slot !== ""),
      value: doubles[0],
    }));

const QUESTION = {
  question: "Does this review pass?",
  state: "The review found one typo in a comment.",
  choices: [
    { key: "pass", description: "The change can merge." },
    { key: "fail", description: "The change needs another round." },
  ],
};

test("a ruling calls the provider once, records the ruling, its cost and its document, and writes its points", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const send = (method: string, path: string, body?: unknown) =>
    world.fetch(world.owner, method, path, body === undefined ? undefined : JSON.stringify(body));
  const madeSet = await send("POST", "/v1/secret-sets", {
    name: "openrouter",
    secrets: [{ kind: "ApiKey", name: "OPENROUTER_API_KEY", provider: "OpenRouter", value: "sk-or-v1-scenario" }],
  });
  assert.equal(madeSet.status, 200, await madeSet.clone().text());
  const { secretSetId } = SecretSetSchema.parse(await madeSet.json());
  const created = await send("POST", "/v1/arbiters", {
    name: "judge",
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId,
  });
  const { arbiterId } = ArbiterSchema.parse(await created.json());
  const answer = {
    model: "typesafe/jev-1.14.0",
    answers: { ruling: { type: "choice", choice: "pass", confidence: 0.9, probabilities: { pass: 0.9, fail: 0.1 } } },
    usage: { input_tokens: 64, output_tokens: 1, cost: 0.00002 },
  };
  const asked = stubProvider(t, () => Response.json(answer));

  const before = world.rowsWritten(world.owner);
  const ruled = await send("POST", `/v1/arbiters/${arbiterId}/rulings`, QUESTION);

  assert.equal(ruled.status, 200, await ruled.clone().text());
  assert.equal(asked.length, 1);
  const ruling = RulingSchema.parse(await ruled.json());
  assert.deepEqual(
    [ruling.model, ruling.caller.kind, ruling.pick, ruling.confidence, ruling.cost, ruling.outcome],
    ["typesafe/jev-1.14.0", "Person", "pass", 0.9, { costBasis: "Billed", costMicroUsd: 20 }, { kind: "Pending" }],
  );
  assert.equal(world.rowsWritten(world.owner) - before, 7);
  const [row] = world
    .tenantSql()
    .exec<{ document_key: string; cost_micro_usd: number }>(
      "SELECT document_key, cost_micro_usd FROM rulings JOIN ruling_costs USING (ruling_id) WHERE ruling_id = ?",
      ruling.rulingId,
    )
    .toArray();
  assert.equal(row?.cost_micro_usd, 20);
  const document = await world.store.get(row?.document_key ?? "");
  assert.deepEqual(JSON.parse((await document?.text()) ?? "null"), {
    state: QUESTION.state,
    choices: QUESTION.choices,
    probabilities: [
      { key: "pass", probability: 0.9 },
      { key: "fail", probability: 0.1 },
    ],
    answer,
  });
  const dimensions = [`arbiterId=${arbiterId}`, "callerKind=Person", "model=typesafe/jev-1.14", "provider=OpenRouter"];
  assert.deepEqual(pointsOf(world), [
    {
      metric: "arbiter.ruling.latency",
      dimensions: [...dimensions, "pick=pass"].sort(),
      value: ruling.latencyMilliseconds / 1000,
    },
    { metric: "arbiter.ruling.confidence", dimensions: [...dimensions, "pick=pass"].sort(), value: 0.9 },
    { metric: "arbiter.ruling.cost", dimensions, value: 20 },
    { metric: "arbiter.ruling.tokens", dimensions: [...dimensions, "tokenKind=Input"].sort(), value: 64 },
    { metric: "arbiter.ruling.tokens", dimensions: [...dimensions, "tokenKind=Output"].sort(), value: 1 },
  ]);
});

test("a missing key is refused before any call, a failed call records no ruling, and each writes only arbiter.ruling.failed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const send = (method: string, path: string, body?: unknown) =>
    world.fetch(world.owner, method, path, body === undefined ? undefined : JSON.stringify(body));
  const madeSet = await send("POST", "/v1/secret-sets", { name: "empty", secrets: [] });
  const { secretSetId } = SecretSetSchema.parse(await madeSet.json());
  const created = await send("POST", "/v1/arbiters", {
    name: "judge",
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId,
  });
  const { arbiterId } = ArbiterSchema.parse(await created.json());
  const asked = stubProvider(t, () => Response.json({ error: { message: "upstream overloaded" } }, { status: 503 }));

  const missing = await send("POST", `/v1/arbiters/${arbiterId}/rulings`, QUESTION);
  assert.equal(missing.status, 409, await missing.clone().text());
  assert.equal(ProblemSchema.parse(await missing.json()).code, "ArbiterCredentialMissing");
  assert.equal(asked.length, 0);

  const keyed = await send("PUT", `/v1/secret-sets/${secretSetId}`, {
    name: "empty",
    secrets: [{ kind: "ApiKey", name: "OPENROUTER_API_KEY", provider: "OpenRouter", value: "sk-or-v1-scenario" }],
  });
  assert.equal(keyed.status, 200, await keyed.clone().text());
  const failed = await send("POST", `/v1/arbiters/${arbiterId}/rulings`, QUESTION);
  assert.equal(failed.status, 502, await failed.clone().text());
  const problem = ProblemSchema.parse(await failed.json());
  assert.equal(problem.code, "ArbiterProviderFailed");
  assert.match(problem.detail, /503: upstream overloaded/);
  assert.equal(asked.length, 1);

  assert.deepEqual(world.tenantSql().exec("SELECT ruling_id FROM rulings").toArray(), []);
  const dimensions = [`arbiterId=${arbiterId}`, "callerKind=Person", "model=typesafe/jev-1.14", "provider=OpenRouter"];
  assert.deepEqual(pointsOf(world), [
    { metric: "arbiter.ruling.failed", dimensions: [...dimensions, "reason=CredentialMissing"].sort(), value: 1 },
    { metric: "arbiter.ruling.failed", dimensions: [...dimensions, "reason=ProviderFailed"].sort(), value: 1 },
  ]);
});

test("a turn asks a ruling over MCP and the ruling records the turn as its caller", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session, offer, token } = await claimedForeman(world, host, personaId);
  const madeSet = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({
      name: "openrouter",
      secrets: [{ kind: "ApiKey", name: "OPENROUTER_API_KEY", provider: "OpenRouter", value: "sk-or-v1-scenario" }],
    }),
  );
  const { secretSetId } = SecretSetSchema.parse(await madeSet.json());
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/arbiters",
    JSON.stringify({ name: "judge", provider: "OpenRouter", model: "typesafe/jev-1.14", secretSetId }),
  );
  const { arbiterId } = ArbiterSchema.parse(await created.json());
  stubProvider(t, () =>
    Response.json({
      model: "typesafe/jev-1.14.0",
      answers: { ruling: { type: "choice", choice: "fail", confidence: 0.7, probabilities: { pass: 0.3, fail: 0.7 } } },
      usage: { input_tokens: 64, output_tokens: 1 },
    }),
  );

  const ruled = await tool(world, token, "tumpel_arbiter_rule", { arbiterId, ...QUESTION });

  assert.equal(ruled.ok, true, ruled.text);
  const ruling = RulingSchema.parse(JSON.parse(ruled.text));
  assert.deepEqual(
    [ruling.caller, ruling.pick, ruling.cost],
    [{ kind: "Turn", sessionId: session.sessionId, turnId: offer.turnId }, "fail", { costBasis: "NotReported" }],
  );
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT session_id, turn_id FROM ruling_turn_callers")
      .toArray()
      .map((row) => ({ ...row })),
    [{ session_id: session.sessionId, turn_id: offer.turnId }],
  );
  assert.deepEqual(world.tenantSql().exec("SELECT ruling_id FROM ruling_costs").toArray(), []);
});

const keyedArbiter = async (world: World): Promise<string> => {
  const madeSet = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({
      name: "openrouter",
      secrets: [{ kind: "ApiKey", name: "OPENROUTER_API_KEY", provider: "OpenRouter", value: "sk-or-v1-scenario" }],
    }),
  );
  const { secretSetId } = SecretSetSchema.parse(await madeSet.json());
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/arbiters",
    JSON.stringify({ name: "judge", provider: "OpenRouter", model: "typesafe/jev-1.14", secretSetId }),
  );
  return ArbiterSchema.parse(await created.json()).arbiterId;
};

const RULED = {
  model: "typesafe/jev-1.14.0",
  answers: { ruling: { type: "choice", choice: "pass", confidence: 0.9, probabilities: { pass: 0.9, fail: 0.1 } } },
  usage: { input_tokens: 64, output_tokens: 1 },
};

test("ruling metrics are reserved: a host cannot declare them, and a full or mis-declared metrics store still takes a ruling's points", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const arbiterId = await keyedArbiter(world);
  const metrics = world.tenantMetrics();
  const { ctx } = metrics as unknown as {
    ctx: { unblocked(): Promise<void>; storage: { sql: ReturnType<World["tenantSql"]> } };
  };
  await ctx.unblocked();
  metrics.record({
    instruments: Array.from({ length: 1000 }, (_, index) => ({
      metric: `host.fill_${index}`,
      unit: "1",
      kind: "Sample",
      description: "Fills the tenant's instrument cap",
    })),
    samples: [],
    turns: [],
  });
  const metricsSql = ctx.storage.sql;
  metricsSql.exec(
    "INSERT INTO metric (metric, unit, kind, description, created_at, updated_at) VALUES ('arbiter.ruling.latency', 's', 'Turn', 'declared by a host', 0, 0)",
  );
  assert.throws(
    () =>
      metrics.record({
        instruments: [{ metric: "arbiter.ruling.confidence", unit: "1", kind: "Turn", description: "a host's" }],
        samples: [],
        turns: [],
      }),
    /metric arbiter\.ruling\.confidence is reserved for the control plane/,
  );
  stubProvider(t, () => Response.json(RULED));

  const ruled = await world.fetch(world.owner, "POST", `/v1/arbiters/${arbiterId}/rulings`, JSON.stringify(QUESTION));

  assert.equal(ruled.status, 200, await ruled.clone().text());
  assert.deepEqual(
    pointsOf(world).map(({ metric }) => metric),
    ["arbiter.ruling.latency", "arbiter.ruling.confidence", "arbiter.ruling.tokens", "arbiter.ruling.tokens"],
  );
  assert.deepEqual(
    metricsSql
      .exec("SELECT metric, kind FROM metric WHERE metric LIKE 'arbiter.%' ORDER BY metric")
      .toArray()
      .map((row) => ({ ...row })),
    [
      { metric: "arbiter.ruling.confidence", kind: "Sample" },
      { metric: "arbiter.ruling.cost", kind: "Sample" },
      { metric: "arbiter.ruling.failed", kind: "Sample" },
      { metric: "arbiter.ruling.latency", kind: "Sample" },
      { metric: "arbiter.ruling.outcome", kind: "Sample" },
      { metric: "arbiter.ruling.tokens", kind: "Sample" },
    ],
  );
});

test("a metrics store that refuses the points replaces neither the ruling nor the failure the caller gets", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const arbiterId = await keyedArbiter(world);
  t.mock.method(world.tenantMetrics() as unknown as { recordBuiltIn(): void }, "recordBuiltIn", () =>
    Promise.reject(new Error("the metrics store is unavailable")),
  );
  const replies = [Response.json(RULED), Response.json({ error: { message: "upstream overloaded" } }, { status: 503 })];
  stubProvider(t, () => replies.shift() ?? Response.error());

  const ruled = await world.fetch(world.owner, "POST", `/v1/arbiters/${arbiterId}/rulings`, JSON.stringify(QUESTION));
  const failed = await world.fetch(world.owner, "POST", `/v1/arbiters/${arbiterId}/rulings`, JSON.stringify(QUESTION));

  assert.equal(ruled.status, 200, await ruled.clone().text());
  const { rulingId } = RulingSchema.parse(await ruled.json());
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT ruling_id FROM rulings")
      .toArray()
      .map((row) => ({ ...row })),
    [{ ruling_id: rulingId }],
  );
  assert.equal(failed.status, 502, await failed.clone().text());
  assert.equal(ProblemSchema.parse(await failed.json()).code, "ArbiterProviderFailed");
  assert.deepEqual(pointsOf(world), []);
});

test("a turn records Overruled with a chosen key and reads it back, a key outside the choices is refused InvalidRequest, Followed replaces it, a replay changes nothing, and the metric keeps the model the ruling ran on", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session, offer, token } = await claimedForeman(world, host, personaId);
  const arbiterId = await keyedArbiter(world);
  stubProvider(t, () => Response.json(RULED));
  const ruled = await tool(world, token, "tumpel_arbiter_rule", { arbiterId, ...QUESTION });
  const { rulingId } = RulingSchema.parse(JSON.parse(ruled.text));
  const arbiter = ArbiterSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/arbiters/${arbiterId}`)).json(),
  );
  const moved = await world.fetch(
    world.owner,
    "PUT",
    `/v1/arbiters/${arbiterId}`,
    JSON.stringify({
      name: arbiter.name,
      provider: arbiter.provider,
      model: "typesafe/jev-1.15",
      secretSetId: arbiter.secretSetId,
    }),
  );
  assert.equal(moved.status, 200, await moved.clone().text());

  const overruled = await tool(world, token, "tumpel_ruling_record_outcome", {
    rulingId,
    verdict: { verdict: "Overruled", chosenKey: "fail" },
    result: "Succeeded",
    note: "The typo hid a broken link.",
  });

  assert.equal(overruled.ok, true, overruled.text);
  const read = await tool(world, token, "tumpel_ruling_get", { rulingId });
  const ruling = RulingSchema.parse(JSON.parse(read.text));
  assert.deepEqual(RulingSchema.parse(JSON.parse(overruled.text)), ruling);
  assert.deepEqual([ruling.state, ruling.choices, ruling.pick], [QUESTION.state, QUESTION.choices, "pass"]);
  assert.deepEqual(ruling.outcome, {
    kind: "Recorded",
    verdict: { verdict: "Overruled", chosenKey: "fail" },
    result: "Succeeded",
    note: "The typo hid a broken link.",
    recordedBy: { kind: "Turn", sessionId: session.sessionId, turnId: offer.turnId },
    recordedAt: ruling.outcome.kind === "Recorded" ? ruling.outcome.recordedAt : "",
  });

  const outside = await world.fetch(
    world.owner,
    "PUT",
    `/v1/rulings/${rulingId}/outcome`,
    JSON.stringify({ verdict: { verdict: "Overruled", chosenKey: "merge" }, result: "Failed", note: "" }),
  );
  assert.equal(outside.status, 400, await outside.clone().text());
  assert.equal(ProblemSchema.parse(await outside.json()).code, "InvalidRequest");

  const followBody = JSON.stringify({ verdict: { verdict: "Followed" }, result: "Abandoned", note: "" });
  const followed = await world.fetch(world.owner, "PUT", `/v1/rulings/${rulingId}/outcome`, followBody);
  assert.equal(followed.status, 200, await followed.clone().text());
  const first = RulingSchema.parse(await followed.json());
  await world.tick(1000);
  const replayed = await world.fetch(world.owner, "PUT", `/v1/rulings/${rulingId}/outcome`, followBody);
  assert.equal(replayed.status, 200, await replayed.clone().text());
  assert.deepEqual(RulingSchema.parse(await replayed.json()), first);
  assert.equal(first.outcome.kind === "Recorded" && first.outcome.recordedBy.kind, "Person");
  assert.deepEqual(world.tenantSql().exec("SELECT ruling_id FROM ruling_overrules").toArray(), []);
  assert.deepEqual(world.tenantSql().exec("SELECT ruling_id FROM ruling_outcome_turn_callers").toArray(), []);
  const listed = listItems(RulingMetadataSchema).parse(
    JSON.parse((await tool(world, token, "tumpel_ruling_list", { sessionId: session.sessionId })).text),
  );
  assert.deepEqual(
    listed.map(({ rulingId: id }) => id),
    [rulingId],
  );
  const dimensions = [`arbiterId=${arbiterId}`, "callerKind=Turn", "model=typesafe/jev-1.14", "provider=OpenRouter"];
  assert.deepEqual(
    pointsOf(world).filter(({ metric }) => metric === "arbiter.ruling.outcome"),
    [
      {
        metric: "arbiter.ruling.outcome",
        dimensions: [...dimensions, "result=Succeeded", "verdict=Overruled"].sort(),
        value: 1,
      },
      {
        metric: "arbiter.ruling.outcome",
        dimensions: [...dimensions, "result=Abandoned", "verdict=Followed"].sort(),
        value: 1,
      },
    ],
  );
});

test("rulings list newest first, and after pages toward older rulings", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const arbiterId = await keyedArbiter(world);
  stubProvider(t, () => Response.json(RULED));
  const rule = async () => {
    const ruled = await world.fetch(world.owner, "POST", `/v1/arbiters/${arbiterId}/rulings`, JSON.stringify(QUESTION));
    return RulingSchema.parse(await ruled.json()).rulingId;
  };
  const older = await rule();
  await world.tick(1000);
  const newer = await rule();
  const page = async (query: string) => {
    const { items, nextCursor } = RulingPageSchema.parse(
      await (await world.fetch(world.owner, "GET", `/v1/rulings?${query}`)).json(),
    );
    return { rulingIds: items.map(({ rulingId }) => rulingId), nextCursor };
  };

  const first = await page("limit=1");
  assert.deepEqual(first.rulingIds, [newer]);
  assert.ok(first.nextCursor);
  const second = await page(`limit=1&after=${encodeURIComponent(first.nextCursor)}`);
  assert.deepEqual(second, { rulingIds: [older], nextCursor: null });
});
