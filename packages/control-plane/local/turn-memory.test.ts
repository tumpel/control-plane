import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { dialSigned } from "../../control-plane-test/test/signed-host.ts";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { openWorker } from "./signed-in.ts";

type Metric = { metric: string; unit: string; facets: { dimension: string; values: object[] }[] };
type Series = { series: { group: Record<string, string>; points: Record<string, unknown>[] }[] };
type Turns = {
  points: { turnId: string; value: number; dimensions: Record<string, string> }[];
  cursor: string;
  finished: boolean;
};

const JANUARY = Date.UTC(2100, 0);
const WINDOW = { from: "2099-12-31T00:00:00Z", to: "2100-01-02T00:00:00Z" };
const REPOSITORY = "https://github.com/a/b";
const SESSION_DETAILS = { ...emptySessionDetails, endpoint: "http://api", modelSource: "Call", boxRetention: "Auto" };
const TURN_DETAILS = { ...emptyTurnDetails, model: "model", modelSource: "Call" };

const metricsStore = createServer((_, outgoing) => {
  outgoing.setHeader("content-type", "application/json");
  outgoing.end(JSON.stringify({ data: [{ metric: "turn.duration", dimensions: '{"harness":"ClaudeCode"}' }] }));
});
await new Promise<void>((resolve) => metricsStore.listen(0, "127.0.0.1", resolve));

const { harness, db, supervisorApi, points, inTenant, signIn, request } = await openWorker(1_000_000, {
  ANALYTICS_API_ORIGIN: `http://127.0.0.1:${(metricsStore.address() as AddressInfo).port}`,
  METRICS_ACCOUNT_ID: "account",
  METRICS_READ_TOKEN: "token",
  R2_STUB_ORIGIN: "http://storage.localhost",
});

after(async () => {
  metricsStore.close();
  await harness.close();
});

const read = async <Body>(token: string, path: string, query: Record<string, string | string[]> = {}) => {
  const entries = Object.entries(query).flatMap(([name, value]) => [value].flat().map((each) => [name, each]));
  const response = await request("GET", `${path}?${new URLSearchParams(entries)}`, token);
  return { status: response.status, body: (await response.json()) as Body };
};

