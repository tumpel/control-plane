import {
  AuthorizationServerMetadataSchema,
  OAuthClientSchema,
  OAuthGrantSchema,
  OAuthTokenSchema,
  PrincipalRoleSchema,
  ProtectedResourceMetadataSchema,
} from "@tumpel/schemas";
import { and, desc, eq, exists, gt, lte, max, notExists } from "drizzle-orm";
import { z } from "zod";
import { base64Url, randomToken, sameSecret, sha256Hex } from "./crypto";
import {
  memberships,
  oauthClients,
  oauthCodes,
  oauthRefreshRotations,
  oauthRequests,
  oauthTokens,
} from "./db/central-schema.ts";
import { type CentralDb, centralDb } from "./db/client.ts";
import { boundValue } from "./db/values.ts";
import { fromBase64 } from "./envelope";
import type { OAuthErrorCode } from "./http";
import { type Caller, personCaller, type SignedInCaller } from "./identity";

export const AUTHORIZE_PATH = "/oauth/authorize";
export const CONSENT_PATH = "/oauth/consent";
export const TOKEN_PATH = "/oauth/token";
export const REGISTER_PATH = "/oauth/register";
export const REVOKE_PATH = "/oauth/revoke";
export const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
export const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";
export const SCOPE = "tumpel";
export const CONNECTOR_ORIGINS = ["https://claude.ai", "https://chatgpt.com", "https://chat.mistral.ai"];

const REQUEST_TTL_MS = 600_000;
const CODE_TTL_MS = 120_000;
const ACCESS_TTL_MS = 3_600_000;
const REFRESH_TTL_MS = 2_592_000_000;
const CLIENT_TTL_MS = 3_600_000;
const CLIENT_NAME_LIMIT = 100;
const STATE_LIMIT = 512;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

type OAuthClient = z.infer<typeof OAuthClientSchema>;
type OAuthToken = z.infer<typeof OAuthTokenSchema>;
type OAuthGrant = z.infer<typeof OAuthGrantSchema>;

export const resourceOf = (origin: string): string => `${origin}/mcp`;

export const resourceMetadataUrl = (origin: string): string => `${origin}${PROTECTED_RESOURCE_PATH}/mcp`;

export const protectedResourceMetadata = (origin: string): unknown =>
  ProtectedResourceMetadataSchema.parse({
    resource: resourceOf(origin),
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "tumpel",
  });

export const authorizationServerMetadata = (origin: string): unknown =>
  AuthorizationServerMetadataSchema.parse({
    issuer: origin,
    authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
    token_endpoint: `${origin}${TOKEN_PATH}`,
    revocation_endpoint: `${origin}${REVOKE_PATH}`,
    registration_endpoint: `${origin}${REGISTER_PATH}`,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    resource_indicators_supported: true,
  });

export interface AuthorizationRequest {
  requestId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  firstParty: boolean;
}

export type Refusal = { error: OAuthErrorCode; description: string };

export type TokenOutcome = { ok: true; token: OAuthToken } | ({ ok: false } & Refusal);

const parsedUrl = (value: string): URL | null => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

const REDIRECT_HOST_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

export const usableRedirect = (value: string): boolean => {
  const url = parsedUrl(value);
  return (
    url !== null &&
    url.protocol === "https:" &&
    url.hash === "" &&
    url.username === "" &&
    url.password === "" &&
    REDIRECT_HOST_PATTERN.test(url.hostname)
  );
};

export const clientName = (name: string | undefined): string =>
  name !== undefined && name.trim() !== "" ? name.trim().slice(0, CLIENT_NAME_LIMIT) : "an MCP client";

