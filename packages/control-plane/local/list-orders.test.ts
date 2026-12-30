import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { sha256Hex } from "../src/crypto.ts";
import { env, HOUR, harness, openTenant } from "./hosted-tenant.ts";

after(() => harness.close());

const DEVICE = randomBytes(32).toString("base64url");

type Call = Awaited<ReturnType<typeof openTenant>>["call"];
type Listed = Record<string, string> & { nextCursor: string | null; total?: number };
type Read = [ids: string[], next: string | null, total: number | undefined];

const everyId = async (read: (after: string | undefined) => Promise<Read>): Promise<string[]> => {
  const ids: string[] = [];
  const totals = new Set<number | undefined>();
  let cursor: string | undefined;
  do {
    const [page, next, total] = await read(cursor);
    ids.push(...page);
    totals.add(total);
    assert.ok(ids.length < 20, `the pages repeat: ${ids.join(", ")}`);
    cursor = next ?? undefined;
  } while (cursor !== undefined);
  assert.deepEqual([...totals], [ids.length]);
  return ids;
};

const tenantOrder =
  (call: Call, operation: string, list: string, id: string, input: object = {}) =>
  (order: string): Promise<string[]> =>
    everyId(async (after) => {
      const answer = (await call(operation, { ...input, order, limit: 1, after, withTotal: true })) as object;
      const page = ((answer as { read?: object }).read ?? answer) as Listed;
      return [
        (page[list] as unknown as Record<string, string>[]).map((item) => item[id] ?? ""),
        page.nextCursor,
        page.total,
      ];
    });

const requestPages = (path: string, id: string, token: string, filter: Record<string, string>): Promise<string[]> =>
  everyId(async (after) => {
    const query = new URLSearchParams({ ...filter, ...(after === undefined ? {} : { after }) });
    const response = await harness.fetch(`${path}?${query}`, { headers: { authorization: `Bearer ${token}` } });
    const page = (await response.json()) as {
      items: Record<string, string>[];
      nextCursor: string | null;
      total?: number;
    };
    assert.equal(response.status, 200, JSON.stringify(page));
    return [page.items.map((item) => item[id] ?? ""), page.nextCursor, page.total];
  });

const requestOrder =
  (path: string, id: string) =>
  (order: string): Promise<string[]> =>
    requestPages(path, id, DEVICE, { order, limit: "1", withTotal: "true" });

const bothWays = async (
  ordered: (order: string) => Promise<string[]>,
  column: string,
  ascending: string[],
  descending: string[],
): Promise<void> => {
  assert.deepEqual(await ordered(`${column}Ascending`), ascending);
  assert.deepEqual(await ordered(`${column}Descending`), descending);
};

test("personas order by the newest turn of an open or an archived session, unused ones last", async () => {
  const { call, store, runTurn } = await openTenant("personas", []);
  await store("DELETE FROM persona_files");
  await store(`
    INSERT INTO personas (persona_id, tenant_id, name, harness, created_at, updated_at)
    VALUES ('archived', 'personas', 'archived', 'ClaudeCode', 1, 1), ('unused-1', 'personas', 'one', 'ClaudeCode', 1, 1),
      ('unused-2', 'personas', 'two', 'ClaudeCode', 1, 1)`);
  await store(`INSERT INTO persona_secret_sets
    SELECT persona_id, secret_set_id FROM personas, secret_sets WHERE persona_id != 'persona'`);
  for (const id of ["opened", "older", "newer"]) await runTurn(id, "host", 1024);
  await store("UPDATE session_records SET last_turn_at = 50 WHERE session_id = 'opened'");
  for (const [id, at] of Object.entries({ older: 20, newer: 90 }))
    await store(`UPDATE session_records SET is_open = 0, state = 'Archived', persona_id = 'archived', last_turn_at = ${at}
      WHERE session_id = '${id}'`);

  await bothWays(
    tenantOrder(call, "listPersonas", "personas", "personaId"),
    "LastUsed",
    ["persona", "archived", "unused-1", "unused-2"],
    ["archived", "persona", "unused-2", "unused-1"],
  );
  const { personas, total } = (await call("listPersonas", { order: "LastUsedDescending" })) as {
    personas: { lastUsedAt?: number }[];
    total?: number;
  };
  assert.equal(total, undefined);
  assert.deepEqual(
    personas.map(({ lastUsedAt }) => lastUsedAt),
    [90, 50, undefined, undefined],
  );
});

