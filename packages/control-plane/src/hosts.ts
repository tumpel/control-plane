import type { HostPatchSchema, HostSchema } from "@tumpel/host-schemas";
import {
  EnrolmentTokenSchema,
  type HostEnrolSchema,
  type HostLabelsPatchSchema,
  MintedEnrolmentTokenSchema,
} from "@tumpel/schemas";
import { and, eq, gte, lte, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import { ANTIGRAVITY_GUEST_PROTOCOL, decodeBase64 } from "./channel/protocol.ts";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { hostGuestProtocols, hosts as hostsTable } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import { type HostEntry, HostEntrySchema, type HostRecord } from "./host-record";
import { type Refused, refuse } from "./http";
import { newId } from "./id.ts";
import type { Caller } from "./identity";
import type { Env } from "./index";
import { oversubscribes } from "./placement.ts";
import { NO_SUPERVISOR_UPDATES } from "./supervisor-updates";
import { tenantApi } from "./tenant-api.ts";

export type Host = z.infer<typeof HostSchema>;
export type { HostEntry, HostRecord };
export type MintedEnrolmentToken = z.infer<typeof MintedEnrolmentTokenSchema>;
export type EnrolmentToken = z.infer<typeof EnrolmentTokenSchema>;
export type HostEnrol = z.infer<typeof HostEnrolSchema>;

export type Outcome<T> = { ok: true; value: T } | Refused;

const HOST_COLUMNS =
  "host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at";

const toHost = (row: typeof hostsTable.$inferSelect): HostEntry =>
  HostEntrySchema.parse({
    ...row,
    health: "Healthy",
    labels: JSON.parse(row.labels),
    runtime: row.runtime === "{}" ? undefined : JSON.parse(row.runtime),
  });

type HostProtocols = Pick<Host, "channelProtocol" | "guestProtocol">;

const NO_PROTOCOLS: HostProtocols = {
  channelProtocol: { state: "NotReported" },
  guestProtocol: { state: "NotReported" },
};

const protocolsOf = async (db: D1Database, hostIds: string[]): Promise<Record<string, HostProtocols>> => {
  const byHost: Record<string, HostProtocols> = Object.fromEntries(
    hostIds.map((hostId) => [hostId, { ...NO_PROTOCOLS }]),
  );
  if (hostIds.length === 0) return byHost;
  const marks = hostIds.map(() => "?").join(", ");
  const [channel, guest] = await db.batch<{ host_id: string; oldest: number; version: number }>([
    db
      .prepare(
        `SELECT host_id, channel_protocol_oldest AS oldest, channel_protocol_version AS version FROM host_channel_protocols WHERE host_id IN (${marks})`,
      )
      .bind(...hostIds),
    db
      .prepare(
        `SELECT host_id, guest_protocol_oldest AS oldest, guest_protocol_version AS version FROM host_guest_protocols WHERE host_id IN (${marks})`,
      )
      .bind(...hostIds),
  ]);
  for (const row of channel?.results ?? []) {
    byHost[row.host_id] = {
      ...NO_PROTOCOLS,
      channelProtocol: { state: "Reported", channelProtocolOldest: row.oldest, channelProtocolVersion: row.version },
    };
  }
  for (const row of guest?.results ?? []) {
    byHost[row.host_id] = {
      ...(byHost[row.host_id] ?? NO_PROTOCOLS),
      guestProtocol: { state: "Reported", guestProtocolOldest: row.oldest, guestProtocolVersion: row.version },
    };
  }
  return byHost;
};

const mintFix = "Mint a new enrolment token and enrol with it";

export const mintEnrolmentToken = async (
  db: D1Database,
  caller: Caller,
  expiresInSeconds: number,
  origin: string,
  now: number,
): Promise<MintedEnrolmentToken> => {
  const token = randomToken();
  const enrolmentTokenId = newId();
  const expiresAt = now + expiresInSeconds * 1000;
  await db
    .prepare(
      `INSERT INTO enrolment_tokens (enrolment_token_id, token_sha256, tenant_id, principal_id, state, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'Unused', ?, ?, ?)`,
    )
    .bind(enrolmentTokenId, await sha256Hex(token), caller.tenantId, caller.principalId, expiresAt, now, now)
    .run();
  return MintedEnrolmentTokenSchema.parse({
    enrolmentToken: {
      enrolmentTokenId,
      tenantId: caller.tenantId,
      principalId: caller.principalId,
      state: "Unused",
      expiresAt: new Date(expiresAt).toISOString(),
      createdAt: now,
      updatedAt: now,
    },
    token,
    installCommand: [
      `curl -fL ${origin}/v1/releases/supervisor/Amd64 -o tumpel-supervisor`,
      "chmod +x tumpel-supervisor",
      `./tumpel-supervisor install --endpoint ${origin} --token-file -`,
    ].join(" && "),
  });
};

export const listEnrolmentTokens = async (db: D1Database, tenantId: string, now: number): Promise<EnrolmentToken[]> => {
  const { results } = await db
    .prepare(
      `SELECT enrolment_token_id, tenant_id, principal_id, state, expires_at, created_at, updated_at
      FROM enrolment_tokens WHERE tenant_id = ? AND state = 'Unused' AND expires_at > ? ORDER BY created_at`,
    )
    .bind(tenantId, now)
    .all<{
      enrolment_token_id: string;
      tenant_id: string;
      principal_id: string;
      state: string;
      expires_at: number;
      created_at: number;
      updated_at: number;
    }>();
  return results.map((row) =>
    EnrolmentTokenSchema.parse({
      enrolmentTokenId: row.enrolment_token_id,
      tenantId: row.tenant_id,
      principalId: row.principal_id,
      state: row.state,
      expiresAt: new Date(row.expires_at).toISOString(),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }),
  );
};

export const revokeEnrolmentToken = async (
  db: D1Database,
  tenantId: string,
  enrolmentTokenId: string,
  now: number,
): Promise<Outcome<null>> => {
  const revoked = await db
    .prepare(
      `DELETE FROM enrolment_tokens WHERE tenant_id = ? AND enrolment_token_id = ? AND state = 'Unused' AND expires_at > ?
      RETURNING enrolment_token_id`,
    )
    .bind(tenantId, enrolmentTokenId, now)
    .all();
  if (revoked.results.length === 1) return { ok: true, value: null };
  return refuse(404, {
    code: "NotFound",
    title: "No such enrolment token",
    detail: `your tenant has no unused, unexpired enrolment token ${enrolmentTokenId}`,
    fix: "List your enrolment tokens and revoke one of their ids",
  });
};

export const enrolHost = async (env: Env, body: HostEnrol, now: number): Promise<Outcome<HostRecord>> => {
  const key = decodeBase64(body.publicKey);
  if (key === null || key.byteLength !== 32) {
    return refuse(400, {
      code: "InvalidRequest",
      title: "Not an Ed25519 key",
      detail: "publicKey is not the base64 encoding of a 32-byte Ed25519 public key",
      fix: "Enrol with tumpel-supervisor enrol, which makes the key pair",
    });
  }
  const unknown = refuse(404, {
    code: "NotFound",
    title: "Unknown enrolment token",
    detail: "no tenant minted this enrolment token",
    fix: mintFix,
  });
  if (!TOKEN_PATTERN.test(body.enrolmentToken)) return unknown;
  const tokenHash = await sha256Hex(body.enrolmentToken);
  const token = await env.DB.prepare("SELECT tenant_id, state, expires_at FROM enrolment_tokens WHERE token_sha256 = ?")
    .bind(tokenHash)
    .first<{ tenant_id: string; state: string; expires_at: number }>();
  if (token === null) return unknown;
  const spent = refuse(410, {
    code: "EnrolmentTokenSpent",
    title: "Enrolment token spent",
    detail: "another host already enrolled with this token, and a token enrols one host",
    fix: mintFix,
  });
  if (token.state === "Spent") return spent;
  if (token.expires_at <= now) {
    return refuse(410, {
      code: "EnrolmentTokenExpired",
      title: "Enrolment token expired",
      detail: `this enrolment token expired at ${new Date(token.expires_at).toISOString()}`,
      fix: mintFix,
    });
  }
  const hostId = newId();
  await env.HOST.get(env.HOST.idFromName(hostId)).register(hostId, body.publicKey);
  const [inserted] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO hosts (${HOST_COLUMNS})
      SELECT ?, tenant_id, ?, 'Enrolled', ?, ?, ?, ?, ?, ?, ?
      FROM enrolment_tokens WHERE token_sha256 = ? AND state = 'Unused' AND expires_at > ?`,
    ).bind(
      hostId,
      body.name,
      body.architecture,
      body.cpuCount,
      body.memoryBytes,
      body.publicKey,
      body.supervisorVersion,
      now,
      now,
      tokenHash,
      now,
    ),
    env.DB.prepare(
      "UPDATE enrolment_tokens SET state = 'Spent', updated_at = ? WHERE token_sha256 = ? AND state = 'Unused'",
    ).bind(now, tokenHash),
  ]);
  if (!inserted?.meta.changes) return spent;
  const entry = await hostOf(env.DB, token.tenant_id, hostId);
  if (entry === null) throw new Error(`host ${hostId} was enrolled and then not found`);
  const [host] = await hostRecords(env, token.tenant_id, [entry]);
  if (host === undefined) throw new Error(`host ${hostId} was enrolled and then lost its record`);
  return { ok: true, value: host };
};

export type OfferSent = "Sent" | "Offline" | "Degraded" | "Incompatible";

const antigravityGuestRange = and(
  gte(hostGuestProtocols.guestProtocolVersion, ANTIGRAVITY_GUEST_PROTOCOL),
  lte(hostGuestProtocols.guestProtocolOldest, ANTIGRAVITY_GUEST_PROTOCOL),
);

export const supportsAntigravityGuest = async (db: D1Database, hostId: string): Promise<boolean> =>
  (await centralDb(db)
    .select({ hostId: hostGuestProtocols.hostId })
    .from(hostGuestProtocols)
    .where(and(eq(hostGuestProtocols.hostId, hostId), antigravityGuestRange))
    .get()) !== undefined;

export const listHosts = async (env: Pick<Env, "DB">, tenantId: string) => {
  const rows = await centralDb(env.DB)
    .select({ host: hostsTable, guest: hostGuestProtocols.guestProtocolVersion })
    .from(hostsTable)
    .leftJoin(hostGuestProtocols, and(eq(hostGuestProtocols.hostId, hostsTable.hostId), antigravityGuestRange))
    .where(eq(hostsTable.tenantId, tenantId))
    .orderBy(hostsTable.createdAt);
  return rows.map(({ host, guest }) => ({ ...toHost(host), antigravityGuest: guest !== null }));
};

const stateOf = (host: HostEntry, usage: { present: boolean } | undefined): HostEntry["state"] => {
  if (host.state === "Revoked") return "Revoked";
  if (usage === undefined) return host.state === "Enrolled" ? "Enrolled" : "Offline";
  return usage.present ? "Online" : "Offline";
};

export const hostOf = async (db: D1Database, tenantId: string, hostId: string): Promise<HostEntry | null> => {
  const row = await centralDb(db)
    .select()
    .from(hostsTable)
    .where(and(eq(hostsTable.tenantId, tenantId), eq(hostsTable.hostId, hostId)))
    .get();
  return row === undefined ? null : toHost(row);
};

export const withReportedHealth = <T extends HostEntry>(
  hosts: T[],
  reports: { hostId: string; reportedHealth: HostRecord["reportedHealth"]; present: boolean }[],
): (T & HostRecord)[] => {
  const byHost = new Map(reports.map((report) => [report.hostId, report]));
  return hosts.map((host) => {
    const report = byHost.get(host.hostId);
    return {
      ...host,
      state: stateOf(host, report),
      reportedHealth: report?.reportedHealth ?? "Healthy",
    };
  });
};

export const hostRecords = async (
  env: Pick<Env, "TENANT" | "TUMPEL_SETTINGS">,
  tenantId: string,
  hosts: HostEntry[],
): Promise<HostRecord[]> => {
  const { usage } = await tenantApi(env.TENANT, tenantId).call("listHostUsage", { tenantId });
  return withReportedHealth(hosts, usage);
};

export const listHostRecords = async (
  env: Pick<Env, "DB" | "TENANT" | "TUMPEL_SETTINGS">,
  tenantId: string,
): Promise<HostRecord[]> => hostRecords(env, tenantId, await listHosts(env, tenantId));

export const hostReads = async (env: Env, tenantId: string, hosts: HostEntry[]): Promise<Host[]> => {
  const hostIds = hosts.map((host) => host.hostId);
  const tenant = tenantApi(env.TENANT, tenantId);
  const [{ byHost: updates }, { usage }, protocols] = await Promise.all([
    tenant.call("supervisorUpdates", { hostIds }),
    tenant.call("listHostUsage", { tenantId }),
    protocolsOf(env.DB, hostIds),
  ]);
  const reports = new Map(usage.map((report) => [report.hostId, report]));
  return hosts.map((host): Host => {
    const report = reports.get(host.hostId);
    const state = stateOf(host, report);
    const read = {
      ...host,
      reportedHealth: report?.reportedHealth ?? "Healthy",
      ...(updates[host.hostId] ?? NO_SUPERVISOR_UPDATES),
      ...(protocols[host.hostId] ?? NO_PROTOCOLS),
    };
    if (report === undefined || state === "Revoked") return { ...read, state, presence: "Offline" };
    return {
      ...read,
      state,
      presence: state === "Online" ? "Online" : "Degraded",
      heardAt: new Date(report.updatedAt).toISOString(),
      negotiatedChannelProtocol: report.channelProtocol,
      usage: {
        loadAverage: report.loadAverage,
        memoryAvailableMib: report.memoryAvailableMib,
        diskBudgetMib: report.diskBudgetMib,
        diskHeldMib: report.diskHeldMib,
        memoryBudgetMib: report.memoryBudgetMib,
        memoryHeldMib: report.memoryHeldMib,
      },
    };
  });
};

export const hostNotFound = (hostId: string): Refused =>
  refuse(404, {
    code: "NotFound",
    title: "Host not found",
    detail: `your tenant has no host ${hostId}`,
    fix: "List your hosts and use one of their ids",
  });

export const HOST_DRAIN_MS = 4 * 60 * 60 * 1000;

export const revokeHost = async (
  env: Env,
  tenantId: string,
  hostId: string,
  now: number,
  drainMs: number,
): Promise<Outcome<Host>> => {
  const entry = await hostOf(env.DB, tenantId, hostId);
  if (entry === null) return hostNotFound(hostId);
  const [host] = await hostRecords(env, tenantId, [entry]);
  if (host === undefined) throw new Error(`host ${hostId} was read and then lost its record`);
  const revoked = await env.DB.prepare(
    "UPDATE hosts SET state = 'Revoked', updated_at = MAX(?, updated_at + 1) WHERE host_id = ? AND tenant_id = ? RETURNING updated_at, name",
  )
    .bind(now, hostId, tenantId)
    .first<{ updated_at: number; name: string }>();
  if (revoked === null) return hostNotFound(hostId);
  await tenantApi(env.TENANT, tenantId).call("revokeHost", {
    tenantId,
    hostId,
    hostName: revoked.name,
    drainUntil: now + drainMs,
    alreadyRevoked: entry.state === "Revoked",
  });
  return {
    ok: true,
    value: {
      ...host,
      ...NO_SUPERVISOR_UPDATES,
      ...NO_PROTOCOLS,
      state: "Revoked",
      updatedAt: revoked.updated_at,
      presence: "Offline",
    },
  };
};

export const removeHost = async (env: Env, tenantId: string, hostId: string, now: number): Promise<Outcome<null>> => {
  const revoked = await revokeHost(env, tenantId, hostId, now, 0);
  if (!revoked.ok) return revoked;
  const deleted = await centralDb(env.DB)
    .delete(hostsTable)
    .where(and(eq(hostsTable.tenantId, tenantId), eq(hostsTable.hostId, hostId), eq(hostsTable.state, "Revoked")))
    .returning({ hostId: hostsTable.hostId })
    .get();
  return deleted === undefined ? hostNotFound(hostId) : { ok: true, value: null };
};

const hostRevoked = (hostId: string): Refused =>
  refuse(410, {
    code: "HostRevoked",
    title: "Host revoked",
    detail: `host ${hostId} is revoked and takes no labels`,
    fix: "Drop it from your tenant config, or enrol the machine again and label the new host",
  });

export const setHostLabels = async (
  db: D1Database,
  tenantId: string,
  hostId: string,
  labels: string[],
  now: number,
): Promise<Outcome<HostEntry>> => {
  const host = await hostOf(db, tenantId, hostId);
  if (host === null) return hostNotFound(hostId);
  if (host.state === "Revoked") return hostRevoked(hostId);
  const labelled = await db
    .prepare(
      "UPDATE hosts SET labels = ?, updated_at = MAX(?, updated_at + 1) WHERE host_id = ? AND tenant_id = ? RETURNING updated_at",
    )
    .bind(JSON.stringify(labels), now, hostId, tenantId)
    .first<{ updated_at: number }>();
  if (labelled === null) throw new Error(`host ${hostId} was read and then not found to label`);
  return { ok: true, value: { ...host, labels, updatedAt: labelled.updated_at } };
};

export const patchHost = async (
  env: Pick<Env, "DB" | "HOST" | "TENANT">,
  tenantId: string,
  hostId: string,
  patch: z.infer<typeof HostPatchSchema>,
  now: number,
): Promise<Outcome<HostEntry>> => {
  const host = await hostOf(env.DB, tenantId, hostId);
  if (host === null) return hostNotFound(hostId);
  if (host.state === "Revoked") return hostRevokedForPatch(hostId);
  const updated = await centralDb(env.DB)
    .update(hostsTable)
    .set({
      name: patch.name,
      memoryOversubscriptionPercent: patch.memoryOversubscriptionPercent,
      diskOversubscriptionPercent: patch.diskOversubscriptionPercent,
      placement: patch.placement,
      runtime: patch.runtime === undefined ? undefined : JSON.stringify({ ...host.runtime, ...patch.runtime }),
      updatedAt: sql`MAX(${now}, ${hostsTable.updatedAt} + 1)`,
    })
    .where(
      and(
        eq(hostsTable.tenantId, tenantId),
        eq(hostsTable.hostId, hostId),
        eq(hostsTable.updatedAt, host.updatedAt),
        ne(hostsTable.state, "Revoked"),
      ),
    )
    .returning()
    .get();
  if (updated === undefined) {
    const current = await hostOf(env.DB, tenantId, hostId);
    if (current === null) return hostNotFound(hostId);
    return refusedPatch(hostId, current);
  }
  const raised =
    updated.memoryOversubscriptionPercent > host.memoryOversubscriptionPercent ||
    updated.diskOversubscriptionPercent > host.diskOversubscriptionPercent;
  if (patch.placement === "Open" || (raised && (await oversubscribing(env, tenantId, hostId)))) {
    await env.HOST.get(env.HOST.idFromName(hostId)).raiseWake();
    await tenantApi(env.TENANT, tenantId).call("hostAdmissionRaised", { tenantId, hostId, now });
  }
  return { ok: true, value: toHost(updated) };
};

const oversubscribing = async (env: Pick<Env, "TENANT">, tenantId: string, hostId: string): Promise<boolean> => {
  const { usage } = await tenantApi(env.TENANT, tenantId).call("listHostUsage", { tenantId });
  const report = usage.find((each) => each.hostId === hostId);
  return report !== undefined && oversubscribes(report.channelProtocol);
};

const refusedPatch = (hostId: string, current: HostEntry): Refused => {
  if (current.state === "Revoked") return hostRevokedForPatch(hostId);
  return refuse(409, {
    code: "Conflict",
    title: "Host changed during the patch",
    detail: `host ${hostId} changed after the patch read it; nothing was changed`,
    fix: "Read the host again, then send the patch again",
  });
};

const hostRevokedForPatch = (hostId: string): Refused =>
  refuse(410, {
    code: "HostRevoked",
    title: "Host revoked",
    detail: `host ${hostId} is revoked and takes no changes`,
    fix: "Enrol the machine again and patch the new host",
  });

export const patchHostLabels = async (
  db: D1Database,
  tenantId: string,
  hostId: string,
  patch: z.infer<typeof HostLabelsPatchSchema>,
  now: number,
): Promise<Outcome<HostEntry>> => {
  const remove = JSON.stringify(patch.remove ?? []);
  const add = JSON.stringify(patch.add ?? []);
  const row = await centralDb(db)
    .update(hostsTable)
    .set({
      labels: sql`(
        SELECT json_group_array(value) FROM (
          SELECT value, 0 AS part, key AS at FROM json_each(hosts.labels)
          WHERE value NOT IN (SELECT value FROM json_each(${remove}))
          UNION ALL
          SELECT value, 1, MIN(key) FROM json_each(${add})
          WHERE value NOT IN (
            SELECT value FROM json_each(hosts.labels) WHERE value NOT IN (SELECT value FROM json_each(${remove}))
          )
          GROUP BY value
          ORDER BY part, at
        )
      )`,
      updatedAt: sql`MAX(${now}, ${hostsTable.updatedAt} + 1)`,
    })
    .where(and(eq(hostsTable.hostId, hostId), eq(hostsTable.tenantId, tenantId), ne(hostsTable.state, "Revoked")))
    .returning()
    .get();
  if (row !== undefined) return { ok: true, value: toHost(row) };
  return (await hostOf(db, tenantId, hostId)) === null ? hostNotFound(hostId) : hostRevoked(hostId);
};
