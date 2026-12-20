import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionSchema, StoredTurnOfferSchema } from "@tumpel/schemas";
import { SessionPageSchema } from "@tumpel/session-list-schemas";
import { z } from "zod";
import { HOLDS_CHANNEL_PROTOCOL } from "../../src/channel/control.ts";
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
    channelProtocol: HOLDS_CHANNEL_PROTOCOL - 1,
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
    const { items: page } = SessionPageSchema.parse(await listed.json());
    const ids = page.map(({ sessionId }) => sessionId);
    const countStatements = work.statements.filter(({ query }) =>
      query.trimStart().toLowerCase().startsWith("select (select count(*)"),
    );
    assert.equal(countStatements.length, 1);
    const countPlan = queryPlan(world, countStatements).map(({ detail }) => detail);
    assert.deepEqual(
      countPlan.filter((detail) => /^SCAN (s|q|t|v|sessions|queued_starts|turns)\b/.test(detail)),
      ["SCAN s USING COVERING INDEX sqlite_autoindex_sessions_1", "SCAN q"],
    );
    assert.ok(countPlan.includes("SEARCH v USING INDEX turns_session (session_id=?)"));
    const plan = queryPlan(
      world,
      work.statements.filter((statement) => !countStatements.includes(statement)),
    );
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
    return { ids, page, work: { calls, rowsReturned: rowsReturned - 1, scans, seeks } };
  };
  const ordered = [...sessions.toSorted(), ...added.toSorted()];

  const firstDefault = await pageRead("/v1/sessions?limit=50");
  assert.equal(firstDefault.ids.length, 50);
  assert.deepEqual(
    firstDefault.work,
    { calls: {}, rowsReturned: 51, scans: [], seeks: DEFAULT_FIRST_PAGE_SEEKS },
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
      rowsReturned: secondDefault.ids.length,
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
  assert.deepEqual(first.work, { calls: {}, rowsReturned: 51, scans: [], seeks: FIRST_PAGE_SEEKS });

  await world.tick(1);
  for (let at = 60; at < 90; at++) {
    const session = await world.startSession({ prompt: `page session ${at}`, tags: [] });
    added.push(session.sessionId);
  }
  const grown = await pageRead("/v1/sessions?limit=50&order=CreatedAscending");
  assert.deepEqual(grown.ids, first.ids);
  assert.deepEqual(grown.work, first.work);
  const grownBoundary = grown.page.at(-1);
  assert.ok(grownBoundary);
  const next = await pageRead(
    `/v1/sessions?limit=50&order=CreatedAscending&after=${encodeURIComponent(`${grownBoundary.createdAt}:${grownBoundary.sessionId}`)}`,
  );
  assert.deepEqual(next.ids, [...ordered, ...added.slice(60).toSorted()].slice(50, 100));
  assert.deepEqual(
    next.work,
    {
      calls: {},
      rowsReturned: 50,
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
  let page = grown.page;
  while (page.length === 50) {
    paged.push(...page.map(({ sessionId }) => sessionId));
    const last = page.at(-1);
    assert.ok(last);
    page = (
      await pageRead(
        `/v1/sessions?limit=50&order=CreatedAscending&after=${encodeURIComponent(`${last.createdAt}:${last.sessionId}`)}`,
      )
    ).page;
  }
  paged.push(...page.map(({ sessionId }) => sessionId));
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

  const pageOne = await pageRead("/v1/sessions?limit=50&order=CreatedAscending");
  const offered = host
    .received("TurnOffer")
    .find((message) => message.type === "TurnOffer" && pageOne.ids.includes(message.sessionId));
  assert.ok(offered, "the first page includes a session with an outstanding offer");
  const victimOffer = StoredTurnOfferSchema.parse(offered);
  const victimId = victimOffer.sessionId;
  await host.claims(victimOffer);
  await host.finishes(victimOffer);
  await world.settle();
  const deleted = await world.fetch(world.owner, "DELETE", `/v1/sessions/${victimId}`);
  assert.equal(deleted.status, 204, await deleted.clone().text());
  const pageOneBoundary = pageOne.page.at(-1);
  assert.ok(pageOneBoundary);
  const pageTwo = await pageRead(
    `/v1/sessions?limit=50&order=CreatedAscending&after=${encodeURIComponent(`${pageOneBoundary.createdAt}:${pageOneBoundary.sessionId}`)}`,
  );
  assert.ok(!pageTwo.ids.includes(victimId), "the deleted session does not come back on the next page");
  assert.equal(
    new Set([...pageOne.ids, ...pageTwo.ids]).size,
    pageOne.ids.length + pageTwo.ids.length,
    "a session deleted between two real list requests neither repeats nor breaks the cursor page",
  );

  const unknown = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50&after=no-such-session");
  assert.equal(unknown.status, 400);
  assert.match(
    z.object({ detail: z.string() }).parse(await unknown.json()).detail,
    /^sessions\.list refused the query: after: .*must match pattern/,
    "the pinned schema refuses a bare session ID instead of a <key>:<sessionId> cursor",
  );

  host.report({ memoryHeldMib: 1_000_000 });
  await host.beats();
  for (let at = 0; at < 30; at++) {
    const queued = z
      .object({ started: z.object({ started: z.object({ session: SessionSchema }) }) })
      .parse(await world.tryStartSession({ prompt: `queued session ${at}`, tags: [] }));
    assert.equal(queued.started.started.session.state, "Queued");
  }
  const queuedPage = await pageRead("/v1/sessions?limit=50&order=CreatedAscending");
  assert.deepEqual(queuedPage.ids, paged.filter((id) => id !== victimId).slice(0, 50));
  assert.deepEqual(
    queuedPage.work,
    { calls: {}, rowsReturned: 111, scans: [], seeks: FIRST_PAGE_SEEKS },
    "the queued starts cost at most a page: up to 51 queued rows and one start read each",
  );
  const queuedDefault = await pageRead("/v1/sessions?limit=50");
  assert.deepEqual(
    queuedDefault.work,
    { calls: {}, rowsReturned: 111, scans: [], seeks: DEFAULT_FIRST_PAGE_SEEKS },
    "the default order with queued starts present seeks both updated indexes instead of sorting a correlated MAX",
  );
  const queuedBoundary = queuedDefault.page.at(-1);
  assert.ok(queuedBoundary);
  const queuedNext = await pageRead(
    `/v1/sessions?limit=50&after=${encodeURIComponent(`${queuedBoundary.updatedAt}:${queuedBoundary.sessionId}`)}`,
  );
  assert.equal(queuedNext.ids.length, 50);
  assert.deepEqual(queuedNext.work.calls, {});
  assert.deepEqual(queuedNext.work.scans, []);
  assert.deepEqual(
    queuedNext.work.seeks,
    [
      "SEARCH s USING INDEX sessions_updated ((updated_at,session_id)<(?,?))",
      "SEARCH q USING INDEX queued_starts_updated ((updated_at,session_id)<(?,?))",
    ],
    "the default order with queued starts present seeks both updated indexes past the cursor",
  );
  assert.ok(
    queuedNext.work.rowsReturned >= queuedNext.ids.length && queuedNext.work.rowsReturned <= 81,
    "the cursor page reads at most one row per candidate: 51 placed and up to 30 queued",
  );
});
