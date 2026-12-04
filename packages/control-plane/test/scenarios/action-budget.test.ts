import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ChannelProtocol, HostFrameSchema, SessionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { turnCredentialSeconds } from "../../src/settings.ts";
import { TENANT_OPERATIONS } from "../../src/tenant-api.ts";
import { BUDGETS, type Host, PRINCIPAL_ID, TENANT_ID, UNMETERED, World } from "./harness/world.ts";

const BUDGET_MS = 30;
const WARM_UPS = 8;
const RUNS = 5;
const CHILD_OPERATIONS = new Set(["listEvents", "listSessions"]);
const PAGE_CASE = {
  kind: "Operation",
  operation: "listSessions",
  input: { tenantId: TENANT_ID, filter: { limit: 50 } },
} as const;

type Def = { type: string } & Record<string, unknown>;
type Known = Record<string, unknown>;

const STRINGS = [
  "x",
  "00000000-0000-4000-8000-000000000000",
  "https://scenario.test/x",
  "2026-11-21T11:00:00.000Z",
  "a".repeat(64),
  "x@scenario.test",
  "main",
  "A",
  "gh/acme/app",
  "a".repeat(87),
  ".github/workflows/ci.yml",
  "tenant_abc",
  "a".repeat(22),
];

const defOf = (schema: unknown): Def => (schema as { _zod: { def: Def } })._zod.def;

const generate = (schema: unknown, known: Known, key: string): unknown => {
  const def = defOf(schema);
  const accepts = (value: unknown) => (schema as z.ZodType).safeParse(value).success;
  const first = (candidates: unknown[]) => {
    const found = candidates.find(accepts);
    if (found === undefined) throw new Error(`no value for ${def.type} at ${key}`);
    return found;
  };
  if (key in known && accepts(known[key])) return known[key];
  switch (def.type) {
    case "string":
      return first(STRINGS);
    case "number":
    case "int": {
      const limits = ((def.checks ?? []) as { _zod: { def: { value?: unknown } } }[]).flatMap((check) => {
        const value = check._zod.def.value;
        return typeof value === "number" ? [value, value + 1, value - 1] : [];
      });
      return first([...limits, 1, 0, 2, 8, 100, 1024, 4096, 65536, Date.now()]);
    }
    case "boolean":
      return first([true, false]);
    case "enum":
      return Object.values(def.entries as Record<string, unknown>)[0];
    case "literal":
      return (def.values as unknown[])[0];
    case "null":
      return null;
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [name, field] of Object.entries(def.shape as Record<string, unknown>)) {
        if (defOf(field).type === "optional") continue;
        out[name] = generate(field, known, name);
      }
      return out;
    }
    case "array": {
      if (accepts([])) return [];
      return [generate(def.element, known, key)];
    }
    case "record":
      return {};
    case "optional":
      return generate(def.innerType, known, key);
    case "nullable":
      return generate(def.innerType, known, key);
    case "default":
    case "readonly":
    case "catch":
    case "nonoptional":
      return generate(def.innerType, known, key);
    case "pipe":
      return generate(def.in, known, key);
    case "lazy":
      return generate((def.getter as () => unknown)(), known, key);
    case "union": {
      for (const option of def.options as unknown[]) {
        const value = generate(option, known, key);
        if (accepts(value)) return value;
      }
      throw new Error(`no union member accepts a generated value at ${key}`);
    }
    case "intersection":
      return { ...(generate(def.left, known, key) as object), ...(generate(def.right, known, key) as object) };
    default:
      return first([undefined, null, {}, [], "x", 1]);
  }
};

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

type Timing = { median: number; first: number };

const measured = async (action: () => Promise<number>): Promise<Timing> => {
  const first = await action();
  for (let at = 0; at < WARM_UPS; at++) await action();
  const runs: number[] = [];
  for (let at = 0; at < RUNS; at++) runs.push(await action());
  return { median: median(runs), first };
};

const SESSIONS = 10;
const TURNS_PER_SESSION = 50;
const LINES_PER_TURN = 10;
const LONG_TRANSCRIPT_LINES = 2000;
const SUBSCRIPTIONS_PER_SESSION = 2;
const CHUNK_BYTES = 65_536;
const DIGESTS_PER_PART = 500;
const TREE_CHUNKS = 5000;
const RESTORED_CHUNKS = 200_000;
const RESULT = '{"type":"result","subtype":"success","is_error":false}';

type Placement = { digest: string; packDigest: string; offset: number; length: number };