test("a crew's sessions list without the archived ones, or only those, over pages that repeat none and count their matches", async () => {
  const { store, runTurn, start } = await openTenant("crew", ["crew-host"]);
  const token = randomBytes(32).toString("base64url");
  for (const statement of [
    "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('crew-owner', 'c@localhost', 1, 1)",
    "INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('crew', 'crew-owner', 'Owner', 1)",
    `INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at)
     VALUES ('crew-device', '${await sha256Hex(token)}', 'crew', 'crew-owner', 'laptop', 1, 1)`,
  ])
    await env.DB.prepare(statement).run();
  const ids = ["live-1", "live-2", "closed-1", "closed-2", "ending", "stranger"];
  for (const id of ids) await runTurn(id, "crew-host", 1024);
  await store(`UPDATE session_records SET details = json_set(details, '$.tags', json_array('crew:x'), '$.name', 'calm ' || substr(session_id, 1, 4))
    WHERE session_id != 'stranger'`);
  await store(
    "INSERT INTO session_record_tags SELECT 'crew:x', session_id FROM session_records WHERE session_id != 'stranger'",
  );
  await store("UPDATE session_records SET is_open = 0, state = 'Archived' WHERE session_id LIKE 'closed-%'");
  await store("UPDATE session_records SET state = 'Archived' WHERE session_id = 'ending'");
  const { sessionId: queued } = await start({ tags: ["crew:x"] });

  const listed = async (filter: Record<string, string>): Promise<string[]> =>
    (await requestPages("/v1/sessions", "sessionId", token, { tag: "crew:x", limit: "2", ...filter })).sort();
  const open = ["live-1", "live-2", queued].sort();
  const archived = ["closed-1", "closed-2", "ending"];
  assert.deepEqual(await listed({ archived: "false" }), open);
  assert.deepEqual(await listed({ archived: "true" }), archived);
  assert.deepEqual(await listed({}), [...archived, ...open].sort());
  assert.deepEqual(await listed({ archived: "false", state: "Archived" }), []);
  assert.deepEqual(await listed({ archived: "true", state: "Archived" }), archived);
  assert.deepEqual(await listed({ archived: "false", search: "calm" }), ["live-1", "live-2"]);

  const lastFailed = async (id: string, reason: string): Promise<void> => {
    await store(`UPDATE session_records SET last_turn_state = 'Failed' WHERE session_id = '${id}'`);
    await store(`UPDATE turn_records SET is_open = 0, state = 'Failed',
      details = json_set(details, '$.failure', json_object('reason', '${reason}', 'detail', 'ended', 'failedAt', '2026-12-30T00:00:00Z', 'createdAt', 1, 'offered', json('true')))
      WHERE turn_id = '${id}'`);
  };
  await lastFailed("live-1", "HarnessExited");
  await lastFailed("live-2", "Cancelled");
  await lastFailed("closed-1", "HarnessExited");
  await lastFailed("closed-2", "Cancelled");
  await store(`UPDATE session_records SET state = 'Failed',
    details = json_set(details, '$.failure', json_object('reason', 'BoxLost', 'detail', 'ended')) WHERE session_id = 'live-2'`);
  const failed = ["closed-1", "live-1", "live-2"];
  assert.deepEqual(await listed({ failed: "true" }), failed);
  assert.deepEqual(await listed({ failed: "true", archived: "false" }), ["live-1", "live-2"]);
  assert.deepEqual(await listed({ failed: "false" }), ["closed-2", "ending", queued].sort());
  await store(
    `UPDATE queued_starts SET failure_reason = 'PoolExhausted', failure_detail = 'ended', failed_at = '2026-12-30T00:00:00Z'`,
  );
  assert.deepEqual(await listed({ failed: "true" }), [...failed, queued].sort());
  assert.deepEqual(await listed({ failed: "false" }), ["closed-2", "ending"]);
});

