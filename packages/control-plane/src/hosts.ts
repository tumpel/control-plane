import {
  EnrolmentTokenSchema,
  type HostEnrolSchema,
  type HostLabelsPatchSchema,
  type HostPatchSchema,
  type HostSchema,
  type HostUsageSchema,
  MintedEnrolmentTokenSchema,
  type ReportedHostUsageSchema,
} from "@tumpel/schemas";
import { and, eq, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import { decodeBase64 } from "./channel/protocol.ts";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { hosts as hostsTable } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import { type HostEntry, HostEntrySchema, type HostRecord } from "./host-record";
import { type Refused, refuse } from "./http";
import type { Caller } from "./identity";
import type { Env } from "./index";
import { presenceGraceMs, settingsOf } from "./settings";
import { NO_SUPERVISOR_UPDATES } from "./supervisor-updates";
import { tenantApi } from "./tenant-api.ts";

export type Host = z.infer<typeof HostSchema>;
export type { HostEntry, HostRecord };
export type MintedEnrolmentToken = z.infer<typeof MintedEnrolmentTokenSchema>;
export type EnrolmentToken = z.infer<typeof EnrolmentTokenSchema>;
type ReportedHostUsage = z.infer<typeof ReportedHostUsageSchema>;
type HostUsage = z.infer<typeof HostUsageSchema>;
export type HostEnrol = z.infer<typeof HostEnrolSchema>;

export type Outcome<T> = { ok: true; value: T } | Refused;

interface HostRow {
  host_id: string;
  tenant_id: string;
  name: string;
  state: string;
  architecture: string;
  cpu_count: number;
  memory_bytes: number;
  public_key: string;
  supervisor_version: string;
  labels: string;
  memory_oversubscription_percent: number;
  created_at: number;
  updated_at: number;
}

const HOST_COLUMNS =
  "host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at";

const HOST_SELECT = `${HOST_COLUMNS}, labels, memory_oversubscription_percent`;

const toHost = (row: HostRow): HostEntry =>
  HostEntrySchema.parse({
    hostId: row.host_id,
    tenantId: row.tenant_id,
    name: row.name,
    state: row.state,
    health: "Healthy",
    architecture: row.architecture,
    cpuCount: row.cpu_count,
    memoryBytes: row.memory_bytes,
    publicKey: row.public_key,
    supervisorVersion: row.supervisor_version,
    labels: JSON.parse(row.labels),
    memoryOversubscriptionPercent: row.memory_oversubscription_percent,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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
  const enrolmentTokenId = crypto.randomUUID();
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
  const hostId = crypto.randomUUID();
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

export type OfferSent = "Sent" | "RateLimited" | "Offline" | "Degraded";

export const listHosts = async (env: Pick<Env, "DB">, tenantId: string): Promise<HostEntry[]> => {
  const { results } = await env.DB.prepare(`SELECT ${HOST_SELECT} FROM hosts WHERE tenant_id = ? ORDER BY created_at`)
    .bind(tenantId)
    .all<HostRow>();
  return results.map(toHost);
};

type HostPresence =
  | { state: HostEntry["state"]; presence: "Offline" }
  | { state: "Online" | "Offline"; presence: "Online" | "Degraded"; heardAt: string };

const presenceOf = (host: HostEntry, usage: { updatedAt: number } | undefined, heardSince: number): HostPresence => {
  if (host.state === "Revoked") return { state: "Revoked", presence: "Offline" };
  if (usage === undefined) return { state: host.state === "Enrolled" ? "Enrolled" : "Offline", presence: "Offline" };
  const heardAt = new Date(usage.updatedAt).toISOString();
  return usage.updatedAt < heardSince
    ? { state: "Offline", presence: "Degraded", heardAt }
    : { state: "Online", presence: "Online", heardAt };
};

const projectionOf = (report: ReportedHostUsage): { negotiatedChannelProtocol: number; usage: HostUsage } => ({
  negotiatedChannelProtocol: report.channelProtocol,
  usage: {
    loadAverage: report.loadAverage,
    memoryAvailableMib: report.memoryAvailableMib,
    diskBudgetMib: report.diskBudgetMib,
    diskHeldMib: report.diskHeldMib,
    memoryBudgetMib: report.memoryBudgetMib,
    memoryHeldMib: report.memoryHeldMib,
  },
});

export const hostOf = async (db: D1Database, tenantId: string, hostId: string): Promise<HostEntry | null> => {
  const row = await db
    .prepare(`SELECT ${HOST_SELECT} FROM hosts WHERE tenant_id = ? AND host_id = ?`)
    .bind(tenantId, hostId)
    .first<HostRow>();
  return row === null ? null : toHost(row);
};

export const withReportedHealth = (
  hosts: HostEntry[],
  reports: { hostId: string; reportedHealth: HostRecord["reportedHealth"]; updatedAt: number }[],
  heardSince: number,
): HostRecord[] => {
  const byHost = new Map(reports.map((report) => [report.hostId, report]));
  return hosts.map((host) => {
    const report = byHost.get(host.hostId);
    return {
      ...host,
      state: presenceOf(host, report, heardSince).state,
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
  return withReportedHealth(hosts, usage, Date.now() - presenceGraceMs(settingsOf(env)));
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
  const heardSince = Date.now() - presenceGraceMs(settingsOf(env));
  return hosts.map((host): Host => {
    const report = reports.get(host.hostId);
    const presence = presenceOf(host, report, heardSince);
    const read = {
      ...host,
      reportedHealth: report?.reportedHealth ?? "Healthy",
      ...(updates[host.hostId] ?? NO_SUPERVISOR_UPDATES),
      ...(protocols[host.hostId] ?? NO_PROTOCOLS),
    };
    if (presence.presence === "Offline") return { ...read, ...presence };
    if (report === undefined) throw new Error(`host ${host.hostId} reads ${presence.presence} without a report`);
    return { ...read, ...presence, ...projectionOf(report) };
  });
};

export const hostNotFound = (hostId: string): Refused =>
  refuse(404, {
    code: "NotFound",
    title: "Host not found",
    detail: `your tenant has no host ${hostId}`,
    fix: "List your hosts and use one of their ids",
  });

export const revokeHost = async (env: Env, tenantId: string, hostId: string, now: number): Promise<Outcome<Host>> => {
  const entry = await hostOf(env.DB, tenantId, hostId);
  if (entry === null) return hostNotFound(hostId);
  const [host] = await hostRecords(env, tenantId, [entry]);
  if (host === undefined) throw new Error(`host ${hostId} was read and then lost its record`);
  const revoked = await env.DB.prepare(
    "UPDATE hosts SET state = 'Revoked', updated_at = MAX(?, updated_at + 1) WHERE host_id = ? AND tenant_id = ? RETURNING updated_at",
  )
    .bind(now, hostId, tenantId)
    .first<{ updated_at: number }>();
  if (revoked === null) throw new Error(`host ${hostId} was read and then not found to revoke`);
  await tenantApi(env.TENANT, tenantId).call("forgetHostUsage", { hostId });
  await env.HOST.get(env.HOST.idFromName(hostId)).revoke("the tenant revoked this host");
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
  env: Pick<Env, "DB" | "TENANT">,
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
    .returning({ hostId: hostsTable.hostId })
    .get();
  const current = await hostOf(env.DB, tenantId, hostId);
  if (current === null) return hostNotFound(hostId);
  if (updated === undefined) return refusedPatch(hostId, current);
  if ((patch.memoryOversubscriptionPercent ?? 0) > host.memoryOversubscriptionPercent)
    await tenantApi(env.TENANT, tenantId).call("hostAdmissionRaised", { tenantId, hostId, now });
  return { ok: true, value: current };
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
  const row = await db
    .prepare(
      `UPDATE hosts SET labels = (
        SELECT json_group_array(value) FROM (
          SELECT value, 0 AS part, key AS at FROM json_each(hosts.labels)
          WHERE value NOT IN (SELECT value FROM json_each(?1))
          UNION ALL
          SELECT value, 1, MIN(key) FROM json_each(?2)
          WHERE value NOT IN (
            SELECT value FROM json_each(hosts.labels) WHERE value NOT IN (SELECT value FROM json_each(?1))
          )
          GROUP BY value
          ORDER BY part, at
        )
      ), updated_at = MAX(?3, updated_at + 1)
      WHERE host_id = ?4 AND tenant_id = ?5 AND state != 'Revoked'
      RETURNING ${HOST_SELECT}`,
    )
    .bind(JSON.stringify(patch.remove ?? []), JSON.stringify(patch.add ?? []), now, hostId, tenantId)
    .first<HostRow>();
  if (row !== null) return { ok: true, value: toHost(row) };
  return (await hostOf(db, tenantId, hostId)) === null ? hostNotFound(hostId) : hostRevoked(hostId);
};