const RestoreReplySchema = z.object({
  reply: z.object({
    type: z.literal("RestoreDownloads"),
    packs: z.array(z.object({ packDigest: z.string(), url: z.string() })),
  }),
});

const partsOf = (chunks: Placement[]): Placement[][] =>
  Array.from({ length: Math.ceil(chunks.length / DIGESTS_PER_PART) }, (_, at) =>
    chunks.slice(at * DIGESTS_PER_PART, (at + 1) * DIGESTS_PER_PART),
  );

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const tree = (count: number): Placement[] =>
  Array.from({ length: count }, (_, at) => ({
    digest: sha256(`tree chunk ${at}`),
    packDigest: sha256(`tree pack ${Math.floor(at / DIGESTS_PER_PART)}`),
    offset: (at % DIGESTS_PER_PART) * CHUNK_BYTES,
    length: CHUNK_BYTES,
  }));

const storesTree = async (world: World, host: Host, sessionId: string, chunks: Placement[]): Promise<Placement> => {
  const request = z
    .object({ snapshotId: z.string(), sessionId: z.string(), storageKey: z.string() })
    .parse(host.take("SnapshotRequest"));
  assert.equal(request.sessionId, sessionId);
  for (let at = 0; at * DIGESTS_PER_PART < chunks.length; at++) {
    const part = chunks.slice(at * DIGESTS_PER_PART, (at + 1) * DIGESTS_PER_PART);
    const packDigest = part[0]?.packDigest ?? "";
    await host.says({
      type: "SnapshotChunks",
      snapshotId: request.snapshotId,
      part: at + 1,
      digests: part.map((chunk) => chunk.digest),
    });
    const answer = z.object({ reply: z.object({ uploads: z.array(z.object({ packDigest: z.string() })) }) }).parse(
      await host.says({
        type: "SnapshotPacks",
        snapshotId: request.snapshotId,
        part: at + 1,
        packs: [{ packDigest, sizeBytes: part.length * CHUNK_BYTES }],
        chunks: part,
        reusedPackDigests: [],
      }),
    );
    for (const upload of answer.reply.uploads) await world.store.put(`${TENANT_ID}/packs/${upload.packDigest}`, "pack");
  }
  const manifest = JSON.stringify({
    entries: [
      {
        kind: "File",
        path: "tree",
        mode: 420,
        uid: 0,
        gid: 0,
        mtimeSeconds: 0,
        mtimeNanos: 0,
        sizeBytes: chunks.length * CHUNK_BYTES,
        chunks,
      },
    ],
  });
  const digest = sha256(manifest);
  const root = { digest, packDigest: digest, offset: 0, length: manifest.length };
  await world.store.put(`${TENANT_ID}/packs/${digest}`, manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [root] }));
  await host.says({
    type: "SnapshotPacks",
    snapshotId: request.snapshotId,
    part: Math.ceil(chunks.length / DIGESTS_PER_PART) + 1,
    packs: [{ packDigest: digest, sizeBytes: manifest.length }],
    chunks: [root],
    reusedPackDigests: [],
  });
  await host.says({
    type: "SnapshotDone",
    snapshotId: request.snapshotId,
    uploadedBytes: chunks.length * CHUNK_BYTES,
    chunkCount: chunks.length,
  });
  return root;
};

const releasesBoxes = async (host: Host): Promise<void> => {
  while (host.received("BoxTeardown").length > 0) {
    const teardown = z.object({ sessionId: z.string(), boxId: z.string() }).parse(host.take("BoxTeardown"));
    await host.says({ type: "BoxGone", sessionId: teardown.sessionId, boxId: teardown.boxId });
  }
};

const camel = (column: string): string => column.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