test("secret sets order by their soonest expiry as a time, sets without one last", async () => {
  const { call, store } = await openTenant("secret-sets", []);
  await store("UPDATE secret_sets SET name = 'none-1'");
  const expiries = {
    late: ["2030-01-01T00:00:00Z"],
    "none-2": [],
    offset: ["2029-12-31T23:30:00-05:00", "2031-01-01T00:00:00Z"],
    soon: ["2030-01-01T03:00:00+04:00"],
  };
  for (const [name, times] of Object.entries(expiries)) {
    const secrets = ["Anthropic", "OpenAi"]
      .slice(0, times.length)
      .map((provider, index) => ({ kind: "ApiKey", name: `KEY_${index}`, provider, value: "sk-local" }));
    const caller = { kind: "Person", principalId: "principal" };
    await call("createSecretSet", { caller, secretSet: { name, secrets }, githubUser: null, now: 1 });
    for (const [index, expiresAt] of times.entries())
      await store(`INSERT INTO secret_expiries
        SELECT secret_set_id, 'KEY_${index}', '${expiresAt}' FROM secret_sets WHERE name = '${name}'`);
  }
  await store("UPDATE secret_values SET kind = 'Variable'");
  const named = tenantOrder(call, "listSecretSets", "secretSets", "name");
  const ascending = await named("ExpiresAscending");
  const descending = await named("ExpiresDescending");
  assert.deepEqual(ascending.slice(0, 3), ["soon", "late", "offset"]);
  assert.deepEqual(descending.slice(0, 3), ["offset", "late", "soon"]);
  assert.deepEqual(ascending.slice(3).sort(), ["none-1", "none-2"]);
  assert.deepEqual(descending.slice(3), ascending.slice(3).reverse());
});

test("connectors order by the status they show", async () => {
  const { call, store } = await openTenant("connectors", []);
  for (const id of ["failed", "fresh", "gone", "lapsed", "linked"]) {
    await store(
      `INSERT INTO connector_names (connector_id, name, created_at, updated_at) VALUES ('${id}', '${id}', 1, 1)`,
    );
    await store(
      id === "linked"
        ? `INSERT INTO static_connectors (connector_id, url) VALUES ('${id}', 'https://a.test/mcp')`
        : `INSERT INTO oauth_connectors (connector_id, url) VALUES ('${id}', 'https://a.test/mcp')`,
    );
  }
  await store("INSERT INTO static_connector_tokens VALUES ('linked', 'sealed', 1)");
  await store("INSERT INTO connector_disconnections VALUES ('gone', 1)");
  await store("INSERT INTO connector_authorization_failures VALUES ('failed', 'AuthorizationExpired', 'detail', 1)");
  await store(`INSERT INTO connector_authorizations
    VALUES ('one', 'lapsed', 'principal', 'hash', 'issuer', 'endpoint', 'client', 'resource', 'redirect', 'sealed', 5, 1)`);
  await bothWays(
    tenantOrder(call, "listConnectors", "connectors", "connectorId", { now: 10 }),
    "Status",
    ["failed", "lapsed", "linked", "gone", "fresh"],
    ["fresh", "gone", "linked", "lapsed", "failed"],
  );
});

test("arbiters order by provider and by model", async () => {
  const { call, store } = await openTenant("arbiters", []);
  for (const [id, provider, model] of [
    ["one", "TypeSafe", "a-model"],
    ["three", "OpenRouter", "C-model"],
    ["two", "TypeSafe", "b-model"],
  ])
    await store(`INSERT INTO arbiters
      SELECT '${id}', 'arbiters', '${id}', '${provider}', '${model}', secret_set_id, 1, 1 FROM secret_sets`);
  const ordered = tenantOrder(call, "listArbiters", "arbiters", "arbiterId");
  await bothWays(ordered, "Provider", ["three", "one", "two"], ["two", "one", "three"]);
  await bothWays(ordered, "Model", ["one", "two", "three"], ["three", "two", "one"]);
});