export const registerClient = async (
  binding: D1Database,
  name: string,
  redirectUris: string[],
  now: number,
): Promise<OAuthClient> => {
  const clientId = randomToken();
  const db = centralDb(binding);
  await db.batch([
    db.delete(oauthClients).where(
      and(
        lte(oauthClients.createdAt, now - CLIENT_TTL_MS),
        eq(oauthClients.firstParty, 0),
        notExists(
          db
            .select({ clientId: oauthTokens.clientId })
            .from(oauthTokens)
            .where(and(eq(oauthTokens.clientId, oauthClients.clientId), gt(oauthTokens.expiresAt, now))),
        ),
        notExists(
          db
            .select({ clientId: oauthRequests.clientId })
            .from(oauthRequests)
            .where(and(eq(oauthRequests.clientId, oauthClients.clientId), gt(oauthRequests.expiresAt, now))),
        ),
      ),
    ),
    db
      .insert(oauthClients)
      .values({ clientId, clientName: name, redirectUris: JSON.stringify(redirectUris), createdAt: now }),
  ]);
  return OAuthClientSchema.parse({
    client_id: clientId,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: SCOPE,
  });
};

export interface RegisteredClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

export const clientFor = async (binding: D1Database, clientId: string): Promise<RegisteredClient | null> => {
  const row = await centralDb(binding)
    .select({
      clientId: oauthClients.clientId,
      clientName: oauthClients.clientName,
      redirectUris: oauthClients.redirectUris,
    })
    .from(oauthClients)
    .where(eq(oauthClients.clientId, clientId))
    .get();
  if (row === undefined) return null;
  const parsed: unknown = JSON.parse(row.redirectUris);
  const redirectUris = Array.isArray(parsed) ? parsed.filter((uri): uri is string => typeof uri === "string") : [];
  return { clientId: row.clientId, clientName: row.clientName, redirectUris };
};

export interface AuthorizeAsk {
  responseType: string;
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  codeChallengeMethod: string;
  resources: string[];
}

export const readAuthorizeAsk = (url: URL): AuthorizeAsk => {
  const one = (name: string): string => {
    const values = url.searchParams.getAll(name);
    return values.length === 1 ? (values[0] ?? "") : "";
  };
  const states = url.searchParams.getAll("state");
  return {
    responseType: one("response_type"),
    clientId: one("client_id"),
    redirectUri: one("redirect_uri"),
    state: states.length === 1 ? (states[0] ?? null) : null,
    codeChallenge: one("code_challenge"),
    codeChallengeMethod: one("code_challenge_method"),
    resources: url.searchParams.getAll("resource"),
  };
};

const resourceMismatch = (resources: string[], origin: string): boolean =>
  resources.some((resource) => resource !== resourceOf(origin) && resource !== origin);

export const redirectFor = (ask: AuthorizeAsk, client: RegisteredClient): string | null => {
  if (ask.redirectUri === "") return client.redirectUris.length === 1 ? (client.redirectUris[0] ?? null) : null;
  return client.redirectUris.includes(ask.redirectUri) ? ask.redirectUri : null;
};

export const askRefusal = (ask: AuthorizeAsk, origin: string): Refusal | null => {
  if (ask.responseType !== "code") {
    return { error: "unsupported_response_type", description: "response_type must be code" };
  }
  if (ask.codeChallengeMethod !== "S256") {
    return { error: "invalid_request", description: "code_challenge_method must be S256" };
  }
  if (!CHALLENGE_PATTERN.test(ask.codeChallenge)) {
    return { error: "invalid_request", description: "code_challenge must be a base64url SHA-256 digest" };
  }
  if (ask.state !== null && ask.state.length > STATE_LIMIT) {
    return { error: "invalid_request", description: `state holds at most ${STATE_LIMIT} characters` };
  }
  if (resourceMismatch(ask.resources, origin)) {
    return { error: "invalid_target", description: `resource must be ${resourceOf(origin)}` };
  }
  return null;
};

export const redirectBack = (
  redirectUri: string,
  state: string | null,
  origin: string,
  answer: Record<string, string>,
): string => {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(answer)) url.searchParams.set(name, value);
  if (state !== null) url.searchParams.set("state", state);
  url.searchParams.set("iss", origin);
  return url.toString();
};

export const startAuthorization = async (
  binding: D1Database,
  ask: AuthorizeAsk,
  redirectUri: string,
  now: number,
): Promise<string> => {
  const requestId = randomToken();
  const db = centralDb(binding);
  await db.batch([
    db.delete(oauthRequests).where(lte(oauthRequests.expiresAt, now)),
    db.insert(oauthRequests).values({
      requestId,
      clientId: ask.clientId,
      redirectUri,
      state: ask.state ?? "",
      stateSent: ask.state === null ? 0 : 1,
      codeChallenge: ask.codeChallenge,
      createdAt: now,
      expiresAt: now + REQUEST_TTL_MS,
    }),
  ]);
  return requestId;
};

