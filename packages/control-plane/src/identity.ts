import {
  MembershipSchema,
  type PersonOriginSchema,
  type PrincipalRoleSchema,
  type TurnOriginSchema,
  WhoamiSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { sha256Hex, TOKEN_PATTERN } from "./crypto";
import { newId } from "./id.ts";
import type { TenantTier } from "./limits.ts";
import { verifyTurnToken } from "./turn-token.ts";

export type Whoami = z.infer<typeof WhoamiSchema>;
export type Membership = z.infer<typeof MembershipSchema>;
export type Role = z.infer<typeof PrincipalRoleSchema>;

export type Origin = z.infer<typeof PersonOriginSchema> | z.infer<typeof TurnOriginSchema>;

export interface Caller {
  tenantId: string;
  principalId: string;
  role: Role;
  origin: Origin;
}

export const personCaller = (tenantId: string, principalId: string, role: Role): Caller => ({
  tenantId,
  principalId,
  role,
  origin: { kind: "Person", principalId },
});

const LAST_USED_RESOLUTION_MS = 3_600_000;

interface WhoamiRow {
  tenant_id: string;
  name: string;
  tier: TenantTier;
  tenant_created_at: number;
  tenant_updated_at: number;
  principal_id: string;
  email: string;
  role: string;
  principal_created_at: number;
  principal_updated_at: number;
  joined_at: number;
}

const WHOAMI_SELECT = `SELECT t.tenant_id, t.name, t.tier, t.created_at AS tenant_created_at, t.updated_at AS tenant_updated_at,
    p.principal_id, p.email, m.role, p.created_at AS principal_created_at, p.updated_at AS principal_updated_at,
    m.created_at AS joined_at
  FROM memberships m JOIN principals p ON p.principal_id = m.principal_id JOIN tenants t ON t.tenant_id = m.tenant_id`;

const toWhoami = (row: WhoamiRow): Whoami =>
  WhoamiSchema.parse({
    tenant: {
      tenantId: row.tenant_id,
      name: row.name,
      tier: row.tier,
      createdAt: row.tenant_created_at,
      updatedAt: row.tenant_updated_at,
    },
    principal: {
      principalId: row.principal_id,
      tenantId: row.tenant_id,
      email: row.email,
      role: row.role,
      createdAt: row.principal_created_at,
      updatedAt: row.principal_updated_at,
    },
  });

export const callerOf = (whoami: Whoami): Caller =>
  personCaller(whoami.tenant.tenantId, whoami.principal.principalId, whoami.principal.role);

export const whoamiOf = async (db: D1Database, caller: Caller): Promise<Whoami> => {
  const row = await db
    .prepare(`${WHOAMI_SELECT} WHERE m.principal_id = ? AND m.tenant_id = ?`)
    .bind(caller.principalId, caller.tenantId)
    .first<WhoamiRow>();
  if (row === null) throw new Error(`principal ${caller.principalId} is no member of tenant ${caller.tenantId}`);
  return toWhoami(row);
};

export const membershipsOfEmail = async (db: D1Database, email: string): Promise<Whoami[]> => {
  const rows = await db
    .prepare(`${WHOAMI_SELECT} WHERE p.email = ? ORDER BY m.created_at, m.tenant_id`)
    .bind(email)
    .all<WhoamiRow>();
  return rows.results.map(toWhoami);
};

export const listTenants = async (db: D1Database, caller: Caller): Promise<Membership[]> => {
  const rows = await db
    .prepare(`${WHOAMI_SELECT} WHERE m.principal_id = ? ORDER BY m.created_at, m.tenant_id`)
    .bind(caller.principalId)
    .all<WhoamiRow>();
  return rows.results.map((row) =>
    MembershipSchema.parse({ tenant: toWhoami(row).tenant, role: row.role, createdAt: row.joined_at }),
  );
};

const OWNED_BY_NAME = `SELECT 1 FROM memberships m JOIN principals p ON p.principal_id = m.principal_id
  JOIN tenants t ON t.tenant_id = m.tenant_id WHERE p.email = ? AND m.role = 'Owner' AND t.name = ?`;

export const signUp = async (
  db: D1Database,
  email: string,
  name: string,
  tier: TenantTier,
  now: number,
): Promise<{ whoami: Whoami; created: boolean }> => {
  const tenantId = newId();
  const [, tenant] = await db.batch([
    db
      .prepare(
        "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (email) DO NOTHING",
      )
      .bind(newId(), email, now, now),
    db
      .prepare(
        `INSERT INTO tenants (tenant_id, name, tier, created_at, updated_at)
        SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (${OWNED_BY_NAME}) RETURNING tenant_id`,
      )
      .bind(tenantId, name, tier, now, now, email, name),
    db
      .prepare(
        `INSERT INTO memberships (tenant_id, principal_id, role, created_at)
        SELECT ?, principal_id, 'Owner', ? FROM principals
        WHERE email = ? AND EXISTS (SELECT 1 FROM tenants WHERE tenant_id = ?) AND NOT EXISTS (${OWNED_BY_NAME})`,
      )
      .bind(tenantId, now, email, tenantId, email, name),
  ]);
  const row = await db
    .prepare(
      `${WHOAMI_SELECT} WHERE p.email = ? AND m.role = 'Owner' AND t.name = ? ORDER BY m.created_at, m.tenant_id LIMIT 1`,
    )
    .bind(email, name)
    .first<WhoamiRow>();
  if (row === null) throw new Error(`sign-up for ${email} left no tenant it owns named ${name}`);
  return { whoami: toWhoami(row), created: tenant?.results.length === 1 };
};

export const callerForDeviceToken = async (db: D1Database, token: string, now: number): Promise<Caller | null> => {
  if (!TOKEN_PATTERN.test(token)) return null;
  const row = await db
    .prepare(
      `SELECT d.device_id, d.tenant_id, d.principal_id, d.last_used_at, m.role FROM devices d
      JOIN memberships m ON m.tenant_id = d.tenant_id AND m.principal_id = d.principal_id
      WHERE d.token_sha256 = ?`,
    )
    .bind(await sha256Hex(token))
    .first<{ device_id: string; tenant_id: string; principal_id: string; last_used_at: number; role: Role }>();
  if (row === null) return null;
  if (now - row.last_used_at >= LAST_USED_RESOLUTION_MS) {
    await db.prepare("UPDATE devices SET last_used_at = ? WHERE device_id = ?").bind(now, row.device_id).run();
  }
  return personCaller(row.tenant_id, row.principal_id, row.role);
};

export const callerForTurnToken = async (
  db: D1Database,
  key: CryptoKey,
  token: string,
  now: number,
  readTurn: (tenantId: string, turnId: string) => Promise<{ sessionId: string; state: string } | null>,
): Promise<Caller | null> => {
  const claims = await verifyTurnToken(key, token, now);
  if (claims === null) return null;
  const turn = await readTurn(claims.tenantId, claims.turnId);
  if (turn?.state !== "Running" || turn.sessionId !== claims.sessionId) return null;
  const membership = await db
    .prepare("SELECT role FROM memberships WHERE tenant_id = ? AND principal_id = ?")
    .bind(claims.tenantId, claims.principalId)
    .first<{ role: Role }>();
  if (membership === null) return null;
  return {
    tenantId: claims.tenantId,
    principalId: claims.principalId,
    role: membership.role,
    origin: { kind: "Turn", sessionId: claims.sessionId, turnId: claims.turnId },
  };
};

export const bearerOf = (request: Request): string => {
  const authorization = request.headers.get("authorization") ?? "";
  return authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
};

const PROOF_TENANT_NAME = "Tumpel proof";

const derivedId = async (purpose: string, commonName: string): Promise<string> => {
  const hex = await sha256Hex(`${purpose}:${commonName}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

export const proofCaller = async (
  db: D1Database,
  commonName: string,
  hostname: string,
  tier: TenantTier,
  now: number,
): Promise<{ caller: Caller; created: boolean }> => {
  const tenantId = await derivedId("tenant", commonName);
  const principalId = await derivedId("principal", commonName);
  const email = `proof+${principalId.slice(0, 8)}@${hostname}`;
  const [tenant] = await db.batch([
    db
      .prepare(
        `INSERT INTO tenants (tenant_id, name, tier, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING RETURNING tenant_id`,
      )
      .bind(tenantId, PROOF_TENANT_NAME, tier, now, now),
    db
      .prepare(
        "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .bind(principalId, email, now, now),
    db
      .prepare(
        `INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES (?, ?, 'Owner', ?)
        ON CONFLICT DO NOTHING`,
      )
      .bind(tenantId, principalId, now),
  ]);
  const membership = await db
    .prepare("SELECT role FROM memberships WHERE tenant_id = ? AND principal_id = ?")
    .bind(tenantId, principalId)
    .first<{ role: Role }>();
  if (membership === null) throw new Error(`the proof principal ${principalId} has no membership of ${tenantId}`);
  return {
    caller: personCaller(tenantId, principalId, membership.role),
    created: tenant?.results.length === 1,
  };
};