test("triggers order by their next and last run, a refused start counts as a run and triggers without a run come last", async () => {
  const { call, store } = await openTenant("triggers", ["host"]);
  await store("DELETE FROM persona_files");
  const caller = { kind: "Person", principalId: "principal" };
  const create = async (name: string, source: object, now: number): Promise<string> => {
    const trigger = { name, source, personaId: "persona", prompt: "prompt" };
    const { created } = (await call("createTrigger", { trigger, principalId: "principal", caller, now })) as {
      created: { trigger: { triggerId: string } };
    };
    return created.trigger.triggerId;
  };
  const repository = "https://github.com/a/b";
  const github = (event: string) => ({ kind: "GitHub", event, conditions: [] });
  const daily = { kind: "Schedule", when: { kind: "Cron", expression: "0 12 * * *", timeZone: "UTC" }, repository };
  const day = Date.parse("2030-01-01T00:00:00Z");
  const started = await create("started", github("push"), day);
  const refused = await create("refused", github("status"), day);
  await create("never", github("issues"), day);
  const ran = await create("ran", daily, day);
  await create("armed", { ...daily, when: { kind: "At", at: "2030-01-01T18:00:00+07:00" } }, day);
  const paused = await create("paused", daily, day);
  await call("pauseTrigger", { triggerId: paused, now: day });

  const matched = { kind: "Matched", prompt: "prompt", repository };
  const fire = async (triggerId: string, deliveryId: string, fired: object, now: number): Promise<string> =>
    ((await call("triggerFired", { triggerId, deliveryId, fired, now })) as { fired: { kind: string } }).fired.kind;
  const noon = day + 12 * HOUR;
  assert.equal(await fire(started, "one", matched, noon + 1), "Started");
  assert.equal(await fire(ran, new Date(noon).toISOString(), matched, noon + 2), "Started");
  const refusal = { code: "InvalidRequest", detail: "detail", fix: "fix" };
  assert.equal(await fire(refused, "two", { kind: "Refused", refusal }, noon + 3), "Refused");

  const ordered = tenantOrder(call, "listTriggers", "triggers", "name");
  assert.deepEqual((await ordered("LastRunAscending")).slice(0, 3), ["started", "ran", "refused"]);
  assert.deepEqual((await ordered("LastRunDescending")).slice(0, 3), ["refused", "ran", "started"]);
  assert.deepEqual((await ordered("NextRunAscending")).slice(0, 2), ["armed", "ran"]);
  assert.deepEqual((await ordered("NextRunDescending")).slice(0, 2), ["ran", "armed"]);
  assert.equal((await ordered("NextRunAscending")).length, 6);

  const { triggers } = (await call("listTriggers", { order: "LastRunDescending" })) as {
    triggers: { name: string; lastRunAt?: number }[];
  };
  assert.deepEqual(triggers.map(({ name, lastRunAt }) => [name, lastRunAt]).slice(0, 4), [
    ["refused", noon + 3],
    ["ran", noon + 2],
    ["started", noon + 1],
    [triggers[3]?.name, undefined],
  ]);

  const update = { patch: { source: daily }, principalId: "principal", now: noon + 4 };
  await call("updateTrigger", { triggerId: refused, ...update });
  assert.deepEqual((await ordered("LastRunDescending")).slice(0, 2), ["ran", "started"]);
});

test("a wake trigger set again without a change answers with its last run", async () => {
  const { call, runTurn } = await openTenant("wakes", []);
  await runTurn("woken", "host", 1024);
  const by = { principalId: "principal", caller: { kind: "Person", principalId: "principal" } };
  const wake = { source: { kind: "GitHub", event: "status", conditions: [] }, prompt: "Look" };
  const set = async (triggerId: string): Promise<(number | undefined)[]> => {
    const input = { sessionId: "woken", wakeName: "pr-1", triggers: [{ ...wake, triggerId }], ...by, now: 1 };
    const answer = (await call("setWakeTriggers", input)) as { set: { triggers: { lastRunAt?: number }[] } };
    return answer.set.triggers.map(({ lastRunAt }) => lastRunAt);
  };
  assert.deepEqual(await set("one"), [undefined]);
  const refusal = { code: "InvalidRequest", detail: "detail", fix: "fix" };
  await call("triggerFired", { triggerId: "one", deliveryId: "a", fired: { kind: "Refused", refusal }, now: 5 });
  assert.deepEqual(await set("two"), [5]);
});