export const pendingAuthorization = async (
  binding: D1Database,
  requestId: string,
  now: number,
): Promise<AuthorizationRequest | null> => {
  const row = await centralDb(binding)
    .select({
      requestId: oauthRequests.requestId,
      clientId: oauthRequests.clientId,
      clientName: oauthClients.clientName,
      redirectUri: oauthRequests.redirectUri,
      state: oauthRequests.state,
      stateSent: oauthRequests.stateSent,
      codeChallenge: oauthRequests.codeChallenge,
      firstParty: oauthClients.firstParty,
    })
    .from(oauthRequests)
    .innerJoin(oauthClients, eq(oauthClients.clientId, oauthRequests.clientId))
    .where(and(eq(oauthRequests.requestId, requestId), gt(oauthRequests.expiresAt, now), eq(oauthRequests.spent, 0)))
    .get();
  if (row === undefined) return null;
  return {
    requestId: row.requestId,
    clientId: row.clientId,
    clientName: row.clientName,
    redirectUri: row.redirectUri,
    state: row.stateSent === 0 ? null : row.state,
    codeChallenge: row.codeChallenge,
    firstParty: row.firstParty === 1,
  };
};

export const forgetAuthorization = async (binding: D1Database, requestId: string): Promise<void> => {
  await centralDb(binding).delete(oauthRequests).where(eq(oauthRequests.requestId, requestId)).run();
};

export interface RequestClient {
  clientName: string;
  redirectUri: string;
  spent: boolean;
}

export const requestClient = async (binding: D1Database, requestId: string): Promise<RequestClient | null> => {
  const row = await centralDb(binding)
    .select({ clientName: oauthClients.clientName, redirectUri: oauthRequests.redirectUri, spent: oauthRequests.spent })
    .from(oauthRequests)
    .innerJoin(oauthClients, eq(oauthClients.clientId, oauthRequests.clientId))
    .where(eq(oauthRequests.requestId, requestId))
    .get();
  if (row === undefined) return null;
  const redirectUri = parsedUrl(row.redirectUri);
  if (redirectUri === null) return null;
  return { clientName: row.clientName, redirectUri: redirectUri.toString(), spent: row.spent === 1 };
};

export const grantCode = async (
  binding: D1Database,
  request: AuthorizationRequest,
  caller: Caller,
  now: number,
): Promise<string | null> => {
  const db = centralDb(binding);
  const spent = await db
    .update(oauthRequests)
    .set({ spent: 1 })
    .where(
      and(eq(oauthRequests.requestId, request.requestId), eq(oauthRequests.spent, 0), gt(oauthRequests.expiresAt, now)),
    )
    .returning({ requestId: oauthRequests.requestId })
    .get();
  if (spent === undefined) return null;
  const code = randomToken();
  await db.batch([
    db.delete(oauthCodes).where(lte(oauthCodes.expiresAt, now)),
    db.insert(oauthCodes).values({
      codeSha256: await sha256Hex(code),
      clientId: request.clientId,
      tenantId: caller.tenantId,
      principalId: caller.principalId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      createdAt: now,
      expiresAt: now + CODE_TTL_MS,
    }),
  ]);
  return code;
};

const pkceMatches = async (verifier: string, challenge: string): Promise<boolean> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return sameSecret(base64Url(digest), challenge);
};

interface Grant {
  grantId: string;
  clientId: string;
  tenantId: string;
  principalId: string;
}

const tokenAnswer = (accessToken: string, refreshToken: string): OAuthToken =>
  OAuthTokenSchema.parse({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refreshToken,
    scope: SCOPE,
  });

const issue = async (db: CentralDb, grant: Grant, now: number): Promise<OAuthToken> => {
  const accessToken = randomToken();
  const refreshToken = randomToken();
  const row = (tokenSha256: string, kind: string, ttl: number) =>
    db.insert(oauthTokens).values({
      tokenSha256,
      ...grant,
      kind,
      createdAt: now,
      expiresAt: now + ttl,
    });
  await db.batch([
    db.delete(oauthTokens).where(lte(oauthTokens.expiresAt, now)),
    row(await sha256Hex(accessToken), "access", ACCESS_TTL_MS),
    row(await sha256Hex(refreshToken), "refresh", REFRESH_TTL_MS),
  ]);
  return tokenAnswer(accessToken, refreshToken);
};