const storeTurns = async (
  tenantId: string,
  {
    personaId,
    name,
    repository,
    createdAt = JANUARY,
  }: { personaId: string; name: string; repository: string; createdAt?: number },
  used: readonly number[],
): Promise<void> => {
  const turns = `SELECT '${personaId}-' || key AS turn_id, ${createdAt} + key AS created_at, value AS used_mib
    FROM json_each('${JSON.stringify(used)}')`;
  for (const statement of [
    `INSERT INTO personas (persona_id, tenant_id, name, harness, created_at, updated_at)
     VALUES ('${personaId}', '${tenantId}', '${name}', 'ClaudeCode', 1, 1)`,
    `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
       model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
     VALUES ('${personaId}', 1, 'Idle', 1, 'person', '${personaId}', '${repository}', 'ClaudeCode', '1',
       'model', 'host', 'box', 4096, 20480, '${personaId}-0', 'Completed', 1, 1, 1, '${JSON.stringify(SESSION_DETAILS)}')`,
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details, box_memory)
     SELECT turn_id, '${personaId}', 0, 'Completed', 'Ended', 1, 'host', 'box', created_at, 1, 'prompt',
       '${JSON.stringify(TURN_DETAILS)}', '{"reservedMib":4096}' FROM (${turns})`,
    `INSERT INTO turn_memory SELECT created_at, turn_id, '${personaId}', '${personaId}', '${repository}', used_mib FROM (${turns})`,
  ])
    await inTenant(tenantId, statement);
};

test("a turn shows what its box reserved and what it used from a heartbeat, which stays out of the metrics store", async (t) => {
  const { device } = await signIn("measured");
  const keys = generateKeyPairSync("ed25519");
  const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
  await db
    .prepare(
      `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
       VALUES ('host', 'measured', 'host', 'Enrolled', 'Amd64', 8, 68719476736, '${publicKey}', '1', 1, 1)`,
    )
    .run();
  const channel = dialSigned({ origin: supervisorApi, hostId: "host", key: keys.privateKey });
  t.after(channel.close);
  await channel.welcome;
  const create = async (path: string, body: object): Promise<Record<string, string>> => {
    const response = await request("POST", path, device, body);
    const created = await response.text();
    assert.ok(response.ok, created);
    return JSON.parse(created);
  };
  const { secretSetId } = await create("/v1/secret-sets", {
    name: "secrets",
    secrets: [
      { kind: "Variable", name: "CLAUDE_CODE_OAUTH_TOKEN", value: "token" },
      { kind: "Variable", name: "GITHUB_TOKEN", value: "token" },
    ],
  });
  const { personaId } = await create("/v1/personas", {
    name: "persona",
    harness: "ClaudeCode",
    secretSetId,
    connectorIds: [],
  });
  await create("/v1/sessions", { personaId, repository: REPOSITORY, prompt: "prompt", boxMemoryMib: 3072 });
  const { turnId, sessionId } = await claimTurn(channel);
  const boxMemory = async () =>
    (await read<{ boxMemory?: { reservedMib: number; usedMib?: number } }>(device, `/v1/turns/${turnId}`)).body
      .boxMemory;
  assert.deepEqual(await boxMemory(), { reservedMib: 3072 });

  const point = { turnId, sessionId, at: "2100-01-01T00:00:00Z", dimensions: { harness: "ClaudeCode" } };
  await channel.beat({ sessionIds: [sessionId], turnIds: [turnId] }, undefined, {
    instruments: [
      { metric: "turn.memory.used", unit: "MiB", kind: "Turn", description: "Most memory in use" },
      { metric: "turn.duration", unit: "s", kind: "Turn", description: "Run time" },
    ],
    samples: [],
    turns: [
      { ...point, metric: "turn.memory.used", value: 2996 },
      { ...point, metric: "turn.duration", value: 60 },
    ],
  });
  const stored = () => points.map(({ metric }) => metric).filter((metric) => metric.startsWith("turn."));
  while ((await boxMemory())?.usedMib === undefined || stored().length === 0);
  assert.deepEqual(await boxMemory(), { reservedMib: 3072, usedMib: 2996 });
  assert.deepEqual(stored(), ["turn.duration"]);

  const { body } = await read<{ metrics: Metric[] }>(device, "/v1/metrics", WINDOW);
  assert.deepEqual(
    body.metrics.map(({ metric, unit, facets }) => [metric, unit, facets.map(({ dimension }) => dimension)]),
    [
      ["turn.duration", "s", ["harness"]],
      ["turn.memory.used", "MiB", ["personaId", "personaName", "repository"]],
    ],
  );
});

test("the used memory filters and groups by persona and repository, and by nothing else", async () => {
  const { device } = await signIn("grouped");
  await storeTurns("grouped", { personaId: "light", name: "Light builder", repository: REPOSITORY }, [600, 500, 900]);
  await storeTurns("grouped", { personaId: "heavy", name: "Builder", repository: `${REPOSITORY}-c` }, [4000]);
  const series = (query: Record<string, string | string[]>) =>
    read<Series & { code?: string }>(device, "/v1/metrics/turn.memory.used/series", {
      ...WINDOW,
      bucket: "Hour",
      ...query,
    });
  const bucketStart = "2100-01-01T00:00:00Z";

  assert.deepEqual((await series({ groupBy: ["personaName", "repository"] })).body.series, [
    {
      group: { personaName: "Light builder", repository: REPOSITORY },
      points: [{ bucketStart, count: 3, sum: 2000, min: 500, max: 900, p50: 600, p90: 900, p99: 900 }],
    },
    {
      group: { personaName: "Builder", repository: `${REPOSITORY}-c` },
      points: [{ bucketStart, count: 1, sum: 4000, min: 4000, max: 4000, p50: 4000, p90: 4000, p99: 4000 }],
    },
  ]);
  for (const filter of ["personaName:Light builder", `repository:${REPOSITORY}`, "personaId:light"]) {
    const [only, ...others] = (await series({ filter })).body.series;
    assert.deepEqual([only?.points[0]?.max, others], [900, []]);
  }
  for (const [parameter, dimension] of [
    ["filter", "harness:Pi"],
    ["groupBy", "outcome"],
  ] as const) {
    const { status, body } = await series({ [parameter]: dimension });
    assert.deepEqual([status, body.code], [400, "InvalidRequest"]);
  }
});

test("the turns behind the used memory page through every order, with the heaviest turn first by value", async () => {
  const { device } = await signIn("listed");
  const used = Array.from({ length: 250 }, (_, at) => 1000 + ((at * 7) % 125));
  await storeTurns("listed", { personaId: "builder", name: "Builder", repository: REPOSITORY }, used);
  const page = async (order: string, cursor = ""): Promise<Turns> =>
    (await read<Turns>(device, "/v1/metrics/turn.memory.used/turns", { ...WINDOW, order, cursor })).body;
  const turns = used.map((value, at) => ({ turnId: `builder-${at}`, value }));

  for (const [order, sorted] of [
    ["ValueDescending", turns.toSorted((a, b) => b.value - a.value || (a.turnId < b.turnId ? -1 : 1))],
    ["CreatedAscending", turns],
    ["CreatedDescending", turns.toReversed()],
  ] as const) {
    const first = await page(order);
    const second = await page(order, first.cursor);
    assert.deepEqual([first.points.length, first.finished, second.finished], [200, false, true]);
    assert.deepEqual(
      [...first.points, ...second.points].map(({ turnId, value }) => ({ turnId, value })),
      sorted,
    );
  }
  assert.deepEqual((await page("ValueDescending")).points[0]?.dimensions, {
    personaId: "builder",
    personaName: "Builder",
    repository: REPOSITORY,
    harness: "ClaudeCode",
    model: "model",
    outcome: "Completed",
  });
});

test("the catalog and the turns of the used memory reach back 90 days, and still answer a window that starts or ends before that", async () => {
  const { device } = await signIn("aged");
  const daysAgo = (days: number) => JANUARY - days * 86_400_000;
  const old = { personaId: "old", name: "Old", repository: REPOSITORY, createdAt: daysAgo(91) };
  const kept = { personaId: "kept", name: "Kept", repository: REPOSITORY, createdAt: daysAgo(89) };
  await storeTurns("aged", old, [4000]);
  await storeTurns("aged", kept, [600]);

  for (const { ends, personas, turnIds } of [
    { ends: 0, personas: [{ value: "kept", seriesCount: 1 }], turnIds: ["kept-0"] },
    { ends: 90.5, personas: undefined, turnIds: [] },
  ]) {
    const window = { from: new Date(daysAgo(200)).toISOString(), to: new Date(daysAgo(ends)).toISOString() };
    const catalog = await read<{ metrics: Metric[] }>(device, "/v1/metrics", window);
    const memory = catalog.body.metrics.find(({ metric }) => metric === "turn.memory.used");
    assert.deepEqual(memory?.facets.find(({ dimension }) => dimension === "personaId")?.values, personas);
    const { body } = await read<Turns>(device, "/v1/metrics/turn.memory.used/turns", {
      ...window,
      order: "ValueDescending",
    });
    assert.deepEqual([body.points.map(({ turnId }) => turnId), body.finished], [turnIds, true]);
  }
});