test("prebuild configurations order by each column and keep the repositories a search matches", async () => {
  const { call, store, runTurn } = await openTenant("prebuilds", []);
  const rows = {
    api: { branch: "main", state: "Pending", automaticBuilds: 1, builds: [] },
    cli: { branch: "Dev", state: "Active", automaticBuilds: 0, builds: ["2030-01-03", "2030-01-01"] },
    web: { branch: "next", state: "Inactive", automaticBuilds: 1, builds: ["2030-01-02"] },
  };
  for (const [id, { branch, state, automaticBuilds, builds }] of Object.entries(rows)) {
    await store(`INSERT INTO prebuild_configurations (prebuild_configuration_id, repository, branch, automatic_builds,
        rebuild_on_base_image_change, state, failed_builds, principal_id, onboarded_at, created_at, updated_at)
      VALUES ('${id}', 'https://github.com/acme/${id}', '${branch}', ${automaticBuilds}, 0, '${state}', 0, 'principal',
        '2030-01-01T00:00:00.000Z', 1, 1)`);
    for (const day of builds) {
      const prebuildId = `${id}-${day}`;
      await runTurn(prebuildId, "host", 1024);
      await store(`INSERT INTO prebuild_records VALUES ('${prebuildId}', '${id}', '${prebuildId}', 'main', 'sha', 'digest',
        'digest', 'Done', '{}', '${day}T00:00:00.000Z', 1, 1, '{}')`);
    }
  }
  const input = { repository: null };
  const ordered = tenantOrder(
    call,
    "listPrebuildConfigurations",
    "prebuildConfigurations",
    "prebuildConfigurationId",
    input,
  );
  await bothWays(ordered, "Repository", ["api", "cli", "web"], ["web", "cli", "api"]);
  await bothWays(ordered, "Branch", ["cli", "api", "web"], ["web", "api", "cli"]);
  await bothWays(ordered, "Status", ["cli", "web", "api"], ["api", "web", "cli"]);
  await bothWays(ordered, "NewestPrebuild", ["web", "cli", "api"], ["cli", "web", "api"]);
  await bothWays(ordered, "AutomaticBuilds", ["cli", "api", "web"], ["web", "api", "cli"]);
  await bothWays(ordered, "Created", ["api", "cli", "web"], ["web", "cli", "api"]);

  const search = async (text: string): Promise<string[]> =>
    tenantOrder(call, "listPrebuildConfigurations", "prebuildConfigurations", "prebuildConfigurationId", {
      ...input,
      search: text,
    })("RepositoryAscending");
  assert.deepEqual(await search("ACME/C"), ["cli"]);
  assert.deepEqual(await search("zzz"), []);
});

test("hosts order by state and by last report, online ones as reporting now and silent ones last, members by role, and each list counts its matches", async (t) => {
  const { connect, store } = await openTenant("fleet", ["gone", "online-1", "online-2", "quiet"]);
  for (const hostId of ["gone", "online-1", "online-2"]) {
    const channel = await connect(hostId, []);
    t.after(channel.close);
  }
  await store("UPDATE host_reports SET present = 0, heard_at = 1 WHERE host_id = 'gone'");
  for (const statement of [
    "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('member', 'm@localhost', 1, 1), ('owner', 'o@localhost', 1, 1)",
    "INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('fleet', 'member', 'Member', 1), ('fleet', 'owner', 'Owner', 1)",
    `INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at)
     VALUES ('device', '${await sha256Hex(DEVICE)}', 'fleet', 'owner', 'laptop', 1, 1)`,
  ])
    await env.DB.prepare(statement).run();
  const hosts = requestOrder("/v1/hosts", "hostId");
  await bothWays(
    hosts,
    "LastReport",
    ["gone", "online-1", "online-2", "quiet"],
    ["online-2", "online-1", "gone", "quiet"],
  );
  await bothWays(hosts, "State", ["quiet", "gone", "online-1", "online-2"], ["online-2", "online-1", "gone", "quiet"]);

  await bothWays(requestOrder("/v1/members", "principalId"), "Role", ["member", "owner"], ["owner", "member"]);

  await store("DELETE FROM persona_files");
  const totals: Record<string, number> = {
    "/v1/arbiters": 0,
    "/v1/connectors": 0,
    "/v1/devices": 1,
    "/v1/invitations": 0,
    "/v1/personas": 1,
    "/v1/prebuild-configurations": 0,
    "/v1/secret-sets": 1,
    "/v1/triggers": 0,
    "/v2/personas": 1,
  };
  for (const [path, total] of Object.entries(totals)) {
    const response = await harness.fetch(`${path}?withTotal=true`, { headers: { authorization: `Bearer ${DEVICE}` } });
    const page = (await response.json()) as { total?: number };
    assert.equal(page.total, total, `${path}: ${JSON.stringify(page)}`);
  }
});
