import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelProtocol, SessionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { loadedTenant } from "./harness/loaded-tenant.ts";
import { BUDGETS, COLD_CHILD_BUDGET_MS, TENANT_ID } from "./harness/world.ts";

const pageIds = (result: unknown): string[] =>
  z
    .object({ sessions: SessionSchema.array() })
    .parse(result)
    .sessions.map(({ sessionId }) => sessionId);

const PAGE_CASE = {
  kind: "Operation",
  operation: "listSessions",
  input: { tenantId: TENANT_ID, filter: { limit: 50 } },
} as const;

test("a session list page stays inside the budget and reads no more rows as the tenant grows, and an unpaged list is refused", {
  timeout: 900_000,
}, async (t) => {
  const { world, host, sessions } = await loadedTenant(t);
  await world.call("hostHello", {
    tenantId: TENANT_ID,
    hostId: host.hostId,
    heldTurnIds: [],
    boxCapacity: 100,
    usage: {
      ...BUDGETS,
      boxesWarm: 0,
      loadAverage: 0,
      memoryBudgetMib: 500_000,
      memoryAvailableMib: 500_000,
      diskBudgetMib: 20_000_000,
    },
    diskFree: { state: "NotReported" },
    now: Date.now(),
    channelProtocol: ChannelProtocol.Oldest,
  });
  await world.tick(1);
  const added: string[] = [];
  for (let at = 0; at < 60; at++) {
    const session = await world.startSession({ prompt: `page session ${at}`, tags: [] });
    added.push(session.sessionId);
  }
  const exec = t.mock.method(world.tenantSql(), "exec");
  const rowsRead = async (path: string): Promise<{ ids: string[]; rows: number }> => {
    exec.mock.resetCalls();
    const listed = await world.fetch(world.owner, "GET", path);
    assert.equal(listed.status, 200);
    const ids = SessionSchema.array()
      .parse(await listed.json())
      .map(({ sessionId }) => sessionId);
    return { ids, rows: exec.mock.calls.reduce((sum, call) => sum + (call.result?.toArray().length ?? 0), 0) };
  };
  const ordered = [...sessions.toSorted(), ...added.toSorted()];

  const first = await rowsRead("/v1/sessions?limit=50");
  assert.deepEqual(first.ids, ordered.slice(0, 50));
  const firstCold = world.childRun(await world.seeded(), PAGE_CASE);
  const ms = firstCold.ms ?? Number.POSITIVE_INFINITY;
  assert.deepEqual(pageIds(firstCold.result), ordered.slice(0, 50));
  console.log(`${ms.toFixed(2)} ms cold, ${first.rows} rows read`);
  assert.ok(ms <= COLD_CHILD_BUDGET_MS, `a page of 50 took ${ms.toFixed(2)} ms, over ${COLD_CHILD_BUDGET_MS} ms`);

  await world.tick(1);
  for (let at = 60; at < 90; at++) {
    const session = await world.startSession({ prompt: `page session ${at}`, tags: [] });
    added.push(session.sessionId);
  }
  const grown = await rowsRead("/v1/sessions?limit=50");
  assert.deepEqual(grown.ids, first.ids);
  assert.equal(grown.rows, first.rows);
  const grownCold = world.childRun(await world.seeded(), PAGE_CASE);
  const grownMs = grownCold.ms ?? Number.POSITIVE_INFINITY;
  assert.deepEqual(pageIds(grownCold.result), ordered.slice(0, 50));
  assert.ok(
    grownMs <= COLD_CHILD_BUDGET_MS,
    `a page of 50 of 100 took ${grownMs.toFixed(2)} ms, over ${COLD_CHILD_BUDGET_MS} ms`,
  );

  const unpagedHttp = await world.fetch(world.owner, "GET", "/v1/sessions");
  assert.equal(unpagedHttp.status, 400);
  const unpagedDetail = z.object({ detail: z.string() }).parse(await unpagedHttp.json()).detail;
  assert.match(unpagedDetail, /^sessions\.list refused the query: limit: .*send limit \(1 to 50\), and after set to/);
  const unpagedMcp = await world.fetch(
    world.owner,
    "POST",
    "/mcp",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tumpel_session_list", arguments: {} },
    }),
  );
  const mcpAnswer = z
    .object({ result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.literal(true) }) })
    .parse(await unpagedMcp.json());
  assert.match(
    mcpAnswer.result.content[0]?.text ?? "",
    /^tumpel_session_list refused its arguments: limit: .*send limit \(1 to 50\), and after set to/,
  );

  const paged: string[] = [];
  let page = grown.ids;
  while (page.length === 50) {
    paged.push(...page);
    page = (await rowsRead(`/v1/sessions?limit=50&after=${page.at(-1)}`)).ids;
  }
  paged.push(...page);
  assert.equal(paged.length, 100);
  assert.deepEqual(paged, [...ordered, ...added.slice(60).toSorted()]);

  const emptyPlan = JSON.stringify({
    config: { personas: [], secretSets: [], harnessPins: [], hosts: [] },
    files: [],
    expiryValues: [],
    secretValues: [],
  });
  const plan = await world.fetch(world.owner, "POST", "/v1/tenant-config/plan", emptyPlan);
  assert.equal(plan.status, 422);
  assert.ok(
    z
      .object({ detail: z.string() })
      .parse(await plan.json())
      .detail.includes(`still used by session ${paged.join(", ")}, which is neither Failed nor Archived`),
    "a config plan names every session past the first page",
  );

  const tenant = world.tenantSteps() as unknown as {
    listSessions(tenantId: string, filter: { after?: string }): Promise<unknown>;
  };
  const listSessions = tenant.listSessions.bind(tenant);
  const deleting = t.mock.method(tenant, "listSessions", (tenantId: string, filter: { after?: string }) => {
    if (filter.after !== undefined) world.tenantSql().exec("DELETE FROM sessions WHERE session_id = ?", filter.after);
    return listSessions(tenantId, filter);
  });
  const gone = await world.fetch(world.owner, "POST", "/v1/tenant-config/plan", emptyPlan);
  deleting.mock.restore();
  assert.equal(gone.status, 409);
  assert.deepEqual(z.object({ detail: z.string(), fix: z.string() }).parse(await gone.json()), {
    detail: `tenantConfigs.plan read the sessions page by page, and session ${paged[49]} was deleted before the next page`,
    fix: "Run it again",
  });

  const unknown = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50&after=no-such-session");
  assert.equal(unknown.status, 400);
  assert.match(z.object({ detail: z.string() }).parse(await unknown.json()).detail, /^after names no-such-session/);
});
