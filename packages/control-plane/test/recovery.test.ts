import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { newId } from "../src/id.ts";
import { request } from "./scenarios/harness/server.ts";
import { World } from "./scenarios/harness/world.ts";

const TENANT = "13648761-0cbe-413a-9edf-989c480ef4dd";
const OTHER = "0e52f6d2-9c1a-4b7e-8f3d-2a1b4c5d6e7f";
const AT = "2026-11-21T23:50:00.000Z";
const RECOVERY_VARS = { TUMPEL_RECOVERY: { tenants: [TENANT], rehearsalTenants: [TENANT] } };

type Member = { tenantId: string; token: string };

const open = (): Promise<World> => World.open({ vars: RECOVERY_VARS });

const member = (world: World, tenantId: string, role: "Owner" | "Member" = "Owner"): Member => {
  const principalId = `principal-${role.toLowerCase()}-${tenantId}`;
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  world.db.sql.exec(
    "INSERT OR IGNORE INTO tenants (tenant_id, name, tier, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    tenantId,
    tenantId,
    "Configured",
    now,
    now,
  );
  world.db.sql.exec(
    "INSERT OR IGNORE INTO principals (principal_id, email, created_at, updated_at) VALUES (?, ?, ?, ?)",
    principalId,
    `${principalId}@scenario.test`,
    now,
    now,
  );
  world.db.sql.exec(
    "INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES (?, ?, ?, ?)",
    tenantId,
    principalId,
    role,
    now,
  );
  world.db.sql.exec(
    "INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at) VALUES (?, ?, ?, ?, 'scenario', ?, ?)",
    newId(),
    createHash("sha256").update(token).digest("hex"),
    tenantId,
    principalId,
    now,
    now,
  );
  return { tenantId, token };
};

const post = (world: World, token: string | null, body: unknown): Promise<Response> =>
  request(`${world.origin}/ops/recovery`, {
    method: "POST",
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

const call = async (
  world: World,
  owner: Member,
  mode: string,
  extra: Record<string, unknown> = {},
): Promise<Response> => {
  const response = await post(world, owner.token, { mode, tenantId: owner.tenantId, ...extra });
  await world.passes(1);
  return response;
};

const jsonOf = async (response: Response): Promise<Record<string, never>> =>
  (await response.json()) as Record<string, never>;

const rehearsed = async (): Promise<{ world: World; owner: Member }> => {
  const world = await open();
  const owner = member(world, TENANT);
  const seeded = await call(world, owner, "RehearsalSeed", { rows: 3 });
  assert.equal(seeded.status, 200, await seeded.text());
  await world.tenantStorage(TENANT).notePitrTime(AT);
  const dropped = await call(world, owner, "RehearsalDrop");
  assert.equal(dropped.status, 200, await dropped.text());
  return { world, owner };
};

const exportLines = async (world: World, runId: string, table: string): Promise<string[]> => {
  const prefix = `recovery/${TENANT}/2026-11-21/${runId}/${table}-`;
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

const status = async (world: World, owner: Member): Promise<{ held: boolean; runs: RunPhase[] }> => {
  const response = await call(world, owner, "Status");
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as { status: { held: boolean; runs: RunPhase[] } };
  return body.status;
};

test("POST /ops/recovery requires a device token, the caller's own tenant and the Owner role", async () => {
  const world = await open();
  try {
    const owner = member(world, TENANT);

    const anonymous = await post(world, null, { mode: "Status", tenantId: TENANT });
    await world.passes(1);
    assert.equal(anonymous.status, 401);

    const other = member(world, OTHER);
    const foreign = await post(world, other.token, { mode: "Status", tenantId: TENANT });
    await world.passes(1);
    assert.equal(foreign.status, 403);

    const disabled = await call(world, other, "Status");
    assert.equal(disabled.status, 409);

    const notOwner = member(world, TENANT, "Member");
    const refused = await call(world, notOwner, "Status");
    assert.equal(refused.status, 403);

    const invalid = await call(world, owner, "NoSuchMode");
    assert.equal(invalid.status, 400);
  } finally {
    await world.close();
  }
});

test("a run refused outside the PITR window changes nothing", async () => {
  const { world, owner } = await rehearsed();
  try {
    const response = await call(world, owner, "Run", { at: "2020-01-01T00:00:00.000Z", fault: "None" });
    assert.equal(response.status, 409);
    const body = await jsonOf(response);
    assert.match(String(body.detail), /no point-in-time bookmark/);
    assert.deepEqual((await status(world, owner)).runs, []);
  } finally {
    await world.close();
  }
});

test("a full run exports the dropped tables through the Worker route and the tenant boot", async () => {
  const { world, owner } = await rehearsed();
  try {
    const preflight = await call(world, owner, "Preflight", { at: AT });
    assert.equal(preflight.status, 200, await preflight.text());

    const run = await call(world, owner, "Run", { at: AT, fault: "None" });
    const runText = await run.text();
    assert.equal(run.status, 200, runText);
    const { started } = JSON.parse(runText) as { started: { runId: string } };

    await world.passes(1);
    await world.restartTenant(TENANT);
    await world.restartTenant(TENANT);

    const current = await status(world, owner);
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
  const { world, owner } = await rehearsed();
  try {
    const run = await call(world, owner, "Run", { at: AT, fault: "CrashAfterRollback" });
    assert.equal(run.status, 200, await run.text());

    await world.passes(1);
    await world.restartTenant(TENANT);
    await world.restartTenant(TENANT);

    const [phase] = (await status(world, owner)).runs;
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
  const { world, owner } = await rehearsed();
  try {
    const run = await call(world, owner, "Run", { at: AT, fault: "SkipRollForward" });
    const runText = await run.text();
    assert.equal(run.status, 200, runText);
    const { started } = JSON.parse(runText) as { started: { runId: string } };

    await world.passes(1);
    await world.restartTenant(TENANT);

    assert.equal((await status(world, owner)).held, true);
    await assert.rejects(
      world.callTenant(TENANT, "listPersonas", { tenantId: TENANT }),
      /held at the recovery restore point/,
    );

    const forward = await call(world, owner, "RollForward", { runId: started.runId });
    assert.equal(forward.status, 200, await forward.text());
    await world.passes(1);
    await world.restartTenant(TENANT);

    assert.equal((await status(world, owner)).held, false);
    const personas = await world.callTenant(TENANT, "listPersonas", { tenantId: TENANT });
    assert.ok(personas);
    const [phase] = (await status(world, owner)).runs;
    assert.ok(phase?.phase === "Finished");
    if (phase?.phase === "Finished") assert.equal(phase.finished.identical, true);
  } finally {
    await world.close();
  }
});