const revokeGrant = async (db: CentralDb, grantId: string): Promise<void> => {
  await db.delete(oauthTokens).where(eq(oauthTokens.grantId, grantId)).run();
};

const refuseGrant = (error: OAuthErrorCode, description: string): TokenOutcome => ({ ok: false, error, description });

export interface CodeRedemption {
  code: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  resources: string[];
}

export const redeemCode = async (
  binding: D1Database,
  redemption: CodeRedemption,
  origin: string,
  now: number,
): Promise<TokenOutcome> => {
  if (!VERIFIER_PATTERN.test(redemption.codeVerifier)) {
    return refuseGrant("invalid_request", "code_verifier must hold 43 to 128 unreserved characters");
  }
  if (resourceMismatch(redemption.resources, origin)) {
    return refuseGrant("invalid_target", `resource must be ${resourceOf(origin)}`);
  }
  const codeHash = await sha256Hex(redemption.code);
  const db = centralDb(binding);
  const spent = await db
    .update(oauthCodes)
    .set({ spent: 1 })
    .where(and(eq(oauthCodes.codeSha256, codeHash), eq(oauthCodes.spent, 0)))
    .returning({
      clientId: oauthCodes.clientId,
      tenantId: oauthCodes.tenantId,
      principalId: oauthCodes.principalId,
      redirectUri: oauthCodes.redirectUri,
      codeChallenge: oauthCodes.codeChallenge,
      expiresAt: oauthCodes.expiresAt,
    })
    .get();
  if (spent === undefined) {
    await revokeGrant(db, codeHash);
    return refuseGrant("invalid_grant", "the authorization code is unknown or already used");
  }
  if (spent.expiresAt <= now) return refuseGrant("invalid_grant", "the authorization code expired");
  if (spent.clientId !== redemption.clientId) {
    return refuseGrant("invalid_grant", "the authorization code was issued to another client");
  }
  if (redemption.redirectUri !== spent.redirectUri) {
    return refuseGrant("invalid_grant", "redirect_uri does not match the one the authorization carried");
  }
  if (!(await pkceMatches(redemption.codeVerifier, spent.codeChallenge))) {
    return refuseGrant("invalid_grant", "code_verifier does not match the code_challenge");
  }
  const grant = {
    grantId: codeHash,
    clientId: spent.clientId,
    tenantId: spent.tenantId,
    principalId: spent.principalId,
  };
  return { ok: true, token: await issue(db, grant, now) };
};

export const refreshGrant = async (
  binding: D1Database,
  refreshToken: string,
  clientId: string,
  origin: string,
  resources: string[],
  now: number,
): Promise<TokenOutcome> => {
  if (resourceMismatch(resources, origin)) {
    return refuseGrant("invalid_target", `resource must be ${resourceOf(origin)}`);
  }
  const refreshHash = await sha256Hex(refreshToken);
  const db = centralDb(binding);
  const presented = await db
    .select({
      grantId: oauthTokens.grantId,
      clientId: oauthTokens.clientId,
      expiresAt: oauthTokens.expiresAt,
      spent: oauthTokens.spent,
      nonce: oauthRefreshRotations.nonce,
    })
    .from(oauthTokens)
    .leftJoin(oauthRefreshRotations, eq(oauthRefreshRotations.parentSha256, oauthTokens.tokenSha256))
    .where(and(eq(oauthTokens.tokenSha256, refreshHash), eq(oauthTokens.kind, "refresh")))
    .get();
  if (presented === undefined) return refuseGrant("invalid_grant", "the refresh token is unknown or revoked");
  if (presented.clientId !== clientId) {
    return refuseGrant("invalid_grant", "the refresh token belongs to another client");
  }
  if (presented.spent === 1 && presented.nonce === null) {
    await revokeGrant(db, presented.grantId);
    return refuseGrant("invalid_grant", "the refresh token was already used");
  }
  if (presented.spent === 1 && presented.nonce !== null) return replayRotation(db, refreshToken, presented.nonce, now);
  if (presented.expiresAt <= now) return refuseGrant("invalid_grant", "the refresh token expired");
  return rotate(db, refreshToken, refreshHash, clientId, now);
};

