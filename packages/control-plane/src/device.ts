import { DeviceSchema } from "@tumpel/schemas";
import { and, count, eq, gt, lt, lte, notExists } from "drizzle-orm";
import type { z } from "zod";
import { randomToken, sha256Hex } from "./crypto";
import { deviceApprovals, deviceCodes, devices } from "./db/central-schema.ts";
import { type CentralDb, centralDb } from "./db/client.ts";
import { boundValue, singleRow } from "./db/values.ts";
import { newId } from "./id.ts";
import type { Caller } from "./identity";

export type Device = z.infer<typeof DeviceSchema>;

export const DEVICE_CODE_TTL_MS = 600_000;
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;

export interface DeviceCodeLimits {
  perClient: number;
  total: number;
}

export const DEVICE_CODE_LIMITS: DeviceCodeLimits = { perClient: 5, total: 200 };

export type PollError = "invalid_grant" | "expired_token" | "slow_down" | "authorization_pending";

export type PollOutcome = { ok: true; accessToken: string } | { ok: false; error: PollError };

export const GRANT_ERRORS: Record<PollError, string> = {
  invalid_grant: "the device code is unknown, denied or already used; run tumpel login again",
  expired_token: "the device code expired; run tumpel login again",
  slow_down: "polling too fast; wait the interval plus five seconds",
  authorization_pending: "waiting for approval in the browser",
};

const newUserCode = (): string => {
  let code = "";
  while (code.length < USER_CODE_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      if (byte < 240 && code.length < USER_CODE_LENGTH) code += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
    }
  }
  return code;
};

export const formatUserCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

export const parseUserCode = (input: string): string | null => {
  const code = input.toUpperCase().replace(/[\s-]/g, "");
  if (code.length !== USER_CODE_LENGTH) return null;
  return [...code].every((char) => USER_CODE_ALPHABET.includes(char)) ? code : null;
};

export const startDeviceCode = async (
  binding: D1Database,
  deviceName: string,
  clientIp: string,
  limits: DeviceCodeLimits,
  intervalSeconds: number,
  now: number,
): Promise<{ deviceCode: string; userCode: string } | null> => {
  const deviceCode = randomToken();
  const userCode = newUserCode();
  const db = centralDb(binding);
  const live = gt(deviceCodes.expiresAt, now);
  const total = db.select({ count: count() }).from(deviceCodes).where(live);
  const forClient = db
    .select({ count: count() })
    .from(deviceCodes)
    .where(and(eq(deviceCodes.clientIp, clientIp), live));
  const [, [inserted]] = await db.batch([
    db.delete(deviceCodes).where(lte(deviceCodes.expiresAt, now)),
    db
      .insert(deviceCodes)
      .select(
        db
          .select({
            deviceCodeSha256: boundValue("deviceCodeSha256", await sha256Hex(deviceCode)),
            userCode: boundValue("userCode", userCode),
            deviceName: boundValue("deviceName", deviceName),
            clientIp: boundValue("clientIp", clientIp),
            createdAt: boundValue("createdAt", now),
            expiresAt: boundValue("expiresAt", now + DEVICE_CODE_TTL_MS),
            intervalS: boundValue("intervalS", intervalSeconds),
            lastPolledAt: boundValue("lastPolledAt", now),
          })
          .from(singleRow)
          .where(and(lt(total, limits.total), lt(forClient, limits.perClient))),
      )
      .returning({ userCode: deviceCodes.userCode }),
  ]);
  return inserted === undefined ? null : { deviceCode, userCode };
};

const undecided = (db: CentralDb, userCode: string, now: number) =>
  and(
    eq(deviceCodes.userCode, userCode),
    gt(deviceCodes.expiresAt, now),
    notExists(
      db
        .select({ codeHash: deviceApprovals.deviceCodeSha256 })
        .from(deviceApprovals)
        .where(eq(deviceApprovals.deviceCodeSha256, deviceCodes.deviceCodeSha256)),
    ),
  );

export interface PendingDeviceCode {
  userCode: string;
  deviceName: string;
}

export const pendingDeviceCode = async (
  binding: D1Database,
  userCode: string,
  now: number,
): Promise<PendingDeviceCode | null> => {
  const db = centralDb(binding);
  const row = await db
    .select({ userCode: deviceCodes.userCode, deviceName: deviceCodes.deviceName })
    .from(deviceCodes)
    .where(undecided(db, userCode, now))
    .get();
  return row ?? null;
};

export const denyDeviceCode = async (binding: D1Database, userCode: string, now: number): Promise<boolean> => {
  const db = centralDb(binding);
  const denied = await db
    .delete(deviceCodes)
    .where(undecided(db, userCode, now))
    .returning({ userCode: deviceCodes.userCode });
  return denied.length === 1;
};

