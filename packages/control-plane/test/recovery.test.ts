import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { newId } from "../src/id.ts";
import { request } from "./scenarios/harness/server.ts";
import { World } from "./scenarios/harness/world.ts";

const TENANT = "13648761-0cbe-413a-9edf-989c480ef4dd";
const OTHER = "0e52f6d2-9c1a-4b7e-8f3d-2a1b4c5d6e7f";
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
  await world.tick(1);
  return response;
};

const jsonOf = async (response: Response): Promise<Record<string, never>> =>
  (await response.json()) as Record<string, never>;

const rehearsed = async (): Promise<{ world: World; owner: Member }> => {
  const world = await open();
  const owner = member(world, TENANT);
  const seeded = await call(world, owner, "RehearsalSeed", { rows: 3 });
  assert.equal(seeded.status, 200, await seeded.text());
  const dropped = await call(world, owner, "RehearsalDrop");
  assert.equal(dropped.status, 200, await dropped.text());
  return { world, owner };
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
    await world.tick(1);
    assert.equal(anonymous.status, 401);

    const other = member(world, OTHER);
    const foreign = await post(world, other.token, { mode: "Status", tenantId: TENANT });
    await world.tick(1);
    assert.equal(foreign.status, 403);

    const disabled = await call(world, other, "Status");
    assert.equal(disabled.status, 500);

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
    assert.match(String(body.detail), /outside the point-in-time recovery window/);
    assert.deepEqual((await status(world, owner)).runs, []);
  } finally {
    await world.close();
  }
});
