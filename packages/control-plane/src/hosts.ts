import type { HostPatchSchema, HostSchema } from "@tumpel/schemas";
import {
  EnrolmentTokenSchema,
  type HostEnrolSchema,
  type HostLabelsPatchSchema,
  MintedEnrolmentTokenSchema,
} from "@tumpel/schemas";
import { and, eq, gt, inArray, ne, or, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  ANTIGRAVITY_GUEST_PROTOCOL,
  decodeBase64,
  type Hello,
  PREBUILD_GUEST_PROTOCOL,
  UNNAMED_MODEL_GUEST_PROTOCOL,
} from "./channel/protocol.ts";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { enrolmentTokens, hostChannelProtocols, hostGuestProtocols, hosts as hostsTable } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import { boundValue, columnDefault } from "./db/values.ts";
import { type HostEntry, HostEntrySchema, type HostRecord } from "./host-record";
import { type Refused, refuse } from "./http";
import { newId } from "./id.ts";
import type { Caller } from "./identity";
import type { Env } from "./index";
import { oversubscribes } from "./placement.ts";
import { NO_SUPERVISOR_UPDATES } from "./supervisor-updates";
import { type TenantResult, tenantApi } from "./tenant-api.ts";

export type Host = z.infer<typeof HostSchema>;
export type { HostEntry, HostRecord };
export type MintedEnrolmentToken = z.infer<typeof MintedEnrolmentTokenSchema>;
export type EnrolmentToken = z.infer<typeof EnrolmentTokenSchema>;
export type HostEnrol = z.infer<typeof HostEnrolSchema>;

