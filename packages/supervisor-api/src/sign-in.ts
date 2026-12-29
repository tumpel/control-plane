import { eq } from "drizzle-orm";
import { addressOf } from "../../control-plane/src/budgets.ts";
import { sha256Hex } from "../../control-plane/src/crypto.ts";
import { hosts } from "../../control-plane/src/db/central-schema.ts";
import { centralDb } from "../../control-plane/src/db/client.ts";
import { fromBase64 } from "../../control-plane/src/envelope.ts";
import { within } from "../../control-plane/src/within.ts";
import type { TenantHosts } from "../../control-plane/src/work.ts";
import { type BudgetEnv, overBudget } from "./budget.ts";
import { problem } from "./problem.ts";

export interface SignedHost {
  hostId: string;
  tenantId: string;
  signedAt: string;
}

export interface SignInEnv extends BudgetEnv {
  DB: D1Database;
  TENANT: { getByName(tenantId: string): TenantHosts };
  SIGNED_HOSTS: string[];
}

type SignedIn = { ok: true; host: SignedHost; isRevoked: boolean } | { ok: false; refusal: Response };

const CONTEXT = "tumpel-host-request-v1";
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const READ_MS = 10_000;
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/;

const refuse = (...refusal: Parameters<typeof problem>): SignedIn => ({ ok: false, refusal: problem(...refusal) });

const verifies = async (publicKey: string, signature: string, signed: string): Promise<boolean> => {
  if (!SIGNATURE.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", fromBase64(publicKey), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, fromBase64(signature), new TextEncoder().encode(signed));
};

const signerOf = async (env: SignInEnv, request: Request, hostId: string, body: string): Promise<SignedIn> => {
  const { pathname } = new URL(request.url);
  const [host, digest] = await Promise.all([
    within(
      READ_MS,
      "the hosts table",
      centralDb(env.DB)
        .select({
          name: hosts.name,
          tenantId: hosts.tenantId,
          publicKey: hosts.publicKey,
          state: hosts.state,
        })
        .from(hosts)
        .where(eq(hosts.hostId, hostId))
        .get(),
    ),
    sha256Hex(body),
  ]);
  if (host === undefined || !env.SIGNED_HOSTS.includes(host.name)) {
    return refuse(404, {
      code: "NotFound",
      title: "Host not let in",
      detail: `No host that signs its requests is let in under ${pathname}`,
      fix: "Use the channel of the host, or enrol it with tumpel-supervisor enrol",
    });
  }
  const signedAt = request.headers.get("tumpel-signed-at") ?? "";
  const now = Date.now();
  if (!(Math.abs(now - Date.parse(signedAt)) <= CLOCK_SKEW_MS)) {
    return refuse(401, {
      code: "ClockSkew",
      title: "The clock of this host is off",
      detail: `This request was signed at ${signedAt}, and it is ${new Date(now).toISOString()} here`,
      fix: "Set the clock of the host. It then goes on by itself",
    });
  }
  const signed = [CONTEXT, request.method, pathname, signedAt, digest].join("\0");
  if (!(await verifies(host.publicKey, request.headers.get("tumpel-signature") ?? "", signed))) {
    return refuse(401, {
      code: "BadSignature",
      title: "The signature does not match",
      detail: `The key of host ${hostId} did not sign this request`,
      fix: "Enrol the host again with tumpel-supervisor enrol",
    });
  }
  return { ok: true, host: { hostId, tenantId: host.tenantId, signedAt }, isRevoked: host.state === "Revoked" };
};

export const signIn = async (env: SignInEnv, request: Request, hostId: string, body: string): Promise<SignedIn> => {
  const signed = await signerOf(env, request, hostId, body);
  const refusal = await (signed.ok
    ? overBudget(env.HOST_BUDGET, {
        endpoint: "SupervisorApi",
        tenantId: signed.host.tenantId,
        clientKind: "Host",
        clientId: hostId,
      })
    : overBudget(env.ADDRESS_BUDGET, addressOf(request)));
  if (refusal !== null) return { ok: false, refusal };
  if (!signed.ok) return signed;
  const finishes = () => within(READ_MS, "the tenant", env.TENANT.getByName(signed.host.tenantId).hostFinishes(hostId));
  if (signed.isRevoked && !(await finishes())) {
    return refuse(403, {
      code: "HostRevoked",
      title: "Host revoked",
      detail: `Your tenant revoked host ${hostId}`,
      fix: "Enrol the machine again as a new host",
    });
  }
  return signed;
};
