import {
  MembershipSchema,
  type PersonOriginSchema,
  PrincipalRoleSchema,
  type TurnOriginSchema,
  WhoamiSchema,
} from "@tumpel/schemas";
import { and, eq, exists, notExists } from "drizzle-orm";
import type { z } from "zod";
import type { SignedInClient } from "./client-rate.ts";
import { sha256Hex, TOKEN_PATTERN } from "./crypto";
import { devices, memberships, principals, tenants } from "./db/central-schema.ts";
import { type CentralDb, centralDb } from "./db/client.ts";
import { boundValue, singleRow } from "./db/values.ts";
import { derivedId, newId } from "./id.ts";
import type { TenantTier } from "./limits.ts";
import { type TurnClaims, verifyTurnToken } from "./turn-token.ts";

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

export type SignedInCaller = Caller & { client: SignedInClient };

export const personCaller = (tenantId: string, principalId: string, role: Role): Caller => ({
  tenantId,
  principalId,
  role,
  origin: { kind: "Person", principalId },
});

const LAST_USED_RESOLUTION_MS = 3_600_000;

const whoamiQuery = (db: CentralDb) =>
  db
    .select({
      tenant: {
        tenantId: tenants.tenantId,
        name: tenants.name,
        tier: tenants.tier,
        createdAt: tenants.createdAt,
        updatedAt: tenants.updatedAt,
      },
      principal: {
        principalId: principals.principalId,
        tenantId: memberships.tenantId,
        email: principals.email,
        role: memberships.role,
        createdAt: principals.createdAt,
        updatedAt: principals.updatedAt,
      },
      joinedAt: memberships.createdAt,
    })
    .from(memberships)
    .innerJoin(principals, eq(principals.principalId, memberships.principalId))
    .innerJoin(tenants, eq(tenants.tenantId, memberships.tenantId));

const membershipOrder = [memberships.createdAt, memberships.tenantId] as const;

export const membershipRole = (
  db: CentralDb,
  tenantId: string,
  principalId: string,
): Promise<{ role: string } | undefined> =>
  db
    .select({ role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.principalId, principalId)))
    .get();

export const callerOf = (whoami: Whoami): Caller =>
  personCaller(whoami.tenant.tenantId, whoami.principal.principalId, whoami.principal.role);

export const whoamiOf = async (db: D1Database, caller: Caller): Promise<Whoami> => {
  const row = await whoamiQuery(centralDb(db))
    .where(and(eq(memberships.principalId, caller.principalId), eq(memberships.tenantId, caller.tenantId)))
    .get();
  if (row === undefined) throw new Error(`principal ${caller.principalId} is no member of tenant ${caller.tenantId}`);
  return WhoamiSchema.parse(row);
};

export const membershipsOfEmail = async (db: D1Database, email: string): Promise<Whoami[]> => {
  const rows = await whoamiQuery(centralDb(db))
    .where(eq(principals.email, email))
    .orderBy(...membershipOrder);
  return rows.map((row) => WhoamiSchema.parse(row));
};

export const listTenants = async (db: D1Database, caller: Caller): Promise<Membership[]> => {
  const rows = await whoamiQuery(centralDb(db))
    .where(eq(memberships.principalId, caller.principalId))
    .orderBy(...membershipOrder);
  return rows.map((row) =>
    MembershipSchema.parse({
      tenant: WhoamiSchema.parse(row).tenant,
      role: row.principal.role,
      createdAt: row.joinedAt,
    }),
  );
};

export const signUp = async (
  binding: D1Database,
  email: string,
  name: string,
  tier: TenantTier,
  now: number,
): Promise<{ whoami: Whoami; created: boolean }> => {
  const db = centralDb(binding);
  const tenantId = newId();
  const owned = and(eq(principals.email, email), eq(memberships.role, "Owner"), eq(tenants.name, name));
  const ownedByName = db
    .select({ tenantId: tenants.tenantId })
    .from(memberships)
    .innerJoin(principals, eq(principals.principalId, memberships.principalId))
    .innerJoin(tenants, eq(tenants.tenantId, memberships.tenantId))
    .where(owned);
  const [, tenant] = await db.batch([
    db
      .insert(principals)
      .values({ principalId: newId(), email, createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: principals.email }),
    db
      .insert(tenants)
      .select(
        db
          .select({
            tenantId: boundValue("tenantId", tenantId),
            name: boundValue("name", name),
            createdAt: boundValue("createdAt", now),
            updatedAt: boundValue("updatedAt", now),
            tier: boundValue("tier", tier),
          })
          .from(singleRow)
          .where(notExists(ownedByName)),
      )
      .returning({ tenantId: tenants.tenantId }),
    db.insert(memberships).select(
      db
        .select({
          tenantId: boundValue("tenantId", tenantId),
          principalId: principals.principalId,
          role: boundValue("role", "Owner"),
          createdAt: boundValue("createdAt", now),
        })
        .from(principals)
        .where(
          and(
            eq(principals.email, email),
            exists(db.select({ tenantId: tenants.tenantId }).from(tenants).where(eq(tenants.tenantId, tenantId))),
            notExists(ownedByName),
          ),
        ),
    ),
  ]);
  const row = await whoamiQuery(db)
    .where(owned)
    .orderBy(...membershipOrder)
    .limit(1)
    .get();
  if (row === undefined) throw new Error(`sign-up for ${email} left no tenant it owns named ${name}`);
  return { whoami: WhoamiSchema.parse(row), created: tenant.length === 1 };
};

