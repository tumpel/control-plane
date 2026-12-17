import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { newId } from "../src/id.ts";
import { TENANT_ID, World } from "./scenarios/harness/world.ts";

const AT = "2026-11-21T23:50:00.000Z";
const RECOVERY_VARS = { TUMPEL_RECOVERY: { tenants: [TENANT_ID], rehearsalTenants: [TENANT_ID] } };

const open = (): Promise<World> => World.open({ vars: RECOVERY_VARS });

const call = (world: World, mode: string, extra: Record<string, unknown> = {}): Promise<Response> =>
  world.fetch(world.owner, "POST", "/ops/recovery", JSON.stringify({ mode, tenantId: TENANT_ID, ...extra }));

const jsonOf = async (response: Response): Promise<Record<string, never>> =>
  (await response.json()) as Record<string, never>;

const rehearsed = async (): Promise<World> => {
  const world = await open();
  const seeded = await call(world, "RehearsalSeed", { rows: 3 });
  assert.equal(seeded.status, 200, await seeded.text());
  await world.tenantStorage(TENANT_ID).notePitrTime(AT);
  const dropped = await call(world, "RehearsalDrop");
  assert.equal(dropped.status, 200, await dropped.text());
  return world;
};

const exportLines = async (world: World, runId: string, table: string): Promise<string[]> => {
  const prefix = `recovery/${TENANT_ID}/2026-11-21/${runId}/${table}-`;
  const keys = world.store
    .copy()
    .map(([name]) => name)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".jsonl"))
    .sort();
  const lines: string[] = [];
  for (const key of keys) {
    const body = await world.store.get(key);
    assert.ok(body, `no export part ${key}`);
    lines.push(...(await body.text()).split("\n").filter((line) => line !== ""));
  }
  return lines;
};

type RunPhase =
  | { phase: "Started"; started: { runId: string } }
  | { phase: "Exported"; started: { runId: string } }
  | {
      phase: "Finished";
      started: { runId: string };
      exported: { rows: Record<string, number> } | null;
      finished: { identical: boolean; exported: boolean };
    };

const status = async (world: World): Promise<{ held: boolean; runs: RunPhase[] }> => {
  const response = await call(world, "Status");
  assert.equal(response.status, 200, await response.text());
  const body = (await jsonOf(response)) as unknown as { status: { held: boolean; runs: RunPhase[] } };
  return body.status;
};

test("POST /ops/recovery requires a device token, the caller's own tenant and the Owner role", async () => {
  const world = await open();
  try {
    const anonymous = await world.postJson("/ops/recovery", { mode: "Status", tenantId: TENANT_ID });
    assert.equal(anonymous.status, 401);

    const other = await world.tenant("other", "Free");
    const foreign = await world.fetch(
      other,
      "POST",
      "/ops/recovery",
      JSON.stringify({ mode: "Status", tenantId: TENANT_ID }),
    );
    assert.equal(foreign.status, 403);

    const disabled = await world.fetch(
      other,
      "POST",
      "/ops/recovery",
      JSON.stringify({ mode: "Status", tenantId: other.tenantId }),
    );
    assert.equal(disabled.status, 409);

    const member = `principal-${TENANT_ID}-member`;
    const token = newId();
    const now = Date.now();
    world.db.sql.exec(
      "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES (?, ?, ?, ?)",
      member,
      `${member}@scenario.test`,
      now,
      now,
    );
    world.db.sql.exec(
      "INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES (?, ?, 'Member', ?)",
      TENANT_ID,
      member,
      now,
    );
    world.db.sql.exec(
      "INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at) VALUES (?, ?, ?, ?, 'scenario', ?, ?)",
      newId(),
      createHash("sha256").update(token).digest("hex"),
      TENANT_ID,
      member,
      now,
      now,
    );
    const notOwner = await world.fetch(
      { tenantId: TENANT_ID, token },
      "POST",
      "/ops/recovery",
      JSON.stringify({ mode: "Status", tenantId: TENANT_ID }),
    );
    assert.equal(notOwner.status, 403);

    const invalid = await call(world, "NoSuchMode");
    assert.equal(invalid.status, 400);
  } finally {
    await world.close();
  }
});

test("a run refused outside the PITR window changes nothing", async () => {
  const world = await rehearsed();
  try {
    const response = await call(world, "Run", { at: "2020-01-01T00:00:00.000Z", fault: "None" });
    assert.equal(response.status, 409);
    const body = await jsonOf(response);
    assert.match(String(body.detail), /no point-in-time bookmark/);
    assert.deepEqual((await status(world)).runs, []);
  } finally {
    await world.close();
  }
});

test("a full run exports the dropped tables through the Worker route and the tenant boot", async () => {
  const world = await rehearsed();
  try {
    const preflight = await call(world, "Preflight", { at: AT });
    assert.equal(preflight.status, 200, await preflight.text());

    const run = await call(world, "Run", { at: AT, fault: "None" });
    assert.equal(run.status, 200, await run.text());
    const { started } = (await jsonOf(run)) as unknown as { started: { runId: string } };

    await world.passes(1);
    await world.restartTenant();
    await world.restartTenant();

    const current = await status(world);
    assert.equal(current.held, false);
    assert.equal(current.runs.length, 1);
    const [phase] = current.runs;
    assert.ok(phase?.phase === "Finished");
    if (phase?.phase === "Finished") {
      assert.equal(phase.finished.identical, true);
      assert.equal(phase.finished.exported, true);
    }
    assert.equal((await exportLines(world, started.runId, "transcript_pending")).length, 3);
    assert.equal((await exportLines(world, started.runId, "transcript_chunks")).length, 3);
  } finally {
    await world.close();
  }
});

test("a crash right after the rollback finishes without an export", async () => {
  const world = await rehearsed();
  try {
    const run = await call(world, "Run", { at: AT, fault: "CrashAfterRollback" });
    assert.equal(run.status, 200, await run.text());

    await world.passes(1);
    await world.restartTenant();
    await world.restartTenant();

    const [phase] = (await status(world)).runs;
    assert.ok(phase?.phase === "Finished");
    if (phase?.phase === "Finished") {
      assert.equal(phase.finished.identical, true);
      assert.equal(phase.finished.exported, false);
    }
  } finally {
    await world.close();
  }
});

test("a run held at the restore point refuses ordinary traffic until the roll-forward", async () => {
  const world = await rehearsed();
  try {
    const run = await call(world, "Run", { at: AT, fault: "SkipRollForward" });
    assert.equal(run.status, 200, await run.text());
    const { started } = (await jsonOf(run)) as unknown as { started: { runId: string } };

    await world.passes(1);
    await world.restartTenant();

    assert.equal((await status(world)).held, true);
    await assert.rejects(
      world.callTenant(TENANT_ID, "listPersonas", { tenantId: TENANT_ID }),
      /held at the recovery restore point/,
    );

    const forward = await call(world, "RollForward", { runId: started.runId });
    assert.equal(forward.status, 200, await forward.text());
    await world.passes(1);
    await world.restartTenant();

    assert.equal((await status(world)).held, false);
    const personas = await world.callTenant(TENANT_ID, "listPersonas", { tenantId: TENANT_ID });
    assert.ok(personas);
    const [phase] = (await status(world)).runs;
    assert.ok(phase?.phase === "Finished");
    if (phase?.phase === "Finished") assert.equal(phase.finished.identical, true);
  } finally {
    await world.close();
  }
});
