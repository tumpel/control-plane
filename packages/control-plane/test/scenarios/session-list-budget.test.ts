import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelProtocol, SessionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { loadedTenant } from "./harness/loaded-tenant.ts";
import { BUDGETS, queryPlan, TENANT_ID, tracksWork } from "./harness/world.ts";

const FIRST_PAGE_SEEKS = ["SCAN s USING INDEX sessions_created", "SCAN q USING INDEX queued_starts_created"];
const DEFAULT_FIRST_PAGE_SEEKS = ["SCAN s USING INDEX sessions_updated", "SCAN q USING INDEX queued_starts_updated"];

test("a session list page returns one row a session and reads no stored object as the tenant grows, reads the sessions and the queued starts through their created indexes, and an unpaged list is refused", {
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
  const pageRead = async (path: string) => {
    const work = tracksWork(t, world);
    const listed = await world.fetch(world.owner, "GET", path);
    const { calls, rowsReturned } = work();
    assert.equal(listed.status, 200);
    const page = SessionSchema.array().parse(await listed.json());
    const ids = page.map(({ sessionId }) => sessionId);
    const plan = queryPlan(world, work.statements);
    const seeks = plan
      .map(({ detail }) => detail)
      .filter((detail) =>
        /^(SCAN|SEARCH) (s|q) USING INDEX (sessions_created|queued_starts_created|sessions_updated|queued_starts_updated)\b/.test(
          detail,
        ),
      );
    const scans = plan
      .filter(
        ({ detail }) =>
          (/^SCAN (sessions|turns|queued_starts|s|t|q)\b/.test(detail) && !detail.includes(" USING ")) ||
          detail === "USE TEMP B-TREE FOR ORDER BY",
      )
      .map(({ detail, query }) => `${detail} in ${query.trim().split("\n")[0]}`);
    return { ids, page, work: { calls, rowsReturned, scans, seeks } };
  };
  const ordered = [...sessions.toSorted(), ...added.toSorted()];

  const firstDefault = await pageRead("/v1/sessions?limit=50");
  assert.equal(firstDefault.ids.length, 50);
  assert.deepEqual(
    firstDefault.work,
    { calls: {}, rowsReturned: 50, scans: [], seeks: DEFAULT_FIRST_PAGE_SEEKS },
    "the default order reads both tables through the updated indexes",
  );
  const boundary = firstDefault.page.at(-1);
  assert.ok(boundary);
  const cursor = `${boundary.updatedAt}:${boundary.sessionId}`;
  const secondDefault = await pageRead(`/v1/sessions?limit=50&after=${encodeURIComponent(cursor)}`);
  assert.equal(
    new Set([...firstDefault.ids, ...secondDefault.ids]).size,
    firstDefault.ids.length + secondDefault.ids.length,
    "the cursor page repeats no session",
  );
  assert.deepEqual(
    secondDefault.work,
    {
      calls: {},
      rowsReturned: secondDefault.ids.length + 1,
      scans: [],
      seeks: [
        "SEARCH s USING INDEX sessions_updated ((updated_at,session_id)<(?,?))",
        "SEARCH q USING INDEX queued_starts_updated ((updated_at,session_id)<(?,?))",
      ],
    },
    "the default cursor costs one row and both tables seek past it",
  );

  const first = await pageRead("/v1/sessions?limit=50&order=CreatedAscending");
  assert.deepEqual(first.ids, ordered.slice(0, 50));
  assert.deepEqual(first.work, { calls: {}, rowsReturned: 50, scans: [], seeks: FIRST_PAGE_SEEKS });

  await world.tick(1);
  for (let at = 60; at < 90; at++) {
    const session = await world.startSession({ prompt: `page session ${at}`, tags: [] });
    added.push(session.sessionId);
  }
  const grown = await pageRead("/v1/sessions?limit=50&order=CreatedAscending");
  assert.deepEqual(grown.ids, first.ids);
  assert.deepEqual(grown.work, first.work);
  const next = await pageRead(`/v1/sessions?limit=50&order=CreatedAscending&after=${grown.ids.at(-1)}`);
  assert.deepEqual(next.ids, [...ordered, ...added.slice(60).toSorted()].slice(50, 100));
  assert.deepEqual(
    next.work,
    {
      calls: {},
      rowsReturned: 51,
      scans: [],
      seeks: [
        "SEARCH s USING INDEX sessions_created (created_at>?)",
        "SEARCH q USING INDEX queued_starts_created ((created_at,session_id)>(?,?))",
      ],
    },
    "the cursor costs one row and both tables seek past it",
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
    page = (await pageRead(`/v1/sessions?limit=50&order=CreatedAscending&after=${page.at(-1)}`)).ids;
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
    if (filter.after !== undefined) {
      const sessionId = filter.after.slice(filter.after.indexOf(":") + 1);
      world.tenantSql().exec("DELETE FROM sessions WHERE session_id = ?", sessionId);
    }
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

  host.report({ memoryHeldMib: 1_000_000 });
  await host.beats();
  for (let at = 0; at < 30; at++) {
    const queued = z
      .object({ started: z.object({ started: z.object({ session: SessionSchema }) }) })
      .parse(await world.tryStartSession({ prompt: `queued session ${at}`, tags: [] }));
    assert.equal(queued.started.started.session.state, "Queued");
  }
  const queuedPage = await pageRead("/v1/sessions?limit=50&order=CreatedAscending");
  assert.deepEqual(queuedPage.ids, paged.toSpliced(49, 1).slice(0, 50));
  assert.deepEqual(
    queuedPage.work,
    { calls: {}, rowsReturned: 110, scans: [], seeks: FIRST_PAGE_SEEKS },
    "the queued starts cost at most a page: up to 50 queued rows and one start read each",
  );
  const queuedDefault = await pageRead("/v1/sessions?limit=50");
  assert.deepEqual(
    queuedDefault.work,
    { calls: {}, rowsReturned: 110, scans: [], seeks: DEFAULT_FIRST_PAGE_SEEKS },
    "the default order with queued starts present seeks both updated indexes instead of sorting a correlated MAX",
  );
});