const loadedIds = (world: World): Known => {
  const found: Known = {};
  for (const sql of [world.tenantSql(), world.db.sql]) {
    const tables = z
      .array(z.object({ name: z.string() }))
      .parse(sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").toArray());
    for (const { name: table } of tables) {
      const columns = z.array(z.object({ name: z.string() })).parse(sql.exec(`PRAGMA table_info(${table})`).toArray());
      for (const { name: column } of columns) {
        const key = camel(column);
        if (key in found || !/(Id|Digest|Seq|Hash)$/.test(key)) continue;
        const [row] = sql.exec(`SELECT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL LIMIT 1`).toArray();
        if (row !== undefined) found[key] = row.value;
      }
    }
  }
  return found;
};

const seeded = async (t: { after(fn: () => void): void }) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.call("hostHello", {
    tenantId: TENANT_ID,
    hostId: host.hostId,
    heldTurnIds: [],
    boxCapacity: 64,
    usage: { boxesWarm: 0, loadAverage: 0, memoryAvailableMib: 30000, ...BUDGETS },
    now: Date.now(),
    channelProtocol: ChannelProtocol.Oldest,
  });
  const lineSeqs = new Map<string, number>();
  const runTurn = async (sessionId: string, lines: number, chunks: Placement[] | null): Promise<void> => {
    const offer = host.takeOffer();
    await host.claims(offer);
    const first = lineSeqs.get(sessionId) ?? 0;
    for (let at = 1; at <= lines; at++) {
      await host.says({
        type: "TurnLines",
        turnId: offer.turnId,
        firstLineSeq: first + at,
        lines: [`{"type":"assistant","n":${first + at}}`],
      });
    }
    const last = first + lines + 1;
    lineSeqs.set(sessionId, last);
    await host.says({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: last, lines: [RESULT] });
    await host.says({
      type: "TurnComplete",
      turnId: offer.turnId,
      lastLineSeq: last,
      completedAt: new Date(Date.now()).toISOString(),
    });
    if (chunks === null) await host.answersSnapshot(sessionId);
    else await storesTree(world, host, sessionId, chunks);
    await releasesBoxes(host);
  };
  await world.holdsAgentCredentials();
  const sessions: string[] = [];
  for (let at = 0; at < SESSIONS; at++) {
    const session = await world.startSession({
      prompt: `budget session ${at}`,
      tags: at === 0 ? ["role:foreman"] : [],
    });
    sessions.push(session.sessionId);
    await runTurn(session.sessionId, at === 0 ? LONG_TRANSCRIPT_LINES : LINES_PER_TURN, null);
    for (let turn = 1; turn < TURNS_PER_SESSION; turn++) {
      await world.sendTurn(session.sessionId, `turn ${turn}`);
      const last = at === 0 && turn === TURNS_PER_SESSION - 1;
      await runTurn(session.sessionId, LINES_PER_TURN, last ? tree(TREE_CHUNKS) : null);
    }
  }
  for (const [at, sessionId] of sessions.entries()) {
    const session = await world.session(sessionId);
    const enabled = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/personas/${session.personaId}`,
      JSON.stringify({ tumpelMcp: true }),
    );
    assert.equal(enabled.status, 200);
    for (let each = 0; each < SUBSCRIPTIONS_PER_SESSION; each++) {
      await world.subscribe(session, {
        prompt: `hand out step ${each}`,
        goal: "the epic is merged",
        events: ["TurnFailed"],
        crewTags: [`crew:${at}-${each}`],
      });
    }
  }
  const known: Known = { ...loadedIds(world), tenantId: TENANT_ID, principalId: PRINCIPAL_ID, now: Date.now() };
  const events = z
    .array(z.object({ total: z.number() }))
    .parse(world.tenantSql().exec("SELECT count(*) AS total FROM events").toArray());
  console.log(`seeded ${sessions.length} sessions, ${events[0]?.total ?? 0} events`);
  return { world, known, host, sessions };
};

test("a host of the tenant gets the restore URLs of a 200000-chunk snapshot with no offered turn or open window, each part within the budget on a restarted tenant", {
  timeout: 900_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const chunks = tree(RESTORED_CHUNKS);
  const session = await world.startSession({ prompt: "build the large tree", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const root = await storesTree(world, host, session.sessionId, chunks);
  await releasesBoxes(host);
  const lost = chunks.at(-1)?.packDigest ?? "";
  await world.store.delete(`${TENANT_ID}/packs/${lost}`);
  await world.tick(turnCredentialSeconds(world.settings) * 1000);
  await world.restartTenant();

  const asked = [[root], ...partsOf(chunks)];
  const spent: number[] = [];
  for (const [at, part] of asked.entries()) {
    const input = {
      tenantId: TENANT_ID,
      hostId: host.hostId,
      message: { type: "RestoreChunks", turnId: offer.turnId, part: at + 1, chunks: part },
    };
    spent.push(await world.computeMs("hostMessage", input));
    const { reply } = RestoreReplySchema.parse(await world.call("hostMessage", input));
    const packs = [...new Set(part.map((chunk) => chunk.packDigest))].filter((packDigest) => packDigest !== lost);
    assert.deepEqual(
      reply.packs.map((pack) => pack.packDigest),
      packs,
      `part ${at + 1}`,
    );
    for (const pack of reply.packs) assert.match(pack.url, new RegExp(`/packs/${pack.packDigest}`));
  }
  console.log(`first part ${spent[0]?.toFixed(2)} ms, slowest ${Math.max(...spent).toFixed(2)} ms`);
  const over = spent.flatMap((ms, at) => (ms > BUDGET_MS ? [`part ${at + 1}: ${ms.toFixed(2)} ms`] : []));
  assert.deepEqual(over, [], `RestoreChunks parts over ${BUDGET_MS} ms of compute`);
});

test("a session list page stays inside the budget and reads no more rows as the tenant grows, and an unpaged list is refused", {
  timeout: 900_000,
}, async (t) => {
  const { world, host, sessions } = await seeded(t);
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
      diskBudgetMib: 5_000_000,
    },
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
  const ms = world.childMs(await world.seeded(), PAGE_CASE) ?? Number.POSITIVE_INFINITY;
  console.log(`${ms.toFixed(2)} ms cold, ${first.rows} rows read`);
  assert.ok(ms <= BUDGET_MS, `a page of 50 took ${ms.toFixed(2)} ms`);

  await world.tick(1);
  for (let at = 60; at < 90; at++) {
    const session = await world.startSession({ prompt: `page session ${at}`, tags: [] });
    added.push(session.sessionId);
  }
  const grown = await rowsRead("/v1/sessions?limit=50");
  assert.deepEqual(grown.ids, first.ids);
  assert.equal(grown.rows, first.rows);
  const grownMs = world.childMs(await world.seeded(), PAGE_CASE) ?? Number.POSITIVE_INFINITY;
  assert.ok(grownMs <= BUDGET_MS, `a page of 50 of 100 took ${grownMs.toFixed(2)} ms`);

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

test("a cold session list page of 50 on a tenant of 1400 sessions stays inside the budget and returns each session's last turn image and prebuild layer", {
  timeout: 900_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const claimed = await world.startSession({ prompt: "boot the copied session", tags: ["crew:copied"] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const sql = world.tenantSql();
  const copy = (table: string, key: string, from: string, replace: Record<string, string>) => {
    const columns = z
      .array(z.object({ name: z.string() }))
      .parse(sql.exec(`SELECT name FROM pragma_table_info('${table}')`).toArray())
      .map(({ name }) => name);
    sql.exec(
      `INSERT INTO ${table} (${columns.join(", ")}) SELECT ${columns.map((name) => (replace[name] === undefined ? name : "?")).join(", ")} FROM ${table} WHERE ${key} = ?`,
      ...columns.flatMap((name) => replace[name] ?? []),
      from,
    );
  };
  const fullDigest = "f".repeat(64);
  const copies: { sessionId: string; image: "Full" | "Layered" | "None"; layered: boolean }[] = [];
  for (let at = 0; at < 1399; at++) {
    const sessionId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    copy("sessions", "session_id", claimed.sessionId, { session_id: sessionId });
    sql.exec("UPDATE sessions SET created_at = created_at + ? WHERE session_id = ?", at + 1, sessionId);
    copy("session_tags", "session_id", claimed.sessionId, { session_id: sessionId });
    copy("session_layer_absences", "session_id", claimed.sessionId, { session_id: sessionId });
    copy("turns", "turn_id", offer.turnId, { turn_id: turnId, session_id: sessionId });
    copy("turn_layered_images", "turn_id", offer.turnId, { turn_id: turnId });
    const image = at % 5 === 4 ? "None" : at % 2 === 1 ? "Full" : "Layered";
    if (image !== "Layered") sql.exec("DELETE FROM turn_layered_images WHERE turn_id = ?", turnId);
    if (image === "Full") {
      sql.exec(
        "INSERT INTO turn_full_images (turn_id, guest_image_digest, created_at) VALUES (?, ?, ?)",
        turnId,
        fullDigest,
        Date.now(),
      );
    }
    const layered = at % 3 !== 2;
    if (!layered) sql.exec("DELETE FROM session_layer_absences WHERE session_id = ?", sessionId);
    copies.push({ sessionId, image, layered });
  }
  const read = async (path: string) => {
    const answer = await world.fetch(world.owner, "GET", path);
    assert.equal(answer.status, 200, path);
    return answer.json();
  };
  const original = SessionSchema.parse(await read(`/v1/sessions/${claimed.sessionId}`));
  assert.equal(original.lastTurnImage?.kind, "Layered");
  assert.equal(original.prebuildLayer?.layer === "None" && original.prebuildLayer.reason, "NoPrebuild");
  const expected = new Map([
    [claimed.sessionId, { lastTurnImage: original.lastTurnImage, prebuildLayer: original.prebuildLayer }],
    ...copies.map(
      ({ sessionId, image, layered }) =>
        [
          sessionId,
          {
            lastTurnImage: {
              Full: { kind: "Full", guestImageDigest: fullDigest },
              Layered: original.lastTurnImage,
              None: undefined,
            }[image],
            prebuildLayer: layered ? original.prebuildLayer : undefined,
          },
        ] as const,
    ),
  ]);
  const ordered = [...expected.keys()];

  const ms = world.childMs(await world.seeded(), PAGE_CASE) ?? Number.POSITIVE_INFINITY;
  const page = SessionSchema.array().parse(await read("/v1/sessions?limit=50"));
  console.log(`a cold page of 50 of 1400 sessions took ${ms.toFixed(2)} ms`);
  assert.deepEqual(
    page.map(({ sessionId }) => sessionId),
    ordered.slice(0, 50),
  );
  assert.deepEqual(
    page.map(({ sessionId, lastTurnImage, prebuildLayer, tags }) => ({
      sessionId,
      lastTurnImage,
      prebuildLayer,
      tags,
    })),
    ordered.slice(0, 50).map((sessionId) => ({ sessionId, ...expected.get(sessionId), tags: ["crew:copied"] })),
  );
  for (const session of page)
    assert.deepEqual(session, SessionSchema.parse(await read(`/v1/sessions/${session.sessionId}`)));
  assert.ok(ms <= BUDGET_MS, `a cold page of 50 of 1400 sessions took ${ms.toFixed(2)} ms`);
});

const DESTRUCTIVE = /^(delete|archive|forget|revoke|remove|stop|cancel|clear|purge|disconnect|restore)/;

type Result = { label: string; timing: Timing };

const timed = async (
  world: World,
  name: string,
  build: () => unknown,
  results: Result[],
  broken: string[],
  label = name,
): Promise<void> => {
  const failed = (error: unknown) => broken.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  let input: unknown;
  try {
    input = build();
  } catch (error) {
    failed(error);
    return;
  }
  const cold = async (): Promise<Timing> => {
    const ms = world.childMs(await world.seeded(), { kind: "Operation", operation: name, input });
    return { median: ms ?? Number.POSITIVE_INFINITY, first: ms ?? Number.POSITIVE_INFINITY };
  };
  const timing = await (CHILD_OPERATIONS.has(name) ? cold() : measured(() => world.computeMs(name, input))).catch(
    (error: unknown) => {
      failed(error);
      return null;
    },
  );
  if (timing !== null) results.push({ label, timing });
};

test("every Tenant API operation and host frame computes within the 30 ms budget on a loaded tenant", {
  timeout: 900_000,
}, async (t) => {
  const { world, known } = await seeded(t);
  const results: Result[] = [];
  const broken: string[] = [];
  const operations = Object.entries(TENANT_OPERATIONS)
    .filter(([name]) => name !== "hostMessage")
    .sort(([a], [b]) => Number(DESTRUCTIVE.test(a)) - Number(DESTRUCTIVE.test(b)));
  for (const [name, operation] of operations) {
    await timed(world, name, () => generate(operation.input, known, name), results, broken);
  }
  const members = (defOf(HostFrameSchema.shape.message).getter as () => unknown)();
  for (const option of defOf(members).options as unknown[]) {
    const type = String((defOf((defOf(option).shape as Record<string, unknown>).type).values as unknown[])[0]);
    if (["TelemetryBatch", "TurnLine"].includes(type)) continue;
    const operation =
      type === "SupervisorUpdateStep" || type === "SupervisorUpdateFailed" ? "supervisorUpdate" : "hostMessage";
    await timed(
      world,
      operation,
      () => {
        const message = generate(option, known, "message");
        if (operation === "supervisorUpdate") return { hostId: known.hostId, message };
        return { tenantId: TENANT_ID, hostId: known.hostId, message };
      },
      results,
      broken,
      `frame ${type}`,
    );
  }
  results.sort((a, b) => b.timing.median - a.timing.median);
  for (const { label, timing } of results) {
    console.log(
      `${timing.median.toFixed(2).padStart(8)} ms median  ${timing.first.toFixed(2).padStart(8)} ms first  ${label}`,
    );
  }
  const over = results.filter(({ timing }) => timing.median > BUDGET_MS).map(({ label }) => label);
  assert.deepEqual(over, [], `actions over ${BUDGET_MS} ms of compute`);
  assert.deepEqual(broken, [], `actions the test could not run:\n${broken.join("\n")}`);
});

test("a chunk ask after a restart stays inside the budget, whatever the size of the previous snapshot", {
  timeout: 900_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.holdsAgentCredentials();
  const session = await world.startSession({ prompt: "build a large tree", tags: [] });
  const chunks = tree(200_000);
  const first = host.takeOffer();
  await host.claims(first);
  await host.completes(first);
  await storesTree(world, host, session.sessionId, chunks);
  await releasesBoxes(host);
  await world.sendTurn(session.sessionId, "change one file");
  const second = host.takeOffer();
  await host.claims(second);
  await host.completes(second);
  const request = z.object({ snapshotId: z.string() }).parse(host.received("SnapshotRequest").at(-1));

  await world.restartTenant();
  const ms = await world.computeMs("hostMessage", {
    tenantId: TENANT_ID,
    hostId: host.hostId,
    message: {
      type: "SnapshotChunks",
      snapshotId: request.snapshotId,
      part: 1,
      digests: chunks.slice(0, DIGESTS_PER_PART).map((chunk) => chunk.digest),
    },
  });
  console.log(`${ms.toFixed(2)} ms for the first chunk ask after a restart`);
  assert.ok(ms <= BUDGET_MS, `the first chunk ask after a restart took ${ms.toFixed(2)} ms`);
});

const MIB = 1_048_576;
const CHUNKS_PER_PACK = 16;
const R2_LATENCY_MS = 25;
const MAX_INDEX_BYTES = 3_014_672;

const ChunkCheckReplySchema = z.object({
  reply: z.object({
    type: z.literal("SnapshotChunkCheckHeld"),
    snapshotId: z.string(),
    check: z.number(),
    held: z.array(z.unknown()),
  }),
});

const streamChunks = (count: number): Placement[] =>
  Array.from({ length: count }, (_, at) => ({
    digest: sha256(`stream chunk ${at}`),
    packDigest: sha256(`stream pack ${Math.floor(at / CHUNKS_PER_PACK)}`),
    offset: (at % CHUNKS_PER_PACK) * MIB,
    length: MIB,
  }));

const indexOf = (chunks: Placement[]): Uint8Array => {
  const packs = [...new Set(chunks.map((chunk) => chunk.packDigest))].sort();
  const records = chunks.toSorted((a, b) => (a.digest < b.digest ? -1 : 1));
  const bytes = new Uint8Array(16 + packs.length * 32 + records.length * 44);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("TPIX"), 0);
  view.setUint32(4, 1, true);
  view.setUint32(8, packs.length, true);
  view.setUint32(12, records.length, true);
  for (const [at, pack] of packs.entries()) bytes.set(Buffer.from(pack, "hex"), 16 + at * 32);
  for (const [at, record] of records.entries()) {
    const start = 16 + packs.length * 32 + at * 44;
    bytes.set(Buffer.from(record.digest, "hex"), start);
    view.setUint32(start + 32, packs.indexOf(record.packDigest), true);
    view.setUint32(start + 36, record.offset, true);
    view.setUint32(start + 40, record.length, true);
  }
  return bytes;
};

const storageKeyOf = (world: World, sessionId: string): string =>
  z
    .object({ storage_key: z.string() })
    .parse(
      world
        .tenantSql()
        .exec("SELECT storage_key FROM snapshots WHERE session_id = ? ORDER BY snapshot_seq DESC LIMIT 1", sessionId)
        .one(),
    ).storage_key;

for (const entries of [2_098, 32_768, 65_536]) {
  test(`a chunk check of 100 digests over a ${entries}-entry .idx gets its 60 held placements from one GET within the budget on a restarted tenant`, {
    timeout: 900_000,
  }, async (t) => {
    const world = await World.open({ limits: UNMETERED });
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });
    await world.holdsAgentCredentials();
    const session = await world.startSession({ prompt: "build a stream snapshot", tags: [] });
    const first = host.takeOffer();
    await host.claims(first);
    await host.completes(first);
    await storesTree(world, host, session.sessionId, tree(10));
    await releasesBoxes(host);
    const chunks = streamChunks(entries);
    await world.store.put(`${storageKeyOf(world, session.sessionId)}.idx`, indexOf(chunks));
    await world.sendTurn(session.sessionId, "change one file");
    const second = host.takeOffer();
    await host.claims(second);
    await host.completes(second);
    const request = z.object({ snapshotId: z.string() }).parse(host.received("SnapshotRequest").at(-1));
    const held = Array.from({ length: 60 }, (_, at) => chunks[Math.floor((at * entries) / 60)] as Placement);
    const unheld = streamChunks(entries + 40).slice(entries);
    const asked = [...held.slice(0, 30), ...unheld, ...held.slice(30)];

    await world.restartTenant();
    world.store.latencyMs = R2_LATENCY_MS;
    const input = {
      tenantId: TENANT_ID,
      hostId: host.hostId,
      message: {
        type: "SnapshotChunkCheck",
        snapshotId: request.snapshotId,
        check: 1,
        digests: asked.map((chunk) => chunk.digest),
      },
    };
    const gets = world.store.gets;
    const started = performance.now();
    const cpu = await world.computeMs("hostMessage", input);
    const wall = performance.now() - started;
    assert.equal(world.store.gets - gets, 1, "one GET of the whole .idx");
    console.log(`${entries} entries: ${cpu.toFixed(2)} ms CPU, ${wall.toFixed(2)} ms wall, cold`);
    assert.ok(cpu <= BUDGET_MS, `the first chunk check after a restart took ${cpu.toFixed(2)} ms`);
    const { reply } = ChunkCheckReplySchema.parse(await world.call("hostMessage", input));
    assert.deepEqual(reply, { type: "SnapshotChunkCheckHeld", snapshotId: request.snapshotId, check: 1, held });
  });
}

const NO_INDEX = "the session's previous snapshot has no chunk index, so this snapshot uploads its chunks";

test("a chunk check without the previous snapshot's .idx is refused once, and the snapshot stores with every chunk uploaded", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });
  await world.holdsAgentCredentials();
  const session = await world.startSession({ prompt: "build a tree", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.completes(first);
  const chunks = tree(250);
  await storesTree(world, host, session.sessionId, chunks);
  await releasesBoxes(host);
  await world.sendTurn(session.sessionId, "change one file");
  const second = host.takeOffer();
  await host.claims(second);
  await host.completes(second);
  const request = z
    .object({ snapshotId: z.string(), storageKey: z.string() })
    .parse(host.received("SnapshotRequest").at(-1));

  let checks = 0;
  let refusal = "";
  for (let at = 0; at * 100 < chunks.length && refusal === ""; at++) {
    checks += 1;
    const digests = chunks.slice(at * 100, (at + 1) * 100).map((chunk) => chunk.digest);
    await host
      .says({ type: "SnapshotChunkCheck", snapshotId: request.snapshotId, check: at + 1, digests })
      .catch((error: Error) => {
        refusal = error.message;
      });
  }
  assert.equal(checks, 1);
  assert.equal(refusal, `the control plane refused SnapshotChunkCheck: ${NO_INDEX}`);
  await storesTree(world, host, session.sessionId, chunks);
  assert.equal(storageKeyOf(world, session.sessionId), request.storageKey);
});

test("the chunk check answers from the previous snapshot's .idx over the channel, refuses 101 digests, a missing or bad .idx, and a released snapshot's .idx is deleted", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });
  await world.holdsAgentCredentials();
  const session = await world.startSession({ prompt: "build a tree", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.completes(first);
  const chunks = tree(10);
  await storesTree(world, host, session.sessionId, chunks);
  await releasesBoxes(host);
  const previous = storageKeyOf(world, session.sessionId);
  await world.sendTurn(session.sessionId, "change one file");
  const second = host.takeOffer();
  await host.claims(second);
  await host.completes(second);
  const request = z
    .object({ snapshotId: z.string(), storageKey: z.string() })
    .parse(host.received("SnapshotRequest").at(-1));
  const digests = chunks.map((chunk) => chunk.digest);

  await assert.rejects(host.says({ type: "SnapshotChunkCheck", snapshotId: request.snapshotId, check: 1, digests }), {
    message: `the control plane refused SnapshotChunkCheck: ${NO_INDEX}`,
  });
  await world.store.put(`${previous}.idx`, new TextEncoder().encode("TPCL".padEnd(16, "\0")));
  await assert.rejects(host.says({ type: "SnapshotChunkCheck", snapshotId: request.snapshotId, check: 1, digests }), {
    message: `the control plane refused SnapshotChunkCheck: ${NO_INDEX}`,
  });
  await assert.rejects(
    host.says({
      type: "SnapshotChunkCheck",
      snapshotId: request.snapshotId,
      check: 2,
      digests: streamChunks(101).map((chunk) => chunk.digest),
    }),
    /the control plane refused SnapshotChunkCheck/,
  );
  await world.store.put(`${previous}.idx`, new Uint8Array(MAX_INDEX_BYTES + 1));
  await assert.rejects(
    host.says({ type: "SnapshotChunkCheck", snapshotId: request.snapshotId, check: 3, digests }),
    new RegExp(`holds ${MAX_INDEX_BYTES + 1} bytes, above the ${MAX_INDEX_BYTES} of the largest snapshot's index`),
  );
  await assert.rejects(
    host.says({
      type: "SnapshotIndexAsk",
      snapshotId: request.snapshotId,
      sizeBytes: MAX_INDEX_BYTES + 1,
      digest: "b".repeat(64),
    }),
    /the control plane refused SnapshotIndexAsk: .* above the \d+ of the largest snapshot's index/,
  );
  await world.store.put(`${previous}.idx`, indexOf(chunks.slice(0, 1)));
  assert.deepEqual(
    (await host.says({ type: "SnapshotChunkCheck", snapshotId: request.snapshotId, check: 3, digests })).reply,
    { type: "SnapshotChunkCheckHeld", snapshotId: request.snapshotId, check: 3, held: chunks.slice(0, 1) },
  );
  const upload = z.object({ reply: z.object({ type: z.literal("SnapshotIndexUpload"), url: z.string() }) }).parse(
    await host.says({
      type: "SnapshotIndexAsk",
      snapshotId: request.snapshotId,
      sizeBytes: 60,
      digest: "b".repeat(64),
    }),
  );
  assert.ok(upload.reply.url.includes(`/${request.storageKey}.idx?`), upload.reply.url);

  await storesTree(world, host, session.sessionId, tree(5));
  assert.equal(await world.store.head(`${previous}.idx`), null);
});