const successorOf = async (nonce: string, parent: string): Promise<string> => {
  const nonceBytes = fromBase64(nonce.replaceAll("-", "+").replaceAll("_", "/"));
  const key = await crypto.subtle.importKey("raw", nonceBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(parent))));
};

const insertGrantToken = (
  db: CentralDb,
  tokenSha256: string,
  kind: string,
  now: number,
  expiresAt: number,
  source: ReturnType<typeof and>,
) =>
  db.insert(oauthTokens).select(
    db
      .select({
        tokenSha256: boundValue("tokenSha256", tokenSha256),
        grantId: oauthTokens.grantId,
        clientId: oauthTokens.clientId,
        tenantId: oauthTokens.tenantId,
        principalId: oauthTokens.principalId,
        kind: boundValue("kind", kind),
        createdAt: boundValue("createdAt", now),
        expiresAt: boundValue("expiresAt", expiresAt),
        spent: boundValue("spent", 0),
      })
      .from(oauthTokens)
      .where(source),
  );

const rotate = async (
  db: CentralDb,
  refreshToken: string,
  refreshHash: string,
  clientId: string,
  now: number,
): Promise<TokenOutcome> => {
  const nonce = randomToken();
  const successor = await successorOf(nonce, refreshToken);
  const accessToken = randomToken();
  const byParent = eq(oauthRefreshRotations.parentSha256, refreshHash);
  const rotated = exists(
    db
      .select({ nonce: oauthRefreshRotations.nonce })
      .from(oauthRefreshRotations)
      .where(and(byParent, eq(oauthRefreshRotations.nonce, nonce))),
  );
  const byHash = eq(oauthTokens.tokenSha256, refreshHash);
  const parent = and(byHash, rotated);
  const [, , , , , [rotation]] = await db.batch([
    db.insert(oauthRefreshRotations).select(
      db
        .select({
          parentSha256: boundValue("parentSha256", refreshHash),
          nonce: boundValue("nonce", nonce),
        })
        .from(oauthTokens)
        .where(
          and(
            byHash,
            eq(oauthTokens.kind, "refresh"),
            eq(oauthTokens.spent, 0),
            eq(oauthTokens.clientId, clientId),
            gt(oauthTokens.expiresAt, now),
          ),
        ),
    ),
    db
      .update(oauthTokens)
      .set({ spent: 1, expiresAt: now + REFRESH_TTL_MS })
      .where(parent),
    db.delete(oauthTokens).where(and(lte(oauthTokens.expiresAt, now), rotated)),
    insertGrantToken(db, await sha256Hex(accessToken), "access", now, now + ACCESS_TTL_MS, parent),
    insertGrantToken(db, await sha256Hex(successor), "refresh", now, now + REFRESH_TTL_MS, parent),
    db.select({ nonce: oauthRefreshRotations.nonce }).from(oauthRefreshRotations).where(byParent),
  ]);
  if (rotation === undefined) return refuseGrant("invalid_grant", "the refresh token expired or was revoked");
  if (rotation.nonce !== nonce) return replayRotation(db, refreshToken, rotation.nonce, now);
  return { ok: true, token: tokenAnswer(accessToken, successor) };
};

const replayRotation = async (
  db: CentralDb,
  refreshToken: string,
  nonce: string,
  now: number,
): Promise<TokenOutcome> => {
  const successor = await successorOf(nonce, refreshToken);
  const successorHash = await sha256Hex(successor);
  const accessToken = randomToken();
  const replacement = and(eq(oauthTokens.tokenSha256, successorHash), eq(oauthTokens.kind, "refresh"));
  const spentGrant = db
    .select({ grantId: oauthTokens.grantId })
    .from(oauthTokens)
    .where(and(replacement, eq(oauthTokens.spent, 1)));
  const [inserted, revoked] = await db.batch([
    insertGrantToken(
      db,
      await sha256Hex(accessToken),
      "access",
      now,
      now + ACCESS_TTL_MS,
      and(replacement, eq(oauthTokens.spent, 0), gt(oauthTokens.expiresAt, now)),
    ),
    db.delete(oauthTokens).where(eq(oauthTokens.grantId, spentGrant)),
  ]);
  if (inserted.meta.changes === 1) return { ok: true, token: tokenAnswer(accessToken, successor) };
  if (revoked.meta.changes > 0) {
    return refuseGrant("invalid_grant", "the refresh token was replaced and its replacement already used");
  }
  return refuseGrant("invalid_grant", "the refresh token expired or was revoked");
};