export const callerForDeviceToken = async (
  binding: D1Database,
  token: string,
  now: number,
  admit: (caller: SignedInCaller) => Promise<void>,
): Promise<SignedInCaller | null> => {
  if (!TOKEN_PATTERN.test(token)) return null;
  const db = centralDb(binding);
  const row = await db
    .select({
      deviceId: devices.deviceId,
      tenantId: devices.tenantId,
      principalId: devices.principalId,
      name: devices.name,
      lastUsedAt: devices.lastUsedAt,
      role: memberships.role,
    })
    .from(devices)
    .innerJoin(
      memberships,
      and(eq(memberships.tenantId, devices.tenantId), eq(memberships.principalId, devices.principalId)),
    )
    .where(eq(devices.tokenSha256, await sha256Hex(token)))
    .get();
  if (row === undefined) return null;
  const caller: SignedInCaller = {
    ...personCaller(row.tenantId, row.principalId, PrincipalRoleSchema.parse(row.role)),
    client: { kind: "Device", deviceId: row.deviceId, name: row.name },
  };
  await admit(caller);
  if (now - row.lastUsedAt >= LAST_USED_RESOLUTION_MS) {
    await db.update(devices).set({ lastUsedAt: now }).where(eq(devices.deviceId, row.deviceId)).run();
  }
  return caller;
};

export const callerForTurnToken = async (
  db: D1Database,
  key: CryptoKey,
  token: string,
  now: number,
  readTurn: (claims: TurnClaims) => Promise<{ sessionId: string; state: string } | null>,
): Promise<SignedInCaller | null> => {
  const claims = await verifyTurnToken(key, token, now);
  if (claims === null) return null;
  const turn = await readTurn(claims);
  if (turn?.state !== "Running" || turn.sessionId !== claims.sessionId) return null;
  const membership = await membershipRole(centralDb(db), claims.tenantId, claims.principalId);
  if (membership === undefined) return null;
  return {
    tenantId: claims.tenantId,
    principalId: claims.principalId,
    role: PrincipalRoleSchema.parse(membership.role),
    origin: { kind: "Turn", sessionId: claims.sessionId, turnId: claims.turnId },
    client: { kind: "Session", sessionId: claims.sessionId },
  };
};

export const bearerOf = (request: Request): string => {
  const authorization = request.headers.get("authorization") ?? "";
  return authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
};

const PROOF_TENANT_NAME = "Tumpel proof";

export const proofCaller = async (
  binding: D1Database,
  commonName: string,
  hostname: string,
  tier: TenantTier,
  now: number,
): Promise<{ caller: Caller; created: boolean }> => {
  const tenantId = await derivedId("tenant", commonName);
  const principalId = await derivedId("principal", commonName);
  const email = `proof+${principalId.slice(0, 8)}@${hostname}`;
  const db = centralDb(binding);
  const [tenant] = await db.batch([
    db
      .insert(tenants)
      .values({ tenantId, name: PROOF_TENANT_NAME, tier, createdAt: now, updatedAt: now })
      .onConflictDoNothing()
      .returning({ tenantId: tenants.tenantId }),
    db.insert(principals).values({ principalId, email, createdAt: now, updatedAt: now }).onConflictDoNothing(),
    db.insert(memberships).values({ tenantId, principalId, role: "Owner", createdAt: now }).onConflictDoNothing(),
  ]);
  const membership = await membershipRole(db, tenantId, principalId);
  if (membership === undefined) throw new Error(`the proof principal ${principalId} has no membership of ${tenantId}`);
  return {
    caller: personCaller(tenantId, principalId, PrincipalRoleSchema.parse(membership.role)),
    created: tenant.length === 1,
  };
};