export const approveDeviceCode = async (
  binding: D1Database,
  userCode: string,
  caller: Caller,
  now: number,
): Promise<Device | null> => {
  const db = centralDb(binding);
  const pending = await db
    .select({ deviceCodeSha256: deviceCodes.deviceCodeSha256, deviceName: deviceCodes.deviceName })
    .from(deviceCodes)
    .where(undecided(db, userCode, now))
    .get();
  if (pending === undefined) return null;
  const deviceId = newId();
  const [approved] = await db
    .insert(deviceApprovals)
    .values({
      deviceCodeSha256: pending.deviceCodeSha256,
      deviceId,
      tenantId: caller.tenantId,
      principalId: caller.principalId,
      approvedAt: now,
    })
    .onConflictDoNothing()
    .returning({ deviceId: deviceApprovals.deviceId });
  if (approved === undefined) return null;
  return DeviceSchema.parse({
    deviceId,
    tenantId: caller.tenantId,
    principalId: caller.principalId,
    name: pending.deviceName,
    createdAt: now,
    lastUsedAt: now,
  });
};

export const pollDeviceCode = async (
  binding: D1Database,
  deviceCode: string,
  slowDownStepSeconds: number,
  now: number,
): Promise<PollOutcome> => {
  const codeHash = await sha256Hex(deviceCode);
  const db = centralDb(binding);
  const byHash = eq(deviceCodes.deviceCodeSha256, codeHash);
  const approval = eq(deviceApprovals.deviceCodeSha256, deviceCodes.deviceCodeSha256);
  const row = await db
    .select({
      expiresAt: deviceCodes.expiresAt,
      intervalS: deviceCodes.intervalS,
      lastPolledAt: deviceCodes.lastPolledAt,
      deviceId: deviceApprovals.deviceId,
    })
    .from(deviceCodes)
    .leftJoin(deviceApprovals, approval)
    .where(byHash)
    .get();
  if (row === undefined) return { ok: false, error: "invalid_grant" };
  if (now >= row.expiresAt) {
    await db.delete(deviceCodes).where(byHash).run();
    return { ok: false, error: "expired_token" };
  }
  if (now - row.lastPolledAt < row.intervalS * 1000) {
    await db
      .update(deviceCodes)
      .set({ intervalS: row.intervalS + slowDownStepSeconds, lastPolledAt: now })
      .where(byHash)
      .run();
    return { ok: false, error: "slow_down" };
  }
  if (row.deviceId === null) {
    await db.update(deviceCodes).set({ lastPolledAt: now }).where(byHash).run();
    return { ok: false, error: "authorization_pending" };
  }
  const accessToken = randomToken();
  const [[issued]] = await db.batch([
    db
      .insert(devices)
      .select(
        db
          .select({
            deviceId: deviceApprovals.deviceId,
            tokenSha256: boundValue("tokenSha256", await sha256Hex(accessToken)),
            tenantId: deviceApprovals.tenantId,
            principalId: deviceApprovals.principalId,
            name: deviceCodes.deviceName,
            createdAt: deviceApprovals.approvedAt,
            lastUsedAt: deviceApprovals.approvedAt,
          })
          .from(deviceCodes)
          .innerJoin(deviceApprovals, approval)
          .where(byHash),
      )
      .returning({ deviceId: devices.deviceId }),
    db.delete(deviceCodes).where(byHash),
  ]);
  if (issued === undefined) return { ok: false, error: "invalid_grant" };
  return { ok: true, accessToken };
};

export const listDevices = async (binding: D1Database, caller: Caller): Promise<Device[]> => {
  const rows = await centralDb(binding)
    .select({
      deviceId: devices.deviceId,
      tenantId: devices.tenantId,
      principalId: devices.principalId,
      name: devices.name,
      createdAt: devices.createdAt,
      lastUsedAt: devices.lastUsedAt,
    })
    .from(devices)
    .where(and(eq(devices.tenantId, caller.tenantId), eq(devices.principalId, caller.principalId)))
    .orderBy(devices.createdAt, devices.deviceId);
  return rows.map((row) => DeviceSchema.parse(row));
};

export const revokeDevice = async (binding: D1Database, caller: Caller, deviceId: string): Promise<boolean> => {
  const revoked = await centralDb(binding)
    .delete(devices)
    .where(
      and(
        eq(devices.tenantId, caller.tenantId),
        eq(devices.principalId, caller.principalId),
        eq(devices.deviceId, deviceId),
      ),
    )
    .returning({ deviceId: devices.deviceId });
  return revoked.length === 1;
};
