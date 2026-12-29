import { EnrolledHostSchema, HostEnrolSchema } from "@tumpel/schemas";
import { and, eq, gt, type SQL } from "drizzle-orm";
import { decodeBase64 } from "./channel/protocol.ts";
import { sha256Hex, TOKEN_PATTERN } from "./crypto.ts";
import { enrolmentTokens, hosts as hostsTable } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import { boundValue, columnDefault } from "./db/values.ts";
import { toHost } from "./host-record.ts";
import { json, parseBody, problem } from "./http.ts";
import { newId } from "./id.ts";

export interface EnrolEnv {
  DB: D1Database;
  HOST: { getByName(hostId: string): { register(hostId: string, publicKey: string): Promise<void> } };
}

const mintFix = "Mint a new enrolment token and enrol with it";

export const unusedTokens = (token: SQL | undefined, now: number) =>
  and(token, eq(enrolmentTokens.state, "Unused"), gt(enrolmentTokens.expiresAt, now));

export const enrolHost = async (request: Request, env: EnrolEnv): Promise<Response> => {
  const parsed = await parseBody(request, HostEnrolSchema, "enrol");
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const key = decodeBase64(body.publicKey);
  if (key === null || key.byteLength !== 32) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Not an Ed25519 key",
      detail: "publicKey is not the base64 encoding of a 32-byte Ed25519 public key",
      fix: "Enrol with tumpel-supervisor enrol, which makes the key pair",
    });
  }
  const unknown = problem(404, {
    code: "NotFound",
    title: "Unknown enrolment token",
    detail: "no tenant minted this enrolment token",
    fix: mintFix,
  });
  if (!TOKEN_PATTERN.test(body.enrolmentToken)) return unknown;
  const tokenHash = await sha256Hex(body.enrolmentToken);
  const now = Date.now();
  const db = centralDb(env.DB);
  const token = await db
    .select({ tenantId: enrolmentTokens.tenantId, state: enrolmentTokens.state, expiresAt: enrolmentTokens.expiresAt })
    .from(enrolmentTokens)
    .where(eq(enrolmentTokens.tokenSha256, tokenHash))
    .get();
  if (token === undefined) return unknown;
  const spent = problem(410, {
    code: "EnrolmentTokenSpent",
    title: "Enrolment token spent",
    detail: "another host already enrolled with this token, and a token enrols one host",
    fix: mintFix,
  });
  if (token.state === "Spent") return spent;
  if (token.expiresAt <= now) {
    return problem(410, {
      code: "EnrolmentTokenExpired",
      title: "Enrolment token expired",
      detail: `this enrolment token expired at ${new Date(token.expiresAt).toISOString()}`,
      fix: mintFix,
    });
  }
  const hostId = newId();
  await env.HOST.getByName(hostId).register(hostId, body.publicKey);
  const byHash = eq(enrolmentTokens.tokenSha256, tokenHash);
  const [inserted] = await db.batch([
    db
      .insert(hostsTable)
      .select(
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
          })
          .from(enrolmentTokens)
          .where(unusedTokens(byHash, now)),
      )
      .returning(),
    db
      .update(enrolmentTokens)
      .set({ state: "Spent", updatedAt: now })
      .where(and(byHash, eq(enrolmentTokens.state, "Unused"))),
  ]);
  const [host] = inserted;
  if (host === undefined) return spent;
  return json(EnrolledHostSchema.parse({ ...toHost(host), reportedHealth: "Healthy" }));
};