export const revokeToken = async (binding: D1Database, token: string, clientId: string): Promise<Refusal | null> => {
  const db = centralDb(binding);
  const row = await db
    .select({ grantId: oauthTokens.grantId, clientId: oauthTokens.clientId })
    .from(oauthTokens)
    .where(eq(oauthTokens.tokenSha256, await sha256Hex(token)))
    .get();
  if (row === undefined) return null;
  if (row.clientId !== clientId) {
    return { error: "invalid_client", description: "the token was issued to another client" };
  }
  await revokeGrant(db, row.grantId);
  return null;
};

export const callerForAccessToken = async (
  binding: D1Database,
  token: string,
  now: number,
): Promise<SignedInCaller | null> => {
  const row = await centralDb(binding)
    .select({
      tenantId: memberships.tenantId,
      principalId: memberships.principalId,
      role: memberships.role,
      grantId: oauthTokens.grantId,
      name: oauthClients.clientName,
    })
    .from(oauthTokens)
    .innerJoin(oauthClients, eq(oauthClients.clientId, oauthTokens.clientId))
    .innerJoin(
      memberships,
      and(eq(memberships.tenantId, oauthTokens.tenantId), eq(memberships.principalId, oauthTokens.principalId)),
    )
    .where(
      and(
        eq(oauthTokens.tokenSha256, await sha256Hex(token)),
        eq(oauthTokens.kind, "access"),
        gt(oauthTokens.expiresAt, now),
      ),
    )
    .get();
  if (row === undefined) return null;
  return {
    ...personCaller(row.tenantId, row.principalId, PrincipalRoleSchema.parse(row.role)),
    client: { kind: "SignIn", grantId: row.grantId, name: row.name },
  };
};

const RegisteredRedirects = z.tuple([z.url()], z.url());

export const listGrants = async (binding: D1Database, caller: Caller, now: number): Promise<OAuthGrant[]> => {
  const lastIssuedAt = max(oauthTokens.createdAt);
  const rows = await centralDb(binding)
    .select({
      grantId: oauthTokens.grantId,
      clientId: oauthClients.clientId,
      clientName: oauthClients.clientName,
      redirectUris: oauthClients.redirectUris,
      lastIssuedAt,
    })
    .from(oauthTokens)
    .innerJoin(oauthClients, eq(oauthClients.clientId, oauthTokens.clientId))
    .where(
      and(
        eq(oauthTokens.tenantId, caller.tenantId),
        eq(oauthTokens.principalId, caller.principalId),
        eq(oauthTokens.spent, 0),
        gt(oauthTokens.expiresAt, now),
      ),
    )
    .groupBy(oauthTokens.grantId, oauthClients.clientId)
    .orderBy(desc(lastIssuedAt));
  return rows.map((row) => {
    const [first] = RegisteredRedirects.parse(JSON.parse(row.redirectUris));
    return OAuthGrantSchema.parse({
      grantId: row.grantId,
      clientId: row.clientId,
      clientName: row.clientName,
      redirectOrigin: new URL(first).origin,
      lastIssuedAt: row.lastIssuedAt,
    });
  });
};

export const revokeCallerGrant = async (binding: D1Database, caller: Caller, grantId: string): Promise<boolean> => {
  const revoked = await centralDb(binding)
    .delete(oauthTokens)
    .where(
      and(
        eq(oauthTokens.grantId, grantId),
        eq(oauthTokens.tenantId, caller.tenantId),
        eq(oauthTokens.principalId, caller.principalId),
      ),
    )
    .returning({ grantId: oauthTokens.grantId });
  return revoked.length > 0;
};