export type Outcome<T> = { ok: true; value: T } | Refused;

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
  const central = centralDb(db);
  const [channel, guest] = await central.batch([
    central.select().from(hostChannelProtocols).where(inArray(hostChannelProtocols.hostId, hostIds)),
    central.select().from(hostGuestProtocols).where(inArray(hostGuestProtocols.hostId, hostIds)),
  ]);
  for (const { hostId, ...reported } of channel) {
    byHost[hostId] = { ...NO_PROTOCOLS, channelProtocol: { state: "Reported", ...reported } };
  }
  for (const { hostId, ...reported } of guest) {
    byHost[hostId] = { ...(byHost[hostId] ?? NO_PROTOCOLS), guestProtocol: { state: "Reported", ...reported } };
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
  await centralDb(db)
    .insert(enrolmentTokens)
    .values({
      enrolmentTokenId,
      tokenSha256: await sha256Hex(token),
      tenantId: caller.tenantId,
      principalId: caller.principalId,
      state: "Unused",
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });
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

const unusedTokens = (token: SQL | undefined, now: number) =>
  and(token, eq(enrolmentTokens.state, "Unused"), gt(enrolmentTokens.expiresAt, now));

export const listEnrolmentTokens = async (db: D1Database, tenantId: string, now: number): Promise<EnrolmentToken[]> => {
  const rows = await centralDb(db)
    .select({
      enrolmentTokenId: enrolmentTokens.enrolmentTokenId,
      tenantId: enrolmentTokens.tenantId,
      principalId: enrolmentTokens.principalId,
      state: enrolmentTokens.state,
      expiresAt: enrolmentTokens.expiresAt,
      createdAt: enrolmentTokens.createdAt,
      updatedAt: enrolmentTokens.updatedAt,
    })
    .from(enrolmentTokens)
    .where(unusedTokens(eq(enrolmentTokens.tenantId, tenantId), now))
    .orderBy(enrolmentTokens.createdAt);
  return rows.map((row) => EnrolmentTokenSchema.parse({ ...row, expiresAt: new Date(row.expiresAt).toISOString() }));
};

export const revokeEnrolmentToken = async (
  db: D1Database,
  tenantId: string,
  enrolmentTokenId: string,
  now: number,
): Promise<Outcome<null>> => {
  const revoked = await centralDb(db)
    .delete(enrolmentTokens)
    .where(
      unusedTokens(
        and(eq(enrolmentTokens.tenantId, tenantId), eq(enrolmentTokens.enrolmentTokenId, enrolmentTokenId)),
        now,
      ),
    )
    .returning({ enrolmentTokenId: enrolmentTokens.enrolmentTokenId });
  if (revoked.length === 1) return { ok: true, value: null };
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
  const db = centralDb(env.DB);
  const token = await db
    .select({ tenantId: enrolmentTokens.tenantId, state: enrolmentTokens.state, expiresAt: enrolmentTokens.expiresAt })
    .from(enrolmentTokens)
    .where(eq(enrolmentTokens.tokenSha256, tokenHash))
    .get();
  if (token === undefined) return unknown;
  const spent = refuse(410, {
    code: "EnrolmentTokenSpent",
    title: "Enrolment token spent",
    detail: "another host already enrolled with this token, and a token enrols one host",
    fix: mintFix,
  });
  if (token.state === "Spent") return spent;
  if (token.expiresAt <= now) {
    return refuse(410, {
      code: "EnrolmentTokenExpired",
      title: "Enrolment token expired",
      detail: `this enrolment token expired at ${new Date(token.expiresAt).toISOString()}`,
      fix: mintFix,
    });
  }
  const hostId = newId();
  await env.HOST.get(env.HOST.idFromName(hostId)).register(hostId, body.publicKey);
  const byHash = eq(enrolmentTokens.tokenSha256, tokenHash);
  const [inserted] = await db.batch([
    db.insert(hostsTable).select(
      db
        .select({
          hostId: boundValue("hostId", hostId),
          tenantId: enrolmentTokens.tenantId,
          name: boundValue("name", body.name),
          state: boundValue("state", "Enrolled"),
          architecture: boundValue("architecture", body.architecture),
          cpuCount: boundValue("cpuCount", body.cpuCount),
          memoryBytes: boundValue("memoryBytes", body.memoryBytes),
          publicKey: boundValue("publicKey", body.publicKey),
          supervisorVersion: boundValue("supervisorVersion", body.supervisorVersion),
          createdAt: boundValue("createdAt", now),
          updatedAt: boundValue("updatedAt", now),
          labels: columnDefault("labels", hostsTable.labels),
          health: columnDefault("health", hostsTable.health),
          memoryOversubscriptionPercent: columnDefault(
            "memoryOversubscriptionPercent",
            hostsTable.memoryOversubscriptionPercent,
          ),
          diskOversubscriptionPercent: columnDefault(
            "diskOversubscriptionPercent",
            hostsTable.diskOversubscriptionPercent,
          ),
          placement: columnDefault("placement", hostsTable.placement),
          runtime: columnDefault("runtime", hostsTable.runtime),
          weight: columnDefault("weight", hostsTable.weight),
          drainUntil: columnDefault("drainUntil", hostsTable.drainUntil),
        })
        .from(enrolmentTokens)
        .where(unusedTokens(byHash, now)),
    ),
    db
      .update(enrolmentTokens)
      .set({ state: "Spent", updatedAt: now })
      .where(and(byHash, eq(enrolmentTokens.state, "Unused"))),
  ]);
  if (inserted.meta.changes === 0) return spent;
  const entry = await hostOf(env.DB, token.tenantId, hostId);
  if (entry === null) throw new Error(`host ${hostId} was enrolled and then not found`);
  const [host] = await hostRecords(env, token.tenantId, [entry]);
  if (host === undefined) throw new Error(`host ${hostId} was enrolled and then lost its record`);
  return { ok: true, value: host };
};

export type OfferSent = "Sent" | "Offline" | "Incompatible";

type GuestRange = Pick<typeof hostGuestProtocols.$inferSelect, "guestProtocolOldest" | "guestProtocolVersion">;

const speaks = (guest: GuestRange | null, protocol: number): boolean =>
  guest !== null && guest.guestProtocolOldest <= protocol && guest.guestProtocolVersion >= protocol;

const speaksGuest =
  (protocol: number) =>
  async (db: D1Database, hostId: string): Promise<boolean> =>
    speaks(
      (await centralDb(db).select().from(hostGuestProtocols).where(eq(hostGuestProtocols.hostId, hostId)).get()) ??
        null,
      protocol,
    );

export const supportsAntigravityGuest = speaksGuest(ANTIGRAVITY_GUEST_PROTOCOL);
export const takesPrebuildGuest = speaksGuest(PREBUILD_GUEST_PROTOCOL);
export const takesUnnamedModelGuest = speaksGuest(UNNAMED_MODEL_GUEST_PROTOCOL);

export type HostVersions = Pick<
  Hello,
  "supervisorVersion" | "protocolVersion" | "channelProtocolOldest" | "guestProtocol"
>;

export const storeHostVersions = async (
  database: D1Database,
  hostId: string,
  versions: HostVersions,
  now: number,
): Promise<void> => {
  const db = centralDb(database);
  const { channelProtocolOldest, protocolVersion: channelProtocolVersion, guestProtocol, supervisorVersion } = versions;
  await db.batch([
    db
      .update(hostsTable)
      .set({ supervisorVersion, updatedAt: sql`max(${now}, ${hostsTable.updatedAt} + 1)` })
      .where(and(eq(hostsTable.hostId, hostId), ne(hostsTable.supervisorVersion, supervisorVersion))),
    channelProtocolOldest === undefined
      ? db.delete(hostChannelProtocols).where(eq(hostChannelProtocols.hostId, hostId))
      : db
          .insert(hostChannelProtocols)
          .values({ hostId, channelProtocolOldest, channelProtocolVersion })
          .onConflictDoUpdate({
            target: hostChannelProtocols.hostId,
            set: { channelProtocolOldest, channelProtocolVersion },
            setWhere: or(
              ne(hostChannelProtocols.channelProtocolOldest, channelProtocolOldest),
              ne(hostChannelProtocols.channelProtocolVersion, channelProtocolVersion),
            ),
          }),
    guestProtocol === undefined
      ? db.delete(hostGuestProtocols).where(eq(hostGuestProtocols.hostId, hostId))
      : db
          .insert(hostGuestProtocols)
          .values({ hostId, ...guestProtocol })
          .onConflictDoUpdate({
            target: hostGuestProtocols.hostId,
            set: guestProtocol,
            setWhere: or(
              ne(hostGuestProtocols.guestProtocolOldest, guestProtocol.guestProtocolOldest),
              ne(hostGuestProtocols.guestProtocolVersion, guestProtocol.guestProtocolVersion),
            ),
          }),
  ]);
};

export const hostRevokeFinished = async (database: D1Database, hostId: string): Promise<void> => {
  await centralDb(database).update(hostsTable).set({ drainUntil: 0 }).where(eq(hostsTable.hostId, hostId));
};

export const listHosts = async (env: Pick<Env, "DB">, tenantId: string) => {
  const rows = await centralDb(env.DB)
    .select({ host: hostsTable, guest: hostGuestProtocols })
    .from(hostsTable)
    .leftJoin(hostGuestProtocols, eq(hostGuestProtocols.hostId, hostsTable.hostId))
    .where(eq(hostsTable.tenantId, tenantId))
    .orderBy(hostsTable.createdAt);
  return rows.map(({ host, guest }) => ({
    ...toHost(host),
    antigravityGuest: speaks(guest, ANTIGRAVITY_GUEST_PROTOCOL),
    prebuildGuest: speaks(guest, PREBUILD_GUEST_PROTOCOL),
    unnamedModelGuest: speaks(guest, UNNAMED_MODEL_GUEST_PROTOCOL),
  }));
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

export const hostUsageOf = async (
  env: Pick<Env, "TENANT">,
  tenantId: string,
  hostIds: string[],
): Promise<TenantResult<"readHostUsage">["usage"]> =>
  (await tenantApi(env.TENANT, tenantId).call("readHostUsage", { tenantId, hostIds })).usage;

export const hostRecords = async (
  env: Pick<Env, "TENANT" | "TUMPEL_SETTINGS">,
  tenantId: string,
  hosts: HostEntry[],
): Promise<HostRecord[]> => {
  const usage = await hostUsageOf(
    env,
    tenantId,
    hosts.map((host) => host.hostId),
  );
  return withReportedHealth(hosts, usage);
};

export const listHostRecords = async (
  env: Pick<Env, "DB" | "TENANT" | "TUMPEL_SETTINGS">,
  tenantId: string,
): Promise<HostRecord[]> => hostRecords(env, tenantId, await listHosts(env, tenantId));

export const hostReads = async (env: Env, tenantId: string, hosts: HostEntry[]): Promise<Host[]> => {
  const hostIds = hosts.map((host) => host.hostId);
  const tenant = tenantApi(env.TENANT, tenantId);
  const [{ byHost: updates }, usage, protocols] = await Promise.all([
    tenant.call("supervisorUpdates", { hostIds }),
    hostUsageOf(env, tenantId, hostIds),
    protocolsOf(env.DB, hostIds),
  ]);
  const reports = new Map(usage.map((report) => [report.hostId, report]));
  return hosts.map((host): Host => {
    const report = reports.get(host.hostId);
    const state = stateOf(host, report);
    const read = {
      ...host,
      reportedHealth: report?.reportedHealth ?? "Healthy",
      reportedHealthDetail: report?.reportedHealthDetail,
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

const laterThan = (now: number) => sql<number>`MAX(${now}, ${hostsTable.updatedAt} + 1)`;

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
  const revoked = await centralDb(env.DB)
    .update(hostsTable)
    .set({
      state: "Revoked",
      drainUntil: sql`iif(${hostsTable.state} = 'Revoked', ${hostsTable.drainUntil}, ${now + drainMs})`,
      updatedAt: laterThan(now),
    })
    .where(and(eq(hostsTable.hostId, hostId), eq(hostsTable.tenantId, tenantId)))
    .returning({ updatedAt: hostsTable.updatedAt, name: hostsTable.name })
    .get();
  if (revoked === undefined) return hostNotFound(hostId);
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
      updatedAt: revoked.updatedAt,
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
  const labelled = await centralDb(db)
    .update(hostsTable)
    .set({ labels: JSON.stringify(labels), updatedAt: laterThan(now) })
    .where(and(eq(hostsTable.hostId, hostId), eq(hostsTable.tenantId, tenantId)))
    .returning({ updatedAt: hostsTable.updatedAt })
    .get();
  if (labelled === undefined) throw new Error(`host ${hostId} was read and then not found to label`);
  return { ok: true, value: { ...host, labels, updatedAt: labelled.updatedAt } };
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
      weight: patch.weight,
      runtime: patch.runtime === undefined ? undefined : JSON.stringify({ ...host.runtime, ...patch.runtime }),
      updatedAt: laterThan(now),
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
  const [report] = await hostUsageOf(env, tenantId, [hostId]);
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
      updatedAt: laterThan(now),
    })
    .where(and(eq(hostsTable.hostId, hostId), eq(hostsTable.tenantId, tenantId), ne(hostsTable.state, "Revoked")))
    .returning()
    .get();
  if (row !== undefined) return { ok: true, value: toHost(row) };
  return (await hostOf(db, tenantId, hostId)) === null ? hostNotFound(hostId) : hostRevoked(hostId);
};