test("every cleanup step, the delete step too, stays within the budget beside 20 open uploads, one naming 16384 packs, on a restarted tenant", {
  timeout: 300_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const sessions: string[] = [];
  for (const name of ["live", "archived"]) {
    const session = await world.startSession({ prompt: `build the ${name} tree`, tags: [] });
    const offer = host.takeOffer();
    await host.claims(offer);
    await host.completes(offer);
    await storesTree(world, host, session.sessionId, tree(DIGESTS_PER_PART));
    sessions.push(session.sessionId);
  }
  const [live = "", archived = ""] = sessions;
  const largest = Array.from({ length: 16_384 }, (_, at) => sha256(`open pack ${at}`));
  const orphan = `${TENANT_ID}/packs/${sha256("orphan beside open uploads")}`;
  await world.store.put(orphan, "pack");
  await world.store.put(`${TENANT_ID}/packs/${largest[0]}`, "pack");
  await world.tick(61 * 60_000);
  for (let at = 0; at < 20; at++) {
    const storageKey = `${TENANT_ID}/snapshots/open-${at}`;
    world
      .tenantSql()
      .exec(
        "INSERT INTO snapshot_requests (snapshot_id, session_id, box_id, turn_id, snapshot_seq, storage_key, created_at) SELECT ?, session_id, box_id, turn_id, ?, ?, ? FROM snapshots WHERE storage_key = ?",
        `open-${at}`,
        at + 100,
        storageKey,
        Date.now(),
        storageKeyOf(world, live),
      );
    const packs = at === 0 ? largest : Array.from({ length: 300 }, (_, pack) => sha256(`open ${at} pack ${pack}`));
    await world.store.put(`${storageKey}.draft`, JSON.stringify({ lastPart: 1, packs, reused: [] }));
  }
  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: archived, now: Date.now() });
  await world.tick(10 * 60_000);
  const steps = world.childCleanupSteps(await world.seeded());
  await world.restartTenant();
  while ((await world.alarmStep()) !== null);
  console.log(`cleanup beside 20 open uploads: ${steps.map((ms) => ms.toFixed(2)).join(", ")} ms`);
  assert.ok(Math.max(...steps) <= BUDGET_MS, `every step stays within ${BUDGET_MS} ms: ${steps.join(", ")}`);
  assert.equal(await world.store.head(orphan), null, "the old orphan goes");
  assert.notEqual(await world.store.head(`${TENANT_ID}/packs/${largest[0]}`), null, "an open upload's old pack stays");
});

test("a child times a small step under 10 ms while the parent holds a large heap", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const seeded = await world.seeded();
  const ballast = Array.from({ length: 3_000_000 }, (_, at) => ({ at, text: `ballast ${at}` }));

  const input = { tenantId: TENANT_ID, afterEventId: null, events: [], sessionId: null, triggerId: null };
  const ms = world.childMs(seeded, { kind: "Operation", operation: "listEvents", input });

  console.log(`listEvents in a child beside ${ballast.length} parent objects: ${ms?.toFixed(2)} ms`);
  assert.ok(ms !== null && ms < 10, `the child step took ${ms} ms`);
});
