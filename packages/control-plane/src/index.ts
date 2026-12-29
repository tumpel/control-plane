import {
  alreadyApprovedPage,
  type ConsentClient,
  codeNotFoundPage,
  confirmPage,
  consentPage,
  consentRefusedPage,
  enterCodePage,
  noBuildPage,
  noReleasePage,
  noSuchPage,
  noTenantPage,
  nothingToConnectPage,
  signInAgainPage,
  signUpPage,
  type TenantChoice,
  unknownClientPage,
  unreadableReleasePage,
} from "@tumpel/pages";
import {
  BoxDiskLimit,
  BoxMemoryLimit,
  DeploymentLimitsPatchSchema,
  DeviceApprovalSchema,
  DeviceAuthorizationSchema,
  DeviceCodeRequestSchema,
  DeviceDecisionSchema,
  DeviceListQuerySchema,
  DevicePageSchema,
  DeviceTokenRequestSchema,
  DeviceTokenSchema,
  EnrolledHostSchema,
  EnrolmentTokenListQuerySchema,
  EnrolmentTokenMintSchema,
  EnrolmentTokenPageSchema,
  HarnessCatalogPageSchema,
  HarnessListQuerySchema,
  HealthSchema,
  HostEnrolSchema,
  HostLabelsPatchSchema,
  HostLabelsSchema,
  HostListQuerySchema,
  HostPageSchema,
  HostPatchSchema,
  HostPathSchema,
  HostUsageListQuerySchema,
  HostUsagePageSchema,
  IssuerJwksSchema,
  MembershipListQuerySchema,
  MembershipPageSchema,
  OAuthAuthorizationCodeRequestSchema,
  OAuthClientRegistrationSchema,
  OAuthGrantListQuerySchema,
  OAuthGrantPageSchema,
  OAuthRefreshTokenRequestSchema,
  OAuthRevocationRequestSchema,
  OpenIdConfigurationSchema,
  PersonaCreateSchema,
  PersonaFileLimit,
  PersonaFilePatchSchema,
  PersonaFileUploadRequestSchema,
  PersonaFileUploadSchema,
  PersonaListQuerySchema,
  PersonaMetadataListSchema,
  PersonaPageSchema,
  PersonaPatchSchema,
  PersonaPathSchema,
  PersonaUpdateSchema,
  ProblemSchema,
  ReleaseCliPathSchema,
  ReleaseSupervisorPathSchema,
  SecretMemberPathSchema,
  SecretSetCreateSchema,
  SecretSetPageSchema,
  SecretSetPatchSchema,
  SecretSetPathSchema,
  SecretSetSchema,
  SecretSetUpdateSchema,
  SecretValueSchema,
  SessionLifecycleReadSchema,
  SessionLifecycleTimeoutsSchema,
  SignUpSchema,
  TenantConfigApplySchema,
  TenantConfigPlanRequestSchema,
  TenantLimitsSchema,
  TenantLimitsSetSchema,
  WhoamiSchema,
  WhoamiWithEndpointSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { accessVerifier, type Verification, type Verify } from "./access";
import { handleArbiters } from "./arbiters.ts";
import { boundedTo } from "./bounded-detail.ts";
import { CHANNEL_PATH } from "./channel/protocol.ts";
import { handleClaudeSetups } from "./claude-setups";
import { idOf } from "./client-rate.ts";
import { applyConfig, planConfig } from "./config-apply.ts";
import { handleConnections } from "./connections.ts";
import { handleConnectors } from "./connectors.ts";
import { handleCrews } from "./crews.ts";
import { randomToken, sameSecret } from "./crypto";
import { handleReleaseRollout } from "./deploy-drain";
import {
  approveDeviceCode,
  DEVICE_CODE_LIMITS,
  DEVICE_CODE_TTL_MS,
  DEVICE_GRANT,
  denyDeviceCode,
  formatUserCode,
  GRANT_ERRORS,
  listDevices,
  parseUserCode,
  pendingDeviceCode,
  pollDeviceCode,
  revokeDevice,
  startDeviceCode,
} from "./device";
import type { EventChannel } from "./event-channel.ts";
import { handleEvents } from "./events.ts";
import { REPOSITORY_TOKEN } from "./github.ts";
import { handleGitHubConnection, handleGitHubPage, handleGitHubWebhook } from "./github-handlers.ts";
import { handleGitHubTokens } from "./github-tokens.ts";
import { HARNESS_CATALOG } from "./harness-catalog";
import type { HostChannel } from "./host-channel";
import {
  enrolHost,
  HOST_DRAIN_MS,
  type Host,
  hostNotFound,
  hostOf,
  hostReads,
  listEnrolmentTokens,
  listHosts,
  mintEnrolmentToken,
  patchHost,
  patchHostLabels,
  removeHost,
  revokeEnrolmentToken,
  revokeHost,
  setHostLabels,
} from "./hosts";
import {
  issues,
  json,
  MAX_CONFIG_BODY_BYTES,
  noContent,
  oauthError,
  type Parsed,
  parseBody,
  problem,
  queryOf,
  type Refused,
  readJson,
  readParams,
  seeOther,
  signedOut,
  storedJson,
  withinBodyBound,
} from "./http";
import {
  bearerOf,
  type Caller,
  callerForDeviceToken,
  callerForTurnToken,
  callerOf,
  listTenants,
  membershipsOfEmail,
  proofCaller,
  type SignedInCaller,
  signUp,
  type Whoami,
  whoamiOf,
} from "./identity";
import installScript from "./install.sh";
import {
  ISSUER_DOCUMENT_HEADERS,
  issuerOf,
  JWKS_PATH,
  OPENID_CONFIGURATION_PATH,
  openIdConfiguration,
} from "./issuer.ts";
import { keyStoreOf } from "./key-store.ts";
import {
  bodyBoundOf,
  deploymentFaults,
  type LimitsPatch,
  limitsInForce,
  mergeDeploymentLimits,
  mergeOwnLimits,
  ownFromOldProfile,
  pastMaximum,
  readDeploymentLimits,
  readStoredLimits,
  resetOwnLimits,
  type StoredLimits,
  selfFaults,
} from "./limits.ts";
import { type Dispatch, mcpEndpoint, mcpRefusal } from "./mcp";
import { handleMembers, isOperator, operatorRequired, ownerRequired } from "./members";
import { handleMetrics } from "./metrics";
import { CONTROL_PLANE_METRIC_INDEX, type MetricSinkEnv, writeOperationalMetric } from "./metrics-sink.ts";
import { handleMistralSignIns } from "./mistral-connections.ts";
import {
  AUTHORIZATION_SERVER_PATH,
  AUTHORIZE_PATH,
  askRefusal,
  authorizationServerMetadata,
  CONNECTOR_ORIGINS,
  CONSENT_PATH,
  callerForAccessToken,
  clientFor,
  clientName,
  forgetAuthorization,
  grantCode,
  listGrants,
  PROTECTED_RESOURCE_PATH,
  pendingAuthorization,
  protectedResourceMetadata,
  REGISTER_PATH,
  REVOKE_PATH,
  readAuthorizeAsk,
  redeemCode,
  redirectBack,
  redirectFor,
  refreshGrant,
  registerClient,
  requestClient,
  resourceMetadataUrl,
  revokeCallerGrant,
  revokeToken,
  SCOPE,
  startAuthorization,
  TOKEN_PATH,
  usableRedirect,
} from "./oauth";
import type { CopyMessage } from "./old-transcripts.ts";
import { handleOpenRouterAuthorizations, handleOpenRouterCallback } from "./openrouter-authorizations.ts";
import {
  CONSENT_CSRF_COOKIE,
  DEVICE_APPROVE_PATH,
  DEVICE_DENY_PATH,
  DEVICE_PAGE,
  dashboardOrigin,
  htmlPage,
  readCookie,
  SIGN_UP_PATH,
  wantsHtml,
} from "./pages";
import {
  absentKey,
  keysOf,
  listedPage,
  listQuery,
  NAMED_ORDER,
  orderedBy,
  type Position,
  pagedQuery,
  TIMESTAMP_ORDER,
  textMatches,
} from "./paging.ts";
import { patchFiles, personaFileKey, readPersona, type StoredPersona, UPLOAD_TTL_SECONDS } from "./persona-files";
import { freeSlots } from "./placement.ts";
import { handlePrebuildConfigurations } from "./prebuild-configurations.ts";
import { handlePrebuildTemplates } from "./prebuild-templates.ts";
import { handlePrebuilds } from "./prebuilds";
import { type SignerEnv, signerOf } from "./presign";
import { requestFailed } from "./problems.ts";
import { handlePushSubscriptions } from "./push-subscriptions.ts";
import {
  admitCaller,
  type EdgeGuard,
  guardAddress,
  nameCall,
  nameCaller,
  nameOpenCall,
  nestedCall,
  refuseBody,
  senderOf,
  tracked,
} from "./rate-limit.ts";
import { handleRecallWebhook } from "./recall-webhooks.ts";
import { RecoveryRequestSchema } from "./recovery.ts";
import { noticeRelease } from "./release-notices.ts";
import { readPublishedRelease } from "./releases";
import { handleRulings } from "./rulings.ts";
import {
  keyPrefixMismatch,
  type PersonaSecretFields,
  secretSetIdsOf,
  type UnreadableSecretSet,
  unreadableSecretSet,
} from "./secret-members.ts";
import { SecretSetQuery } from "./secret-set-list.ts";
import { deleteSnapshots, type SnapshotDeletionMessage } from "./session-archive.ts";
import { handleSessions, secretUnionConflict } from "./sessions";
import { settingsOf } from "./settings";
import { handleSmartSubscriptions } from "./smart-subscriptions.ts";
import { handleSubscriptions } from "./subscriptions.ts";
import type { PersonaPatch, PersonaWrite, Tenant } from "./tenant";
import { type TenantResult, tenantApi } from "./tenant-api.ts";
import type { SignedHostTenant } from "./tenant-hosts.ts";
import type { TenantMetrics } from "./tenant-metrics";
import { handleTriggers } from "./triggers.ts";
import { TURN_TOKEN_SIGNING_PURPOSE } from "./turn-token.ts";
import type { WebhookSender } from "./webhook-sender.ts";
import { handleWebhooks } from "./webhooks.ts";
import type { Clock, WorkMessage } from "./work.ts";
import { noRelease, personaFiles, repositoryTokenUser } from "./write-checks.ts";

export { EventChannel } from "./event-channel.ts";
export { HostChannel } from "./host-channel";
export { Tenant } from "./tenant";
export { TenantMetrics } from "./tenant-metrics";
export { WebhookSender } from "./webhook-sender.ts";

export interface Env extends SignerEnv, MetricSinkEnv {
  R2_BUCKET_NAME: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  RELEASES_BUCKET_NAME: string;
  RELEASES_ACCESS_KEY_ID?: string;
  RELEASES_SECRET_ACCESS_KEY?: string;
  DB: D1Database;
  TENANT: DurableObjectNamespace<Tenant>;
  EVENTS: DurableObjectNamespace<EventChannel>;
  WEBHOOKS: DurableObjectNamespace<WebhookSender>;
  HOST: DurableObjectNamespace<HostChannel>;
  HOST_ORDERS: { getByName(hostId: string): SignedHostTenant["orders"] };
  TENANT_METRICS: DurableObjectNamespace<TenantMetrics>;
  METRICS: AnalyticsEngineDataset;
  METRICS_DATASET: string;
  METRICS_ACCOUNT_ID?: string;
  METRICS_READ_TOKEN?: string;
  STORE: R2Bucket;
  RELEASES: R2Bucket;
  SESSION_ARCHIVE: Queue<SnapshotDeletionMessage | CopyMessage>;
  SESSION_ARCHIVE_QUEUE: string;
  WORK: Queue<WorkMessage>;
  CALLS: Queue<WorkMessage>;
  CLOCK: Clock;
  CF_VERSION_METADATA: WorkerVersionMetadata;
  TUMPEL_SETTINGS: unknown;
  OPERATOR_TENANT_ID?: string;
  TUMPEL_RECOVERY?: unknown;
  EDGE_GUARD: EdgeGuard;
  ACCESS_ISSUER: string;
  ACCESS_AUD: string;
  ACCESS_PROOF_COMMON_NAME?: string;
  SECRETS_KEK?: string;
  ISSUER_HOSTNAME: string;
  DASHBOARD_ORIGIN: string;
  API_ORIGIN: string;
  SUPERVISOR_API_ORIGIN: string;
  DEPLOYED_COMMIT: string;
  GITHUB_API_ORIGIN: string;
  GITHUB_WEB_ORIGIN: string;
  OPENROUTER_ORIGIN: string;
  MISTRAL_CONSOLE_ORIGIN: string;
  SYSTEM_ONE_BASE: unknown;
  ANALYTICS_API_ORIGIN: string;
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  VAPID_SUBJECT: string;
}

let verifier: { key: string; verify: Verify } | undefined;

const verifierFor = (env: Env): Verify => {
  if (!env.ACCESS_ISSUER || !env.ACCESS_AUD) {
    throw new Error(
      "ACCESS_ISSUER and ACCESS_AUD are not set; bind the Cloudflare Access team and application audience",
    );
  }
  const key = `${env.ACCESS_ISSUER} ${env.ACCESS_AUD}`;
  if (verifier?.key === key) return verifier.verify;
  verifier = { key, verify: accessVerifier(env.ACCESS_ISSUER, env.ACCESS_AUD) };
  return verifier.verify;
};

const assertedSigner = async (request: Request, env: Env): Promise<Verification> => {
  const assertion = request.headers.get("cf-access-jwt-assertion");
  if (!assertion) return { ok: false, reason: "no Cloudflare Access sign-in reached this address" };
  const verified = await verifierFor(env)(assertion);
  return verified.ok
    ? verified
    : { ok: false, reason: `the Cloudflare Access sign-in was rejected: ${verified.reason}` };
};

type PersonVerification = Extract<Verification, { kind: "Person" }> | { ok: false; reason: string };

const assertedEmail = async (request: Request, env: Env): Promise<PersonVerification> => {
  const signed = await assertedSigner(request, env);
  if (!signed.ok || signed.kind === "Person") return signed;
  return {
    ok: false,
    reason:
      "a service token signs in only to approve or deny a device code or an MCP connector; sign in to Access as a person",
  };
};

const browserSignedOut = (url: URL, reason: string): Response =>
  signedOut(reason, `Open ${url.origin}${DEVICE_PAGE} in a browser and sign in through Cloudflare Access`);

const noTenant = (url: URL, email: string): Response =>
  problem(403, {
    code: "Forbidden",
    title: "No tenant",
    detail: `${email} belongs to no tenant`,
    fix: `Create one first at ${url.origin}${DEVICE_PAGE}`,
  });

const sameOriginJson = (request: Request, url: URL): Response | null => {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) {
    return problem(403, {
      code: "Forbidden",
      title: "Cross-origin request",
      detail: `${url.pathname} answers its own origin and this request came from ${origin}`,
      fix: `Call it from ${url.origin}`,
    });
  }
  return null;
};

const handleSignUp = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const signed = await assertedEmail(request, env);
  if (!signed.ok) return browserSignedOut(url, signed.reason);
  const refused = sameOriginJson(request, url);
  if (refused) return refused;
  const body = await parseBody(request, SignUpSchema, "signUp");
  if (!body.ok) return body.response;
  const now = Date.now();
  const { defaultTier } = await readDeploymentLimits(env.DB);
  const { whoami, created } = await signUp(env.DB, signed.email, body.value.name, defaultTier, now);
  if (created) {
    await tenantApi(env.TENANT, whoami.tenant.tenantId).call("open", { tenantId: whoami.tenant.tenantId, now });
  }
  return json(WhoamiSchema.parse(whoami));
};

const connectorTokens = new WeakMap<Request, string>();

const turnCaller = async (env: Env, token: string, now: number): Promise<SignedInCaller | null> =>
  callerForTurnToken(
    env.DB,
    await keyStoreOf(env).signingKey(TURN_TOKEN_SIGNING_PURPOSE),
    token,
    now,
    async (tenantId, turnId) => (await tenantApi(env.TENANT, tenantId).call("getTurn", { tenantId, turnId })).turn,
  );

const PERSONA_ROUTE = /^\/v1\/personas\/[^/]+$/;

const TURN_WRITES: readonly (readonly [string, RegExp])[] = [
  ["POST", /^\/v1\/sessions(?:\/(?:from-issue|bulk-edit))?$/],
  ["POST", /^\/v1\/sessions\/[^/]+\/(?:turns|stop|archive)$/],
  ["PUT", /^\/v1\/sessions\/[^/]+\/(?:tags|smart-subscriptions|wake-triggers\/[^/]+)$/],
  ["PATCH", /^\/v1\/sessions\/[^/]+(?:\/tags)?$/],
  ["POST", /^\/v1\/turns\/[^/]+\/(?:cancel|steers)$/],
  ["POST", /^\/v1\/subscriptions$/],
  ["DELETE", /^\/v1\/subscriptions\/[^/]+$/],
  ["POST", /^\/v1\/subscriptions\/[^/]+\/(?:pause|resume|complete)$/],
  ["POST", /^\/v1\/triggers(?:\/test)?$/],
  ["POST", /^\/v1\/triggers\/[^/]+\/(?:pause|resume)$/],
  ["PATCH", /^\/v1\/triggers\/[^/]+$/],
  ["DELETE", /^\/v1\/triggers\/[^/]+$/],
  ["POST", /^\/v1\/personas$/],
  ["PUT", PERSONA_ROUTE],
  ["PATCH", PERSONA_ROUTE],
  ["DELETE", PERSONA_ROUTE],
  ["POST", /^\/v1\/personas\/[^/]+\/file-patches$/],
  ["POST", /^\/v1\/secret-sets$/],
  ["PUT", /^\/v1\/secret-sets\/[^/]+\/members$/],
  ["DELETE", /^\/v1\/secret-sets\/[^/]+\/members\/[^/]+$/],
  ["POST", /^\/v1\/crews$/],
  ["DELETE", /^\/v1\/crews\/[^/]+$/],
  ["POST", /^\/v1\/arbiters$/],
  ["PUT", /^\/v1\/arbiters\/[^/]+$/],
  ["DELETE", /^\/v1\/arbiters\/[^/]+$/],
  ["POST", /^\/v1\/arbiters\/[^/]+\/rulings$/],
  ["PUT", /^\/v1\/rulings\/[^/]+\/outcome$/],
  ["POST", /^\/v1\/tenant-config\/plan$/],
  ["POST", /^\/v1\/prebuilds\/preview$/],
];

const PERSON_READS =
  /^\/v1\/(?:claude-setups(?:\/[^/]+)?|openrouter-connection\/authorizations\/[^/]+|mistral-connection\/sign-ins\/[^/]+)$/;

const personOnly = (operation: string, reason: string): Response =>
  problem(403, {
    code: "Forbidden",
    title: "Only a person can do this",
    detail: `${operation} refuses calls from inside a tumpel session; ${reason}`,
    fix: "Tell your person what it must do, and let them do it",
  });

const turnAllowed = (request: Request, pathname: string): boolean =>
  request.method === "GET"
    ? !PERSON_READS.test(pathname) && request.headers.get("upgrade")?.toLowerCase() !== "websocket"
    : TURN_WRITES.some(([method, route]) => method === request.method && route.test(pathname));

const turnRefusal = (caller: Caller, request: Request): Response | null => {
  if (caller.origin.kind !== "Turn") return null;
  const { pathname } = new URL(request.url);
  if (turnAllowed(request, pathname)) return null;
  return personOnly(
    `${request.method} ${pathname}`,
    "only a person administers the tenant, its hosts, members, connections, sign-ins and secrets, and deletes a session",
  );
};

type Bindings = { secretSetId?: string; secretSetIds?: string[]; connectorIds?: string[] };

const sameSet = (left: readonly string[], right: readonly string[]): boolean =>
  [...left].sort().join("\n") === [...right].sort().join("\n");

const turnBindings = <T extends Bindings>(
  current: StoredPersona,
  body: T,
  operation: string,
):
  | { ok: true; change: Omit<T, keyof Bindings> & Pick<Bindings, "secretSetId" | "secretSetIds"> }
  | { ok: false; response: Response } => {
  const { secretSetId, secretSetIds, connectorIds, ...change } = body;
  if (connectorIds !== undefined && !sameSet(connectorIds, current.connectorIds)) {
    return {
      ok: false,
      response: personOnly(
        `${operation} that changes the persona's connectors`,
        "only a person chooses which connectors a persona's sessions receive",
      ),
    };
  }
  const requested = secretSetIdsOf(current.secretSetIds, body);
  if (requested === "SecretSetIdsRequired") return { ok: true, change: { ...change, secretSetId } };
  if (sameSet(requested, current.secretSetIds)) return { ok: true, change };
  return { ok: true, change: { ...change, secretSetId, secretSetIds } };
};

const deviceCaller = async (request: Request, env: Env): Promise<Caller | Response> => {
  const token = connectorTokens.get(request) ?? bearerOf(request);
  const now = Date.now();
  const caller =
    (await callerForDeviceToken(env.DB, token, now)) ??
    (await callerForAccessToken(env.DB, token, now)) ??
    (await turnCaller(env, token, now));
  if (caller === null) {
    return signedOut(
      "this device or access token is missing, unknown, expired or revoked",
      "Run tumpel login, or sign the dashboard in again",
    );
  }
  await nameCaller(env, caller);
  const refused = turnRefusal(caller, request);
  if (refused !== null) return refused;
  await admitCaller(env, caller);
  return caller;
};

const handleWhoami = async (request: Request, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const endpoint = new URL(request.url).origin;
  const whoami = await whoamiOf(env.DB, caller);
  const operator = isOperator(caller, env.OPERATOR_TENANT_ID);
  return json(WhoamiWithEndpointSchema.parse({ ...whoami, endpoint, caller: caller.origin, operator }));
};

const handleListTenants = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const query = listQuery(url, pagedQuery(MembershipListQuerySchema, "CreatedDescending"), "whoami.listTenants");
  if (!query.ok) return query.response;
  const { search, role } = query.value;
  const memberships = (await listTenants(env.DB, caller)).filter(
    (membership) => (role === undefined || membership.role === role) && textMatches(search, membership.tenant.name),
  );
  const page = listedPage(memberships, query.value, "CreatedDescending", ({ tenant, createdAt }, order) => ({
    id: tenant.tenantId,
    key: order.startsWith("Name") ? tenant.name : createdAt,
  }));
  return json(MembershipPageSchema.parse(page));
};

const handleConfigPlan = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const body = await parseBody(request, TenantConfigPlanRequestSchema, "tenantConfigs.plan", MAX_CONFIG_BODY_BYTES);
  if (!body.ok) return body.response;
  return planConfig(body.value, env, caller);
};

const handleConfigApply = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const body = await parseBody(request, TenantConfigApplySchema, "tenantConfigs.apply", MAX_CONFIG_BODY_BYTES);
  if (!body.ok) return body.response;
  return applyConfig(body.value, env, caller);
};

const handleGrantsList = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const query = listQuery(url, pagedQuery(OAuthGrantListQuerySchema, "LastIssuedDescending"), "oauthGrants.list");
  if (!query.ok) return query.response;
  const grants = (await listGrants(env.DB, caller, Date.now())).filter((grant) =>
    textMatches(query.value.search, grant.clientName, grant.redirectOrigin),
  );
  const page = listedPage(
    grants,
    query.value,
    "LastIssuedDescending",
    ({ grantId, clientName, lastIssuedAt }, order) => ({
      id: grantId,
      key: order.startsWith("ClientName") ? clientName : lastIssuedAt,
    }),
  );
  return json(OAuthGrantPageSchema.parse(page));
};

const OAUTH_GRANT_PATH = /^\/v1\/oauth-grants\/(?<grantId>.+)$/d;

const handleGrantRevoke = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const matched = request.method === "DELETE" ? OAUTH_GRANT_PATH.exec(url.pathname) : null;
  if (matched?.[1] === undefined) return null;
  nameCall(env, request, matched);
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const grantId = decodeURIComponent(matched[1]);
  if (!(await revokeCallerGrant(env.DB, caller, grantId))) {
    return problem(404, {
      code: "NotFound",
      title: "No such OAuth grant",
      detail: `you hold no OAuth grant ${grantId} in this tenant`,
      fix: "List your OAuth grants and revoke one of their ids",
    });
  }
  return noContent();
};

const handleDevicesList = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const query = listQuery(url, pagedQuery(DeviceListQuerySchema, "CreatedDescending"), "devices.list");
  if (!query.ok) return query.response;
  const devices = (await listDevices(env.DB, caller)).filter((device) => textMatches(query.value.search, device.name));
  const page = listedPage(devices, query.value, "CreatedDescending", (device, order) => ({
    id: device.deviceId,
    key: device[orderedBy(order, { Created: "createdAt", LastUsed: "lastUsedAt", Name: "name" })],
  }));
  return json(DevicePageSchema.parse(page));
};

const personaCursor = (position: Position, order: string): boolean =>
  keysOf(position.key).length === (order.startsWith("Harness") ? 2 : 1);

const personaPage = async (request: Request, url: URL, env: Env, operation: string) => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const query = listQuery(url, pagedQuery(PersonaListQuerySchema, "CreatedDescending", personaCursor), operation);
  if (!query.ok) return query.response;
  return tenantApi(env.TENANT, caller.tenantId).call("listPersonas", { tenantId: caller.tenantId, ...query.value });
};

const handlePersonasList = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const page = await personaPage(request, url, env, "personas.list");
  if (page instanceof Response) return page;
  return json(
    PersonaPageSchema.parse({
      items: page.personas.map((persona) => ({
        ...persona,
        files: persona.files.map((file) => ({
          ...file,
          source: file.sizeBytes > PersonaFileLimit.InlineFileBytes ? "Stored" : "Inline",
        })),
      })),
      nextCursor: page.nextCursor,
      total: page.total,
    }),
  );
};

const handlePersonasListMetadata = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const page = await personaPage(request, url, env, "personas.listMetadata");
  if (page instanceof Response) return page;
  return json(
    PersonaMetadataListSchema.parse({ items: page.personas, nextCursor: page.nextCursor, total: page.total }),
  );
};

const personaNotFound = (personaId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such persona",
    detail: `your tenant owns no persona ${personaId}`,
    fix: "List your personas and use one of their ids",
  });

const secretSetNotFound = (secretSetId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such secret set",
    detail: `your tenant owns no secret set ${secretSetId}`,
    fix: "List your secret sets and use one of their ids",
  });

const conflict = (operation: string, name: string, constraint: string): Response => {
  if (constraint.startsWith("secret_values.")) {
    return problem(409, {
      code: "Conflict",
      title: "Repeated member",
      detail: `${operation} names a member of secret set ${name} more than once`,
      fix: "List each member of a secret set once",
    });
  }
  if (constraint.startsWith("secret_credentials.")) {
    return problem(409, {
      code: "Conflict",
      title: "Two credentials for one provider",
      detail: `${operation} gives secret set ${name} more than one API key or subscription token for the same provider`,
      fix: "Keep one credential per provider in a secret set; put the other in a secret set of its own",
    });
  }
  return problem(409, {
    code: "Conflict",
    title: "Name taken",
    detail: `the name ${name} is taken: your tenant already has one by that name`,
    fix: "Pick another name, or update the existing one",
  });
};

const unreadable = (operation: string, read: UnreadableSecretSet): Response =>
  problem(409, unreadableSecretSet(operation, read));

const secretMemberForbidden = (detail: string): Response =>
  problem(403, {
    code: "Forbidden",
    title: "Secret member write forbidden",
    detail,
    fix: "Ask a person with access to the secret set to change its members",
  });

const unknownSecretSet = (secretSetId: string): Response =>
  problem(422, {
    code: "NotFound",
    title: "No such secret set",
    detail: `your tenant owns no secret set with the id ${secretSetId}`,
    fix: "List your secret sets and pass the secretSetId of one; a secret set's name is not its id",
  });

type PersonaBody = z.infer<typeof PersonaCreateSchema>;

const personaBody = async <T>(request: Request, schema: z.ZodType<T>, operation: string): Promise<Parsed<T>> => {
  const raw = await readJson(request.clone());
  if (typeof raw === "object" && raw !== null && !("connectorIds" in raw)) {
    return {
      ok: false,
      response: problem(400, {
        code: "InvalidRequest",
        title: "Connectors missing",
        detail: `${operation} needs connectorIds, the whole list of the persona's connectors, and the request sent none`,
        fix: "Send connectorIds: [] for a persona without connectors, or the persona's current list to keep it; update the tumpel CLI if it sent this request",
      }),
    };
  }
  return parseBody(request, schema, operation);
};

type PersonaWritten = { ok: true; value: PersonaWrite } | { ok: false; response: Response };

const connectorRefusal = async (
  env: Env,
  caller: Caller,
  connectorIds: readonly string[],
  operation: string,
): Promise<Response | null> => {
  const repeated = connectorIds.filter((connectorId, at) => connectorIds.indexOf(connectorId) !== at);
  if (repeated.length > 0) {
    return problem(422, {
      code: "InvalidRequest",
      title: "Repeated connector",
      detail: `${operation} lists the connector ${[...new Set(repeated)].join(", ")} more than once`,
      fix: "List each connector of the persona once",
    });
  }
  const { unknownConnectorIds: unknown } = await tenantApi(env.TENANT, caller.tenantId).call("unknownConnectors", {
    connectorIds: [...connectorIds],
  });
  if (unknown.length === 0) return null;
  return problem(422, {
    code: "NotFound",
    title: "No such connector",
    detail: `your tenant has no connector ${unknown.join(", ")}`,
    fix: "List your connectors with tumpel connector list and pass their connectorIds",
  });
};

const invalidPersonaSets = ({ secretSetId, secretSetIds }: PersonaSecretFields): Response | null => {
  if (secretSetIds === undefined) return null;
  const repeated = new Set(secretSetIds).size !== secretSetIds.length;
  if (!repeated && (secretSetId === undefined || secretSetIds.includes(secretSetId))) return null;
  return problem(422, {
    code: "InvalidRequest",
    title: "Invalid persona secret sets",
    detail: repeated
      ? "The persona lists a secret set more than once."
      : "secretSetIds omits the supplied secretSetId.",
    fix: "List each set once in secretSetIds and include secretSetId when you send it",
  });
};

const toolRefusal = (caller: Caller, toolIds: string[] | undefined, operation: string): Response | null => {
  if (toolIds === undefined) return null;
  if (new Set(toolIds).size !== toolIds.length) {
    return problem(422, {
      code: "InvalidRequest",
      title: "Invalid persona tools",
      detail: "The persona lists a tool more than once.",
      fix: "List each tool once in toolIds",
    });
  }
  if (caller.role !== "Owner" || toolIds.length === 0) return null;
  return problem(404, {
    code: "NotFound",
    title: "No such tool",
    detail: `your tenant has no tool ${toolIds.join(", ")}`,
    fix: `Send ${operation} without those tools`,
  });
};

const personaCrewSubscriptionsDetail = (name: string, subscriptionIds: string[]): string => {
  const limit = ProblemSchema.shape.detail.maxLength;
  const detail = (listed: string[], omitted: number): string => {
    const omission = omitted === 0 ? "" : `; ${omitted} matching subscription${omitted === 1 ? "" : "s"} omitted`;
    return `persona ${name} cannot disable tumpel MCP while crew subscriptions ${listed.join(", ")} are Active or Paused${omission}`;
  };
  const full = detail(subscriptionIds, 0);
  if (limit === null || full.length <= limit) return full;
  const listed: string[] = [];
  for (const subscriptionId of subscriptionIds) {
    const next = [...listed, subscriptionId];
    if (detail(next, subscriptionIds.length - next.length).length > limit) break;
    listed.push(subscriptionId);
  }
  return detail(listed, subscriptionIds.length - listed.length);
};

const personaWriteRefused = (
  written: Exclude<TenantResult<"patchPersona">["written"], { ok: true }>,
  operation: string,
  name: string,
): Response => {
  if ("kind" in written) {
    return problem(409, {
      code: "PersonaHasCrewSubscriptions",
      title: "Persona has crew subscriptions",
      detail: personaCrewSubscriptionsDetail(name, written.subscriptionIds),
      fix: "End or complete those subscriptions first, then edit the persona again",
    });
  }
  if ("constraint" in written) return conflict(operation, name, written.constraint);
  if (written.reason === "ToolsOwnerRequired") {
    return problem(403, {
      code: "OwnerRequired",
      title: "Owner only",
      detail: `${operation} would change the tools of persona ${name}, and only an Owner of the tenant changes them`,
      fix: "Leave toolIds out or send the persona's current list, or ask an Owner of the tenant to change it",
    });
  }
  return problem(written.reason === "Forbidden" ? 403 : 409, {
    code: written.reason === "Forbidden" ? "Forbidden" : "Conflict",
    title: "Persona secret sets refused",
    detail: written.detail,
    fix:
      written.reason === "SecretSetIdsRequired"
        ? "Send secretSetIds with the persona's whole list"
        : written.reason === "Forbidden"
          ? "Change only secret sets your session created, or ask a person to change this persona's secret sets"
          : "Update the persona's secret sets or their members, then try again",
  });
};

const readPersonaKeys = async (
  env: Env,
  caller: Caller,
  operation: string,
  secretSetIds: string[],
): Promise<Response | null> => {
  const { tenantId } = caller;
  const { read: union } = await tenantApi(env.TENANT, tenantId).call("readSecretSetKeys", { tenantId, secretSetIds });
  if (union.kind === "Resolved") return null;
  if (union.kind === "NotFound") return unknownSecretSet(union.secretSetId);
  if (union.kind === "Unreadable") return unreadable(operation, union);
  if (caller.origin.kind === "Turn") return null;
  const refused = secretUnionConflict(union);
  return problem(refused.status, refused.problem);
};

const personaWrite = async (
  env: Env,
  caller: Caller,
  body: Omit<PersonaBody, "secretSetId" | "secretSetIds"> & PersonaSecretFields,
  operation: string,
  current?: StoredPersona,
): Promise<PersonaWritten> => {
  const refused = await connectorRefusal(env, caller, body.connectorIds, operation);
  if (refused !== null) return { ok: false, response: refused };
  const held = current?.secretSetIds ?? [];
  const requested = secretSetIdsOf(held, body);
  const secretSetIds = requested === "SecretSetIdsRequired" ? held : requested;
  const unionRefused = await readPersonaKeys(env, caller, operation, secretSetIds);
  if (unionRefused !== null) return { ok: false, response: unionRefused };
  const stored = await personaFiles(
    env,
    caller.tenantId,
    {
      harness: body.harness,
      files: body.files ?? [],
    },
    operation,
  );
  if (!stored.ok) return stored;
  return {
    ok: true,
    value: {
      name: body.name,
      harness: body.harness,
      secretSetIds,
      connectorIds: body.connectorIds,
      boxMemoryMib: body.boxMemoryMib ?? BoxMemoryLimit.DefaultMib,
      boxDiskMib: body.boxDiskMib ?? BoxDiskLimit.DefaultMib,
      boxRetention: body.boxRetention ?? "Auto",
      tumpelMcp: body.tumpelMcp ?? false,
      maxIdleSeconds: body.maxIdleSeconds,
      sessionLifecycle: body.sessionLifecycle,
      files: stored.value,
    },
  };
};

const handlePersonaCreate = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const body = await personaBody(request, PersonaCreateSchema, "personas.create");
  if (!body.ok) return body.response;
  const invalid = invalidPersonaSets(body.value);
  if (invalid !== null) return invalid;
  if (caller.origin.kind === "Turn" && body.value.connectorIds.length > 0) {
    return personOnly(
      "personas.create that attaches connectors",
      "only a person chooses which connectors a persona's sessions receive",
    );
  }
  const { toolIds } = body.value;
  const ownerOnly =
    toolIds === undefined || toolIds.length === 0 ? null : ownerRequired(caller, "personas.create with tools");
  const tools = ownerOnly ?? toolRefusal(caller, toolIds, "personas.create");
  if (tools !== null) return tools;
  const write = await personaWrite(env, caller, body.value, "personas.create");
  if (!write.ok) return write.response;
  const { written } = await tenantApi(env.TENANT, caller.tenantId).call("createPersona", {
    tenantId: caller.tenantId,
    caller: caller.origin,
    persona: { ...write.value, toolIds },
    now: Date.now(),
  });
  if (!written.ok) return personaWriteRefused(written, "personas.create", body.value.name);
  return json(await readPersona(env, written.value, Date.now()));
};

const PERSONA_PATH = /^\/v1\/personas\/(?<personaId>[^/]+)(\/file-patches)?$/d;

const updatePersona = async (
  env: Env,
  caller: Caller,
  current: StoredPersona,
  body: z.infer<typeof PersonaUpdateSchema>,
  operation: string,
): Promise<Response> => {
  const { personaId } = current;
  const write = await personaWrite(env, caller, { ...body, harness: current.harness }, operation, current);
  if (!write.ok) return write.response;
  const { harness: _fixed, secretSetIds: _sets, ...change } = write.value;
  const { written } = await tenantApi(env.TENANT, caller.tenantId).call("updatePersona", {
    tenantId: caller.tenantId,
    personaId,
    caller: caller.origin,
    persona: { ...change, secretSetId: body.secretSetId, secretSetIds: body.secretSetIds, toolIds: body.toolIds },
    role: caller.role,
    now: Date.now(),
  });
  if ("kind" in written || !written.ok) return personaWriteRefused(written, operation, body.name);
  return written.value === null ? personaNotFound(personaId) : json(await readPersona(env, written.value, Date.now()));
};

const handlePersona = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const route = PERSONA_PATH.exec(url.pathname);
  const [, matched, patching] = route ?? [];
  const methods = patching === undefined ? ["GET", "PUT", "DELETE"] : ["POST"];
  if (matched === undefined || !methods.includes(request.method)) return null;
  nameCall(env, request, route);
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const raw = decodeURIComponent(matched);
  const path = PersonaPathSchema.safeParse({ personaId: raw });
  if (!path.success) return personaNotFound(raw);
  const { personaId } = path.data;
  const tenant = tenantApi(env.TENANT, caller.tenantId);
  const read = async () => (await tenant.call("getPersona", { tenantId: caller.tenantId, personaId })).persona;
  if (request.method === "DELETE") {
    const { deleted } = await tenant.call("deletePersona", { tenantId: caller.tenantId, personaId });
    if (deleted.kind === "Deleted") return noContent();
    if (deleted.kind === "NotFound") return personaNotFound(personaId);
    if (deleted.kind === "InCrew") {
      return problem(409, {
        code: "Conflict",
        title: "Persona in use",
        detail: `persona ${personaId} is still named by crew ${deleted.crews.join(", ")}`,
        fix: "Take the persona out of those crews or delete them, then delete the persona again",
      });
    }
    return problem(409, {
      code: "Conflict",
      title: "Persona in use",
      detail: `persona ${personaId} is still used by session ${deleted.sessions.join(", ")}, which is neither Failed nor Archived`,
      fix: "Archive those sessions, then delete the persona again",
    });
  }
  if (request.method === "POST") {
    const body = await parseBody(request, PersonaFilePatchSchema, "personas.patchFile");
    if (!body.ok) return body.response;
    const current = await read();
    if (current === null) return personaNotFound(personaId);
    const patched = await patchFiles(env.STORE, caller.tenantId, current.files, body.value, "personas.patchFile");
    if (!patched.ok) return problem(patched.status, patched.problem);
    const write = await personaWrite(env, caller, { ...current, files: patched.files }, "personas.patchFile", current);
    if (!write.ok) return write.response;
    const { written } = await tenant.call("patchPersonaFiles", {
      tenantId: caller.tenantId,
      personaId,
      expectedFiles: current.files,
      files: write.value.files,
      now: Date.now(),
    });
    if (!written.ok) {
      return problem(409, {
        code: "Conflict",
        title: "Persona files changed",
        detail: `personas.patchFile read the files of persona ${personaId}, and another write changed them before this patch was stored`,
        fix: "Send the file patch again",
      });
    }
    return written.value === null
      ? personaNotFound(personaId)
      : json(await readPersona(env, written.value, Date.now()));
  }
  if (request.method === "PUT") {
    const body = await personaBody(request, PersonaUpdateSchema, "personas.update");
    if (!body.ok) return body.response;
    const invalid = invalidPersonaSets(body.value) ?? toolRefusal(caller, body.value.toolIds, "personas.update");
    if (invalid !== null) return invalid;
    const current = await read();
    if (current === null) return personaNotFound(personaId);
    if (caller.origin.kind !== "Turn") return updatePersona(env, caller, current, body.value, "personas.update");
    const kept = turnBindings(current, body.value, "personas.update");
    if (!kept.ok) return kept.response;
    const write = await personaWrite(
      env,
      caller,
      {
        ...kept.change,
        harness: current.harness,
        connectorIds: current.connectorIds,
      },
      "personas.update",
      current,
    );
    if (!write.ok) return write.response;
    const { harness: _fixed, secretSetIds: _sets, connectorIds: _connectors, ...change } = write.value;
    return patchPersona(env, caller, current, "personas.update", {
      ...change,
      secretSetId: kept.change.secretSetId,
      secretSetIds: kept.change.secretSetIds,
      toolIds: kept.change.toolIds,
    });
  }
  const persona = await read();
  return persona === null ? personaNotFound(personaId) : json(await readPersona(env, persona, Date.now()));
};

const secretSetRefusal = async (
  env: Env,
  caller: Caller,
  current: StoredPersona,
  fields: PersonaSecretFields,
  operation: string,
): Promise<Response | null> => {
  const ids = secretSetIdsOf(current.secretSetIds, fields);
  if (ids === "SecretSetIdsRequired" || sameSet(ids, current.secretSetIds)) return null;
  return readPersonaKeys(env, caller, operation, ids);
};

const patchPersona = async (
  env: Env,
  caller: Caller,
  current: StoredPersona,
  operation: string,
  patch: PersonaPatch,
): Promise<Response> => {
  const { personaId } = current;
  const { written } = await tenantApi(env.TENANT, caller.tenantId).call("patchPersona", {
    tenantId: caller.tenantId,
    personaId,
    caller: caller.origin,
    patch,
    role: caller.role,
    now: Date.now(),
  });
  if ("kind" in written || !written.ok) return personaWriteRefused(written, operation, patch.name ?? current.name);
  return written.value === null ? personaNotFound(personaId) : json(await readPersona(env, written.value, Date.now()));
};

const handlePersonaPatch = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const route = PERSONA_PATH.exec(url.pathname);
  const [, matched, filePatches] = route ?? [];
  if (matched === undefined || filePatches !== undefined || request.method !== "PATCH") return null;
  nameCall(env, request, route);
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const raw = decodeURIComponent(matched);
  const path = PersonaPathSchema.safeParse({ personaId: raw });
  if (!path.success) return personaNotFound(raw);
  const { personaId } = path.data;
  const body = await parseBody(request, PersonaPatchSchema, "personas.patch");
  if (!body.ok) return body.response;
  const patch = body.value;
  const invalid = invalidPersonaSets(patch) ?? toolRefusal(caller, patch.toolIds, "personas.patch");
  if (invalid !== null) return invalid;
  const tenant = tenantApi(env.TENANT, caller.tenantId);
  const { persona: current } = await tenant.call("getPersona", { tenantId: caller.tenantId, personaId });
  if (current === null) return personaNotFound(personaId);
  if (caller.origin.kind === "Turn") {
    const kept = turnBindings(current, patch, "personas.patch");
    if (!kept.ok) return kept.response;
    const refused = await secretSetRefusal(env, caller, current, kept.change, "personas.patch");
    return refused ?? patchPersona(env, caller, current, "personas.patch", kept.change);
  }
  if (patch.connectorIds !== undefined) {
    const refused = await connectorRefusal(env, caller, patch.connectorIds, "personas.patch");
    if (refused !== null) return refused;
  }
  const refused = await secretSetRefusal(env, caller, current, patch, "personas.patch");
  return refused ?? patchPersona(env, caller, current, "personas.patch", patch);
};

const handlePersonaFileUpload = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const body = await parseBody(request, PersonaFileUploadRequestSchema, "personas.uploadFile");
  if (!body.ok) return body.response;
  const now = Date.now();
  const key = personaFileKey(caller.tenantId, body.value.digest);
  return json(
    PersonaFileUploadSchema.parse({
      ...body.value,
      uploadUrl: await signerOf(env, env.R2_BUCKET_NAME, env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY).presign(
        "PUT",
        key,
        UPLOAD_TTL_SECONDS,
        new Date(now),
      ),
      uploadExpiresAt: new Date(now + UPLOAD_TTL_SECONDS * 1000).toISOString(),
    }),
  );
};

const handleSecretSetsList = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const parsed = SecretSetQuery.safeParse(queryOf(url, ["limit"], ["withTotal"]));
  if (!parsed.success) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Invalid secret set list query",
      detail: issues(parsed.error),
      fix: "Check search, order and limit, and use the previous page's cursor as after",
    });
  }
  const { read } = await tenantApi(env.TENANT, caller.tenantId).call("listSecretSets", {
    tenantId: caller.tenantId,
    ...parsed.data,
  });
  if (read.kind === "Unreadable") return unreadable("secretSets.list", read);
  return json(SecretSetPageSchema.parse({ items: read.secretSets, nextCursor: read.nextCursor, total: read.total }));
};

const handleSecretSetCreate = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const body = await parseBody(request, SecretSetCreateSchema, "secretSets.create");
  if (!body.ok) return body.response;
  const mismatch = keyPrefixMismatch(body.value.secrets, "secretSets.create");
  if (mismatch !== null) return problem(422, mismatch);
  const githubUser = await repositoryTokenUser(env, body.value.secrets, "secretSets.create");
  if (!githubUser.ok) return githubUser.response;
  const { written: created } = await tenantApi(env.TENANT, caller.tenantId).call("createSecretSet", {
    tenantId: caller.tenantId,
    caller: caller.origin,
    secretSet: body.value,
    githubUser: githubUser.user,
    now: Date.now(),
  });
  if ("kind" in created) {
    return problem(403, {
      code: "Forbidden",
      title: "Secret set write forbidden",
      detail: created.detail,
      fix: "Start a new turn or ask a person to create the secret set",
    });
  }
  if (!created.ok) return conflict("secretSets.create", body.value.name, created.constraint);
  return json(SecretSetSchema.parse(created.value));
};

const SECRET_SET_PATH = /^\/v1\/secret-sets\/(?<secretSetId>[^/]+)$/d;

const handleSecretSet = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const route = SECRET_SET_PATH.exec(url.pathname);
  const matched = route?.[1];
  if (matched === undefined || !["GET", "PUT", "DELETE"].includes(request.method)) return null;
  nameCall(env, request, route);
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const raw = decodeURIComponent(matched);
  const path = SecretSetPathSchema.safeParse({ secretSetId: raw });
  if (!path.success) return secretSetNotFound(raw);
  const { secretSetId } = path.data;
  const tenant = tenantApi(env.TENANT, caller.tenantId);
  if (request.method === "DELETE") {
    const { deleted } = await tenant.call("deleteSecretSet", { secretSetId });
    if (deleted.kind === "Deleted") return noContent();
    if (deleted.kind === "NotFound") return secretSetNotFound(secretSetId);
    if (deleted.kind === "ArbiterInUse") {
      return problem(409, {
        code: "Conflict",
        title: "Secret set in use",
        detail: `secret set ${secretSetId} is named by arbiter ${deleted.arbiters.join(", ")}`,
        fix: "Point each of those arbiters at another secret set, or delete them, then delete the secret set",
      });
    }
    if (deleted.kind === "Onboarded") {
      return problem(409, {
        code: "Conflict",
        title: "Secret set in use",
        detail: `secret set ${secretSetId} is listed by prebuild configuration ${deleted.prebuildConfigurationIds.join(", ")}`,
        fix: "Remove the secret set from each of those prebuild configurations, or offboard them, then delete the secret set",
      });
    }
    return problem(409, {
      code: "Conflict",
      title: "Secret set in use",
      detail: `secret set ${secretSetId} is listed by persona ${deleted.personas.join(", ")}`,
      fix: "Point each of those personas at another secret set, or delete them, then delete the secret set",
    });
  }
  if (request.method === "PUT") {
    const body = await parseBody(request, SecretSetUpdateSchema, "secretSets.update");
    if (!body.ok) return body.response;
    const mismatch = keyPrefixMismatch(body.value.secrets, "secretSets.update");
    if (mismatch !== null) return problem(422, mismatch);
    const githubUser = await repositoryTokenUser(env, body.value.secrets, "secretSets.update");
    if (!githubUser.ok) return githubUser.response;
    const { updated } = await tenant.call("updateSecretSet", {
      tenantId: caller.tenantId,
      secretSetId,
      change: body.value,
      githubUser: githubUser.user,
      now: Date.now(),
    });
    if (updated.kind === "Updated") return json(SecretSetSchema.parse(updated.secretSet));
    if (updated.kind === "SetNotFound") return secretSetNotFound(secretSetId);
    if (updated.kind === "Conflict") return conflict("secretSets.update", body.value.name, updated.constraint);
    if (updated.kind === "NoStoredValue") {
      return problem(422, {
        code: "InvalidRequest",
        title: "No stored value to keep",
        detail: `secretSets.update sent member ${updated.name} without a value, and secret set ${body.value.name} stores no member ${updated.source}`,
        fix: `Enter a value for ${updated.name}, or send previousName with the name it had before`,
      });
    }
    return problem(422, {
      code: "InvalidRequest",
      title: "GitHub token needs its value",
      detail: `secretSets.update renames member ${updated.source} to ${REPOSITORY_TOKEN} without a value; GitHub checks every new ${REPOSITORY_TOKEN} before it is stored`,
      fix: `Enter the value of ${REPOSITORY_TOKEN}`,
    });
  }
  const { read } = await tenant.call("getSecretSet", { tenantId: caller.tenantId, secretSetId });
  if (read.kind === "NotFound") return secretSetNotFound(secretSetId);
  if (read.kind === "Unreadable") return unreadable("secretSets.get", read);
  return json(SecretSetSchema.parse(read.secretSet));
};

const handleSecretSetPatch = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const route = SECRET_SET_PATH.exec(url.pathname);
  const matched = route?.[1];
  if (matched === undefined || request.method !== "PATCH") return null;
  nameCall(env, request, route);
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const raw = decodeURIComponent(matched);
  const path = SecretSetPathSchema.safeParse({ secretSetId: raw });
  if (!path.success) return secretSetNotFound(raw);
  const { secretSetId } = path.data;
  const body = await parseBody(request, SecretSetPatchSchema, "secretSets.patch");
  if (!body.ok) return body.response;
  const listed = body.value.secrets ?? [];
  const mismatch = keyPrefixMismatch(listed, "secretSets.patch");
  if (mismatch !== null) return problem(422, mismatch);
  const githubUser = await repositoryTokenUser(env, listed, "secretSets.patch");
  if (!githubUser.ok) return githubUser.response;
  const { patched } = await tenantApi(env.TENANT, caller.tenantId).call("patchSecretSet", {
    tenantId: caller.tenantId,
    secretSetId,
    patch: body.value,
    githubUser: githubUser.user,
    now: Date.now(),
  });
  const name = body.value.name ?? secretSetId;
  if (patched.kind === "Updated") return json(SecretSetSchema.parse(patched.secretSet));
  if (patched.kind === "SetNotFound") return secretSetNotFound(secretSetId);
  if (patched.kind === "Conflict") return conflict("secretSets.patch", name, patched.constraint);
  if (patched.kind === "NoStoredValue") {
    return problem(422, {
      code: "InvalidRequest",
      title: "No stored value to keep",
      detail: `secretSets.patch sent member ${patched.name} without a value, and secret set ${name} stores no member ${patched.source}`,
      fix: `Enter a value for ${patched.name}, or send previousName with the name it had before`,
    });
  }
  return problem(422, {
    code: "InvalidRequest",
    title: "GitHub token needs its value",
    detail: `secretSets.patch renames member ${patched.source} to ${REPOSITORY_TOKEN} without a value; GitHub checks every new ${REPOSITORY_TOKEN} before it is stored`,
    fix: `Enter the value of ${REPOSITORY_TOKEN}`,
  });
};

const SECRET_MEMBERS_PATH = /^\/v1\/secret-sets\/(?<secretSetId>[^/]+)\/members(?:\/(?<name>[^/]+))?$/d;

const handleSecretMember = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const matched = SECRET_MEMBERS_PATH.exec(url.pathname);
  if (matched === null) return null;
  const [, rawSet = "", rawName] = matched;
  const setting = request.method === "PUT" && rawName === undefined;
  const removing = request.method === "DELETE" && rawName !== undefined;
  if (!setting && !removing) return null;
  nameCall(env, request, matched);
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const secretSetPath = SecretSetPathSchema.safeParse({ secretSetId: decodeURIComponent(rawSet) });
  if (!secretSetPath.success) return secretSetNotFound(decodeURIComponent(rawSet));
  const { secretSetId } = secretSetPath.data;
  const tenant = tenantApi(env.TENANT, caller.tenantId);
  if (setting) {
    const body = await parseBody(request, SecretValueSchema, "secretSets.setMember");
    if (!body.ok) return body.response;
    const mismatch = keyPrefixMismatch([body.value], "secretSets.setMember");
    if (mismatch !== null) return problem(422, mismatch);
    const githubUser = await repositoryTokenUser(env, [body.value], "secretSets.setMember");
    if (!githubUser.ok) return githubUser.response;
    const { set: written } = await tenant.call("setSecretMember", {
      tenantId: caller.tenantId,
      secretSetId,
      caller: caller.origin,
      member: body.value,
      githubUser: githubUser.user,
      now: Date.now(),
    });
    if (written.kind === "Conflict") return conflict("secretSets.setMember", secretSetId, written.constraint);
    if (written.kind === "SetNotFound") return secretSetNotFound(secretSetId);
    if (written.kind === "Unreadable") return unreadable("secretSets.setMember", written);
    if (written.kind === "Forbidden") return secretMemberForbidden(written.detail);
    return json(SecretSetSchema.parse(written.secretSet));
  }
  const name = decodeURIComponent(rawName ?? "");
  const memberPath = SecretMemberPathSchema.safeParse({ secretSetId, name });
  const removed = memberPath.success
    ? (
        await tenant.call("removeSecretMember", {
          tenantId: caller.tenantId,
          secretSetId,
          caller: caller.origin,
          name: memberPath.data.name,
          now: Date.now(),
        })
      ).removed
    : { kind: "MemberNotFound" as const };
  if (removed.kind === "Removed") return json(SecretSetSchema.parse(removed.secretSet));
  if (removed.kind === "SetNotFound") return secretSetNotFound(secretSetId);
  if (removed.kind === "Unreadable") return unreadable("secretSets.removeMember", removed);
  if (removed.kind === "Forbidden") return secretMemberForbidden(removed.detail);
  return problem(404, {
    code: "NotFound",
    title: "No such member",
    detail: `secret set ${secretSetId} has no member ${name}`,
    fix: "Read the secret set and name one of its members",
  });
};

const harnessPosition = (entry: { harness: string; harnessVersion: string }): Position => ({
  id: `${entry.harness}@${entry.harnessVersion}`,
  key: entry.harness,
});

const handleHarnessCatalog = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const query = listQuery(url, pagedQuery(HarnessListQuerySchema, "HarnessAscending"), "harnessCatalog.list");
  if (!query.ok) return query.response;
  const { search, harness } = query.value;
  const entries = HARNESS_CATALOG.filter(
    (entry) =>
      (harness === undefined || entry.harness === harness) && textMatches(search, entry.harness, entry.harnessVersion),
  );
  return json(HarnessCatalogPageSchema.parse(listedPage(entries, query.value, "HarnessAscending", harnessPosition)));
};

const handleLimitsRead = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const { limits } = await tenantApi(env.TENANT, caller.tenantId).call("readLimits", { tenantId: caller.tenantId });
  return json(TenantLimitsSchema.parse(limits));
};

const handleSessionLifecycleRead = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const { lifecycle } = await tenantApi(env.TENANT, caller.tenantId).call("readSessionLifecycle", {
    tenantId: caller.tenantId,
  });
  return json(SessionLifecycleReadSchema.parse(lifecycle));
};

const handleSessionLifecycleSet = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const refused = ownerRequired(caller, "sessionLifecycle.set");
  if (refused !== null) return refused;
  const body = await parseBody(request, SessionLifecycleTimeoutsSchema, "sessionLifecycle.set");
  if (!body.ok) return body.response;
  const { lifecycle } = await tenantApi(env.TENANT, caller.tenantId).call("setSessionLifecycle", {
    tenantId: caller.tenantId,
    timeouts: body.value,
    now: Date.now(),
  });
  return json(SessionLifecycleReadSchema.parse(lifecycle));
};

const aboveFreeTier = (detail: string): Response =>
  problem(403, {
    code: "AboveFreeTier",
    title: "Above the Free tier",
    detail: `the tenant is on the Free tier, and ${detail}`,
    fix: "Set limits at or below the Free preset, or ask an operator of this deployment to raise it or to move the tenant off the Free tier",
  });

const invalidLimits = (faults: string[]): Response =>
  problem(400, {
    code: "InvalidRequest",
    title: "Limits refused",
    detail: boundedTo(ProblemSchema.shape.detail.maxLength, `nothing was changed: ${faults.join("; ")}`),
    fix: "Correct each value it names. GET /v1/deployment-limits returns the ceiling",
  });

const ownLimitsRefusal = (patch: LimitsPatch, { deployment, tier }: StoredLimits): Response | null => {
  const faults = selfFaults(patch);
  if (faults.length > 0) return invalidLimits(faults);
  const past = pastMaximum(patch, tier === "Free" ? deployment.free : deployment.ceiling);
  if (past.length === 0) return null;
  return tier === "Free"
    ? aboveFreeTier(`the change goes past the Free preset: ${past.join("; ")}`)
    : invalidLimits(past.map((fault) => `past the ceiling of this deployment: ${fault}`));
};

const handleLimitsSet = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const refused = ownerRequired(caller, "limits.set");
  if (refused !== null) return refused;
  const body = await parseBody(request, TenantLimitsSetSchema, "limits.set");
  if (!body.ok) return body.response;
  const set = body.value;
  const now = Date.now();
  if ("reset" in set) {
    await resetOwnLimits(env.DB, caller.tenantId);
  } else {
    const stored = await readStoredLimits(env.DB, caller.tenantId);
    const patch = "writesPerMinute" in set ? ownFromOldProfile(set, limitsInForce(stored).limits) : set;
    const past = ownLimitsRefusal(patch, stored);
    if (past !== null) return past;
    await mergeOwnLimits(env.DB, caller.tenantId, patch, now);
  }
  const { limits } = await tenantApi(env.TENANT, caller.tenantId).call("setLimits", {
    tenantId: caller.tenantId,
    limits: set,
    now,
  });
  return json(TenantLimitsSchema.parse(limits));
};

const handleDeploymentLimitsRead = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  return json(await readDeploymentLimits(env.DB));
};

const handleDeploymentLimitsSet = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const refused = operatorRequired(caller, env.OPERATOR_TENANT_ID, "deploymentLimits.update");
  if (refused !== null) return refused;
  const body = await parseBody(request, DeploymentLimitsPatchSchema, "deploymentLimits.update");
  if (!body.ok) return body.response;
  const { ceiling } = await readDeploymentLimits(env.DB);
  const faults = deploymentFaults(body.value, ceiling);
  if (faults.length > 0) return invalidLimits(faults);
  return json(await mergeDeploymentLimits(env.DB, body.value, Date.now()));
};

const DEVICE_PATH = /^\/v1\/devices\/(?<deviceId>.+)$/d;

const handleDeviceRevoke = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const matched = request.method === "DELETE" ? DEVICE_PATH.exec(url.pathname) : null;
  if (matched?.[1] === undefined) return null;
  nameCall(env, request, matched);
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const deviceId = decodeURIComponent(matched[1]);
  if (!(await revokeDevice(env.DB, caller, deviceId))) {
    return problem(404, {
      code: "NotFound",
      title: "No such device",
      detail: `no device ${deviceId} is signed in as you`,
      fix: "List your devices and revoke one of their ids",
    });
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
};

const refusal = (refused: Refused): Response => problem(refused.status, refused.problem);

const handleMint = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const body = await parseBody(request, EnrolmentTokenMintSchema, "mint");
  if (!body.ok) return body.response;
  const origins = { api: url.origin, supervisorApi: env.SUPERVISOR_API_ORIGIN };
  return json(await mintEnrolmentToken(env.DB, caller, body.value.expiresInSeconds, origins, Date.now()));
};

const handleListEnrolmentTokens = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const query = listQuery(url, pagedQuery(EnrolmentTokenListQuerySchema, "CreatedDescending"), "enrolmentTokens.list");
  if (!query.ok) return query.response;
  const tokens = (await listEnrolmentTokens(env.DB, caller.tenantId, Date.now())).filter((token) =>
    textMatches(query.value.search, token.enrolmentTokenId, token.state),
  );
  const page = listedPage(tokens, query.value, "CreatedDescending", (token, order) => ({
    id: token.enrolmentTokenId,
    key: token[orderedBy(order, TIMESTAMP_ORDER)],
  }));
  return json(EnrolmentTokenPageSchema.parse(page));
};

const ENROLMENT_TOKEN_PATH = /^\/v1\/enrolment-tokens\/(?<enrolmentTokenId>.+)$/d;

const handleRevokeEnrolmentToken = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const matched = request.method === "DELETE" ? ENROLMENT_TOKEN_PATH.exec(url.pathname) : null;
  if (matched?.[1] === undefined) return null;
  nameCall(env, request, matched);
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const enrolmentTokenId = decodeURIComponent(matched[1]);
  const revoked = await revokeEnrolmentToken(env.DB, caller.tenantId, enrolmentTokenId, Date.now());
  return revoked.ok ? noContent() : refusal(revoked);
};

const handleEnrol = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const body = await parseBody(request, HostEnrolSchema, "enrol");
  if (!body.ok) return body.response;
  const enrolled = await enrolHost(env, body.value, Date.now());
  return enrolled.ok ? json(EnrolledHostSchema.parse(enrolled.value)) : refusal(enrolled);
};

const REPORTING_NOW = Number.MAX_SAFE_INTEGER - 1;

const lastReport = (host: Host): number | undefined => {
  if (host.presence === "Online") return REPORTING_NOW;
  return "heardAt" in host ? Date.parse(host.heardAt) : undefined;
};

const handleListHosts = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const query = listQuery(url, pagedQuery(HostListQuerySchema, "CreatedDescending"), "hosts.list", {
    lists: ["label"],
  });
  if (!query.ok) return query.response;
  const { search, state, architecture, label = [] } = query.value;
  const hosts = (await listHosts(env, caller.tenantId))
    .map(
      ({ antigravityGuest: _antigravity, prebuildGuest: _prebuild, unnamedModelGuest: _unnamedModel, ...host }) => host,
    )
    .filter(
      (host) =>
        (architecture === undefined || host.architecture === architecture) &&
        label.every((wanted) => host.labels.includes(wanted)) &&
        textMatches(search, host.hostId, host.name, ...host.labels),
    );
  const reads = (await hostReads(env, caller.tenantId, hosts)).filter(
    (host) => state === undefined || host.state === state,
  );
  const page = listedPage(reads, query.value, "CreatedDescending", (host, order) => ({
    id: host.hostId,
    key: order.startsWith("LastReport")
      ? (lastReport(host) ?? absentKey(order))
      : host[orderedBy(order, { ...NAMED_ORDER, State: "state" })],
  }));
  return json(HostPageSchema.parse(page));
};

const handleListHostUsage = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const query = listQuery(url, pagedQuery(HostUsageListQuerySchema, "CreatedDescending"), "hosts.listUsage");
  if (!query.ok) return query.response;
  const [hosts, { usage, nextCursor }] = await Promise.all([
    listHosts(env, caller.tenantId),
    tenantApi(env.TENANT, caller.tenantId).call("listHostUsage", { tenantId: caller.tenantId, ...query.value }),
  ]);
  const byHost = new Map(hosts.map((host) => [host.hostId, host]));
  return json(
    HostUsagePageSchema.parse({
      items: usage.flatMap((row) => {
        const host = byHost.get(row.hostId);
        return host === undefined ? [] : [{ ...row, freeSlots: freeSlots(row, host) }];
      }),
      nextCursor,
    }),
  );
};

const RELEASE_DOWNLOAD_PATH = /^\/v1\/releases\/(supervisor|cli)\/(?<architecture>[^/]+)$/d;

const RELEASE_BINARIES = {
  supervisor: {
    pathSchema: ReleaseSupervisorPathSchema,
    key: "supervisors",
    title: "No supervisor for this architecture",
    fix: "Run the host on one of those architectures, or publish a release that carries the supervisor for it",
  },
  cli: {
    pathSchema: ReleaseCliPathSchema,
    key: "clis",
    title: "No CLI for this architecture",
    fix: "Run the CLI on one of those architectures, or publish a release that carries the CLI for it",
  },
} as const;

const unreadableRelease = (detail: string): Response =>
  problem(503, {
    code: "ReleaseUnreadable",
    title: "The published release is unreadable",
    detail: `the published release is unreadable: ${detail}`,
    fix: "Publish a release with the release workflow, then try again",
  });

const handleCurrentRelease = async (_request: Request, _url: URL, env: Env): Promise<Response> => {
  const release = await readPublishedRelease(env.RELEASES);
  if (release.kind === "Unpublished") return noRelease();
  if (release.kind === "Unreadable") return unreadableRelease(release.detail);
  return storedJson(release.stored);
};

const handleInstallScript = async (_request: Request, url: URL, env: Env): Promise<Response> => {
  const release = await readPublishedRelease(env.RELEASES);
  if (release.kind === "Unpublished") return noRelease();
  if (release.kind === "Unreadable") return unreadableRelease(release.detail);
  const clis = release.manifest.clis
    .map(({ architecture, sha256, downloadUrl }) => `${architecture} ${sha256} ${downloadUrl}`)
    .join("\n");
  const quotedClis = `'${clis.replaceAll("'", "'\\''")}'`;
  const script = installScript.replaceAll("@TUMPEL_ORIGIN@", url.origin).replaceAll("@TUMPEL_CLIS@", () => quotedClis);
  return new Response(script, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
};

const handleReleaseDownload = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const matched = RELEASE_DOWNLOAD_PATH.exec(url.pathname);
  if (matched?.[1] === undefined || matched[2] === undefined) return null;
  await nameOpenCall(env, request, matched);
  const kind = matched[1] === "cli" ? "cli" : "supervisor";
  const binary = RELEASE_BINARIES[kind];
  const browser = wantsHtml(request);
  const noBuild = (status: number, detail: string): Response => {
    const amd64 = new URL(`/v1/releases/${kind}/Amd64`, url.origin).href;
    return htmlPage(env, url, status, (links) => noBuildPage(links, kind, detail, amd64));
  };
  const parsed = binary.pathSchema.safeParse({ architecture: decodeURIComponent(matched[2]) });
  if (!parsed.success) {
    if (browser)
      return noBuild(400, `Releases build for Amd64 only, and this link asks for ${decodeURIComponent(matched[2])}`);
    return problem(400, {
      code: "InvalidRequest",
      title: "Unknown architecture",
      detail: `releases.${kind} refused the path: ${issues(parsed.error)}`,
      fix: "Ask for Amd64; releases build for Amd64 only",
    });
  }
  const { architecture } = parsed.data;
  const release = await readPublishedRelease(env.RELEASES);
  if (release.kind === "Unpublished") {
    if (!browser) return noRelease();
    return htmlPage(env, url, 404, (links) => noReleasePage(links, url.href));
  }
  if (release.kind === "Unreadable") {
    if (!browser) return unreadableRelease(release.detail);
    return htmlPage(env, url, 503, (links) => unreadableReleasePage(links, url.href, release.detail));
  }
  const published = release.manifest[binary.key];
  const found = published.find((each) => each.architecture === architecture);
  if (found === undefined) {
    if (browser) {
      return noBuild(
        404,
        `Release ${release.manifest.releaseVersion} builds for ${published.map((each) => each.architecture).join(", ")}, and this link asks for ${architecture}`,
      );
    }
    return problem(404, {
      code: "NotFound",
      title: binary.title,
      detail: `release ${release.manifest.releaseVersion} carries ${binary.key} for ${published.map((each) => each.architecture).join(", ")}, not ${architecture}`,
      fix: binary.fix,
    });
  }
  return new Response(null, { status: 302, headers: { location: found.downloadUrl, "cache-control": "no-store" } });
};

const HOST_PATH = /^\/v1\/hosts\/(?<hostId>[^/]+)(\/revoke|\/labels)?$/d;

const hostPathOf = (segment: string): Parsed<z.infer<typeof HostPathSchema>> => {
  let hostId: string;
  try {
    hostId = decodeURIComponent(segment);
  } catch {
    hostId = "";
  }
  const parsed = HostPathSchema.safeParse({ hostId });
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    response: problem(400, {
      code: "InvalidRequest",
      title: "Invalid host id",
      detail: "the host id is not a valid host id",
      fix: "Use a host id from the host list",
    }),
  };
};

const handleHost = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const channel = CHANNEL_PATH.exec(url.pathname);
  if (request.method === "GET" && channel?.[1]) {
    await nameOpenCall(env, request, channel);
    const dialled = new Request(request);
    dialled.headers.delete("x-tumpel-door");
    return env.HOST.get(env.HOST.idFromName(decodeURIComponent(channel[1]))).fetch(dialled);
  }
  const matched = HOST_PATH.exec(url.pathname);
  const action = matched?.[2];
  const revoking = action === "/revoke";
  const method = { "/revoke": "POST", "/labels": "PUT" }[action ?? ""] ?? "GET";
  const patching = action === undefined && request.method === "PATCH";
  const removing = action === undefined && request.method === "DELETE";
  if (matched?.[1] === undefined || (request.method !== method && !patching && !removing)) return null;
  nameCall(env, request, matched);
  const hostPath = hostPathOf(matched[1]);
  if (!hostPath.ok) return hostPath.response;
  const { hostId } = hostPath.value;
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  if (patching) {
    const body = await parseBody(request, HostPatchSchema, "hosts.patch");
    if (!body.ok) return body.response;
    const patched = await patchHost(env, caller.tenantId, hostId, body.value, Date.now());
    if (!patched.ok) return refusal(patched);
    const [host] = await hostReads(env, caller.tenantId, [patched.value]);
    return json(host);
  }
  if (action === "/labels") {
    const body = await parseBody(request, HostLabelsSchema, "hosts.setLabels");
    if (!body.ok) return body.response;
    const labelled = await setHostLabels(env.DB, caller.tenantId, hostId, body.value.labels, Date.now());
    if (!labelled.ok) return refusal(labelled);
    const [host] = await hostReads(env, caller.tenantId, [labelled.value]);
    return json(host);
  }
  if (removing) {
    const removed = await removeHost(env, caller.tenantId, hostId, Date.now());
    return removed.ok ? noContent() : refusal(removed);
  }
  if (revoking) {
    const revoked = await revokeHost(env, caller.tenantId, hostId, Date.now(), HOST_DRAIN_MS);
    return revoked.ok ? json(revoked.value) : refusal(revoked);
  }
  const host = await hostOf(env.DB, caller.tenantId, hostId);
  if (host === null) return refusal(hostNotFound(hostId));
  const [withUpdates] = await hostReads(env, caller.tenantId, [host]);
  return json(withUpdates);
};

const HOST_LABELS_PATH = /^\/v1\/hosts\/(?<hostId>[^/]+)\/labels$/d;

const handleHostLabelsPatch = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const route = HOST_LABELS_PATH.exec(url.pathname);
  const matched = route?.[1];
  if (matched === undefined || request.method !== "PATCH") return null;
  nameCall(env, request, route);
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const body = await parseBody(request, HostLabelsPatchSchema, "hosts.patchLabels");
  if (!body.ok) return body.response;
  const labelled = await patchHostLabels(env.DB, caller.tenantId, decodeURIComponent(matched), body.value, Date.now());
  if (!labelled.ok) return refusal(labelled);
  const [host] = await hostReads(env, caller.tenantId, [labelled.value]);
  return json(host);
};

const handleDeviceStart = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const parsed = DeviceCodeRequestSchema.safeParse(await readParams(request));
  if (!parsed.success) return oauthError("invalid_request", issues(parsed.error));
  const clientIp = request.headers.get("cf-connecting-ip") ?? "unknown";
  const { devicePollIntervalSeconds } = settingsOf(env);
  const started = await startDeviceCode(
    env.DB,
    parsed.data.device_name,
    clientIp,
    DEVICE_CODE_LIMITS,
    devicePollIntervalSeconds,
    Date.now(),
  );
  if (!started) {
    return oauthError("slow_down", "too many sign-ins are waiting for approval; try again in ten minutes", 429);
  }
  const userCode = formatUserCode(started.userCode);
  return json(
    DeviceAuthorizationSchema.parse({
      device_code: started.deviceCode,
      user_code: userCode,
      verification_uri: `${url.origin}${DEVICE_PAGE}`,
      verification_uri_complete: `${url.origin}${DEVICE_PAGE}?code=${userCode}`,
      expires_in: DEVICE_CODE_TTL_MS / 1000,
      interval: devicePollIntervalSeconds,
    }),
  );
};

type Memberships = [Whoami, ...Whoami[]];

type Decision<T> = { ok: true; body: T; memberships: Memberships } | { ok: false; response: Response };

const notTheProofToken = (): Response =>
  problem(403, {
    code: "Forbidden",
    title: "Unknown service token",
    detail: "this Cloudflare Access service token is not the proof's service token",
    fix: "Sign in to Access as a person, or sign the proof in with the tumpel-proof service token of this stage",
  });

const signerMemberships = async (
  signed: Extract<Verification, { ok: true }>,
  url: URL,
  env: Env,
): Promise<Memberships | Response> => {
  if (signed.kind === "ServiceToken") {
    const expected = env.ACCESS_PROOF_COMMON_NAME ?? "";
    if (expected === "" || !sameSecret(signed.commonName, expected)) return notTheProofToken();
    const now = Date.now();
    const { defaultTier } = await readDeploymentLimits(env.DB);
    const proof = await proofCaller(env.DB, signed.commonName, url.hostname, defaultTier, now);
    if (proof.created) {
      await tenantApi(env.TENANT, proof.caller.tenantId).call("open", { tenantId: proof.caller.tenantId, now });
    }
    return [await whoamiOf(env.DB, proof.caller)];
  }
  const [first, ...others] = await membershipsOfEmail(env.DB, signed.email);
  return first === undefined ? noTenant(url, signed.email) : [first, ...others];
};

const choicesOf = (memberships: Whoami[]): TenantChoice[] =>
  memberships.map((membership) => ({ tenantId: membership.tenant.tenantId, name: membership.tenant.name }));

const chosenCaller = (memberships: Whoami[], tenantId: string): Caller | null => {
  const chosen = memberships.find((membership) => membership.tenant.tenantId === tenantId);
  return chosen === undefined ? null : callerOf(chosen);
};

const notYourTenant = (tenantId: string): Response =>
  problem(403, {
    code: "Forbidden",
    title: "Not your tenant",
    detail: `you are no member of tenant ${tenantId}`,
    fix: "Choose one of the tenants the page lists",
  });

const readDecision = async <T>(
  request: Request,
  url: URL,
  env: Env,
  schema: z.ZodType<T>,
  operation: string,
): Promise<Decision<T>> => {
  const signed = await assertedSigner(request, env);
  if (!signed.ok) return { ok: false, response: browserSignedOut(url, signed.reason) };
  const refused = sameOriginJson(request, url);
  if (refused) return { ok: false, response: refused };
  const body = await parseBody(request, schema, operation);
  if (!body.ok) return body;
  const memberships = await signerMemberships(signed, url, env);
  if (memberships instanceof Response) return { ok: false, response: memberships };
  return { ok: true, body: body.value, memberships };
};

const codeNotFound = (typed: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "Code not found",
    detail: `the code ${typed} is wrong, expired or already decided`,
    fix: "Run tumpel login again and enter the code it prints",
  });

const handleDeviceApprove = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const decision = await readDecision(request, url, env, DeviceApprovalSchema, "approve");
  if (!decision.ok) return decision.response;
  const { userCode: typed, tenantId } = decision.body;
  const caller = chosenCaller(decision.memberships, tenantId);
  if (caller === null) return notYourTenant(tenantId);
  const userCode = parseUserCode(typed);
  const device = userCode === null ? null : await approveDeviceCode(env.DB, userCode, caller, Date.now());
  return device === null ? codeNotFound(typed) : json(device);
};

const handleDeviceDeny = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const decision = await readDecision(request, url, env, DeviceDecisionSchema, "deny");
  if (!decision.ok) return decision.response;
  const typed = decision.body.userCode;
  const userCode = parseUserCode(typed);
  if (userCode === null || !(await denyDeviceCode(env.DB, userCode, Date.now()))) return codeNotFound(typed);
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
};

const handleIssuerHost = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const issuer = issuerOf(env);
  if (request.method === "GET" && url.pathname === OPENID_CONFIGURATION_PATH) {
    await nameOpenCall(env, request);
    return json(OpenIdConfigurationSchema.parse(openIdConfiguration(issuer.issuer)), 200, ISSUER_DOCUMENT_HEADERS);
  }
  if (request.method === "GET" && url.pathname === JWKS_PATH) {
    await nameOpenCall(env, request);
    return json(IssuerJwksSchema.parse({ keys: await issuer.publishedKeys() }), 200, {
      ...ISSUER_DOCUMENT_HEADERS,
      "cache-control": "public, max-age=300",
    });
  }
  return problem(404, {
    code: "NotFound",
    title: "No such issuer document",
    detail: `the issuer ${issuer.issuer} serves ${OPENID_CONFIGURATION_PATH} and ${JWKS_PATH} only, not ${request.method} ${url.pathname}`,
    fix: `GET ${issuer.issuer}${OPENID_CONFIGURATION_PATH}`,
  });
};

const handleDeviceToken = async (request: Request, env: Env): Promise<Response> => {
  const params = await readParams(request);
  if (params.grant_type !== DEVICE_GRANT) {
    return oauthError("unsupported_grant_type", `grant_type must be ${DEVICE_GRANT}`);
  }
  const parsed = DeviceTokenRequestSchema.safeParse(params);
  if (!parsed.success) return oauthError("invalid_request", issues(parsed.error));
  const outcome = await pollDeviceCode(
    env.DB,
    parsed.data.device_code,
    settingsOf(env).deviceSlowDownStepSeconds,
    Date.now(),
  );
  if (!outcome.ok) return oauthError(outcome.error, GRANT_ERRORS[outcome.error]);
  return json(DeviceTokenSchema.parse({ access_token: outcome.accessToken, token_type: "Bearer" }));
};

const handleDevicePage = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const signed = await assertedEmail(request, env);
  if (!signed.ok) return htmlPage(env, url, 401, (links) => signInAgainPage(links, signed.reason, url.href));
  const { email } = signed;
  const memberships = await membershipsOfEmail(env.DB, email);
  if (memberships.length === 0) return htmlPage(env, url, 200, (links) => signUpPage(links, email));
  const typed = url.searchParams.get("code") ?? "";
  if (typed === "") return htmlPage(env, url, 200, (links) => enterCodePage(links, email));
  const userCode = parseUserCode(typed);
  const pending = userCode === null ? null : await pendingDeviceCode(env.DB, userCode, Date.now());
  if (pending === null) return htmlPage(env, url, 404, (links) => codeNotFoundPage(links, email));
  const deviceRequest = {
    email,
    tenants: choicesOf(memberships),
    userCode: formatUserCode(pending.userCode),
    deviceName: pending.deviceName,
  };
  return htmlPage(env, url, 200, (links, context) => confirmPage(links, deviceRequest, context));
};

const allowedOrigins = (env: Env): string[] => [...CONNECTOR_ORIGINS, dashboardOrigin(env)];

const corsHeaders = (request: Request, env: Env): Record<string, string> => {
  const allowed = allowedOrigins(env);
  const origin = request.headers.get("origin");
  if (origin === null || !allowed.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name",
    "access-control-expose-headers": "www-authenticate, retry-after",
    "access-control-max-age": "86400",
    vary: "origin",
  };
};

const withHeaders = (answer: Response, extra: Record<string, string>): Response => {
  if (Object.keys(extra).length === 0) return answer;
  const headers = new Headers(answer.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(answer.body, { status: answer.status, headers, webSocket: answer.webSocket });
};

const mcpCaller = async (request: Request, env: Env): Promise<Caller | Response> => {
  const own = new URL(request.url).origin;
  const metadata = resourceMetadataUrl(own);
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== own && !CONNECTOR_ORIGINS.includes(origin)) {
    return mcpRefusal(403, {
      code: "Forbidden",
      title: "Origin refused",
      detail: `/mcp answers ${[own, ...CONNECTOR_ORIGINS].join(", ")} and this request declared the origin ${origin}`,
      fix: "Call it from one of those origins; a client that is not a browser sends no Origin header",
    });
  }
  const token = bearerOf(request);
  if (token === "") {
    return mcpRefusal(
      401,
      {
        code: "SignedOut",
        title: "Not signed in",
        detail: `no bearer token reached /mcp`,
        fix: "Add tumpel as a custom connector, which registers itself and takes you through the sign-in",
      },
      { "www-authenticate": `Bearer resource_metadata="${metadata}", scope="${SCOPE}"` },
    );
  }
  const now = Date.now();
  const caller =
    (await callerForAccessToken(env.DB, token, now)) ??
    (await callerForDeviceToken(env.DB, token, now)) ??
    (await turnCaller(env, token, now));
  if (caller === null) {
    return mcpRefusal(
      401,
      {
        code: "SignedOut",
        title: "Not signed in",
        detail: "this access token is unknown, expired or revoked",
        fix: "Connect the connector again",
      },
      { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${metadata}", scope="${SCOPE}"` },
    );
  }
  await nameCaller(env, caller);
  return caller;
};

const asConnector =
  (env: Env, token: string): Dispatch =>
  async (request) => {
    connectorTokens.set(request, token);
    const nested = nestedCall(env);
    return logged(nested, await routeRequest(request, new URL(request.url), nested).catch(requestFailed));
  };

const handleMcp = (request: Request, env: Env): Promise<Response> =>
  mcpEndpoint(request, async () => {
    const caller = await mcpCaller(request, env);
    return caller instanceof Response ? caller : asConnector(env, bearerOf(request));
  });

const handleRegister = async (request: Request, env: Env): Promise<Response> => {
  const parsed = OAuthClientRegistrationSchema.safeParse(await readJson(request));
  if (!parsed.success) return oauthError("invalid_client_metadata", issues(parsed.error));
  if (!parsed.data.redirect_uris.every(usableRedirect)) {
    return oauthError(
      "invalid_redirect_uri",
      "every redirect_uri must be an https address carrying no fragment and no userinfo",
    );
  }
  const client = await registerClient(
    env.DB,
    clientName(parsed.data.client_name),
    parsed.data.redirect_uris,
    Date.now(),
  );
  return json(client, 201);
};

const handleAuthorize = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const ask = readAuthorizeAsk(url);
  const client = ask.clientId === "" ? null : await clientFor(env.DB, ask.clientId);
  if (client === null) {
    if (wantsHtml(request)) return htmlPage(env, url, 400, (links) => unknownClientPage(links));
    return problem(400, {
      code: "InvalidRequest",
      title: "Unknown client",
      detail: "the client asking for access has not registered with this tumpel",
      fix: "Remove the connector and add it again",
    });
  }
  const redirectUri = redirectFor(ask, client);
  if (redirectUri === null) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Wrong callback",
      detail: "the address the client asked to be sent back to is not one it registered",
      fix: "Remove the connector and add it again",
    });
  }
  const refused = askRefusal(ask, url.origin);
  if (refused !== null) {
    return seeOther(
      redirectBack(redirectUri, ask.state, url.origin, {
        error: refused.error,
        error_description: refused.description,
      }),
    );
  }
  const requestId = await startAuthorization(env.DB, ask, redirectUri, Date.now());
  return seeOther(`${url.origin}${CONSENT_PATH}?request=${requestId}`);
};

const consentClient = (request: { clientName: string; redirectUri: string }): ConsentClient => {
  const callbackOrigin = new URL(request.redirectUri).origin;
  return {
    clientName: request.clientName,
    callbackOrigin,
    returnUrl: CONNECTOR_ORIGINS.includes(callbackOrigin) ? callbackOrigin : null,
  };
};

const handleConsent = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const asserted = await assertedSigner(request, env);
  if (!asserted.ok) return htmlPage(env, url, 401, (links) => signInAgainPage(links, asserted.reason, url.href));
  if (request.method === "GET" && asserted.kind === "Person") {
    const asked = await pendingAuthorization(env.DB, url.searchParams.get("request") ?? "", Date.now());
    const tenantless = (await membershipsOfEmail(env.DB, asserted.email)).length === 0;
    if (asked?.firstParty === true && tenantless) {
      return htmlPage(env, url, 200, (links) => signUpPage(links, asserted.email));
    }
    if (tenantless && wantsHtml(request)) {
      return htmlPage(env, url, 403, (links) => noTenantPage(links, asserted.email));
    }
  }
  const memberships = await signerMemberships(asserted, url, env);
  if (memberships instanceof Response) return memberships;
  const [first, ...others] = memberships;
  const email = first.principal.email;
  const expired = async (requestId: string): Promise<Response> => {
    const known = await requestClient(env.DB, requestId);
    if (known === null) return htmlPage(env, url, 404, (links) => nothingToConnectPage(links, email, null));
    const client = consentClient(known);
    if (known.spent) return htmlPage(env, url, 200, (links) => alreadyApprovedPage(links, email, client));
    return htmlPage(env, url, 404, (links) => nothingToConnectPage(links, email, client));
  };
  if (request.method === "GET") {
    const requestId = url.searchParams.get("request") ?? "";
    const asked = await pendingAuthorization(env.DB, requestId, Date.now());
    if (asked === null) return expired(requestId);
    if (asked.firstParty && others.length === 0) {
      const code = await grantCode(env.DB, asked, callerOf(first), Date.now());
      if (code === null) return expired(requestId);
      return seeOther(redirectBack(asked.redirectUri, asked.state, url.origin, { code }));
    }
    const csrf = randomToken();
    const consent = {
      ...consentClient(asked),
      email,
      tenants: choicesOf(memberships),
      requestId: asked.requestId,
      csrf,
    };
    return withHeaders(
      htmlPage(env, url, 200, (links) => consentPage(links, consent), [consent.callbackOrigin]),
      { "set-cookie": `${CONSENT_CSRF_COOKIE}=${csrf}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Strict` },
    );
  }
  const form = new URLSearchParams(await request.text());
  const cookie = readCookie(request.headers.get("cookie"), CONSENT_CSRF_COOKIE);
  const csrf = form.get("csrf") ?? "";
  const requestId = form.get("request") ?? "";
  if (request.headers.get("origin") !== url.origin || cookie === null || !sameSecret(cookie, csrf)) {
    const known = await requestClient(env.DB, requestId);
    const client = known === null ? null : consentClient(known);
    return htmlPage(env, url, 403, (links) => consentRefusedPage(links, email, "CrossSite", client));
  }
  const asked = await pendingAuthorization(env.DB, requestId, Date.now());
  if (asked === null) return expired(requestId);
  const action = form.get("action");
  if (action === "deny") {
    await forgetAuthorization(env.DB, asked.requestId);
    return seeOther(
      redirectBack(asked.redirectUri, asked.state, url.origin, {
        error: "access_denied",
        error_description: "the sign-in was cancelled",
      }),
    );
  }
  if (action !== "approve")
    return htmlPage(env, url, 400, (links) => consentRefusedPage(links, email, "NoAction", consentClient(asked)));
  const caller = chosenCaller(memberships, form.get("tenant") ?? "");
  if (caller === null)
    return htmlPage(env, url, 403, (links) => consentRefusedPage(links, email, "NotYourTenant", consentClient(asked)));
  const code = await grantCode(env.DB, asked, caller, Date.now());
  if (code === null) return expired(requestId);
  return seeOther(redirectBack(asked.redirectUri, asked.state, url.origin, { code }));
};

const GRANT_SCHEMAS = {
  authorization_code: OAuthAuthorizationCodeRequestSchema,
  refresh_token: OAuthRefreshTokenRequestSchema,
} as const;

const isGrantType = (value: unknown): value is keyof typeof GRANT_SCHEMAS =>
  typeof value === "string" && Object.hasOwn(GRANT_SCHEMAS, value);

const resourcesOf = (resource: string | undefined): string[] =>
  resource === undefined || resource === "" ? [] : [resource];

const handleToken = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const params = await readParams(request);
  if (params.grant_type === undefined) return oauthError("invalid_request", "grant_type is missing");
  if (!isGrantType(params.grant_type)) {
    return oauthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
  }
  if (params.grant_type === "refresh_token") {
    const parsed = OAuthRefreshTokenRequestSchema.safeParse(params);
    if (!parsed.success) return oauthError("invalid_request", issues(parsed.error));
    const { refresh_token, client_id, resource } = parsed.data;
    const outcome = await refreshGrant(env.DB, refresh_token, client_id, url.origin, resourcesOf(resource), Date.now());
    return outcome.ok ? json(outcome.token) : oauthError(outcome.error, outcome.description);
  }
  const parsed = OAuthAuthorizationCodeRequestSchema.safeParse(params);
  if (!parsed.success) return oauthError("invalid_request", issues(parsed.error));
  const { code, code_verifier, client_id, redirect_uri, resource } = parsed.data;
  const outcome = await redeemCode(
    env.DB,
    {
      code,
      codeVerifier: code_verifier,
      clientId: client_id,
      redirectUri: redirect_uri,
      resources: resourcesOf(resource),
    },
    url.origin,
    Date.now(),
  );
  return outcome.ok ? json(outcome.token) : oauthError(outcome.error, outcome.description);
};

const handleRevoke = async (request: Request, env: Env): Promise<Response> => {
  const parsed = OAuthRevocationRequestSchema.safeParse(await readParams(request));
  if (!parsed.success) return oauthError("invalid_request", issues(parsed.error));
  const refused = await revokeToken(env.DB, parsed.data.token, parsed.data.client_id);
  return refused === null
    ? new Response(null, { status: 200, headers: { "cache-control": "no-store" } })
    : oauthError(refused.error, refused.description);
};

const wellKnown = (pathname: string): ((origin: string) => unknown) | null => {
  for (const [path, document] of [
    [PROTECTED_RESOURCE_PATH, protectedResourceMetadata],
    [AUTHORIZATION_SERVER_PATH, authorizationServerMetadata],
  ] as const) {
    if (pathname === path || pathname === `${path}/mcp`) return document;
  }
  return null;
};

const handleRecovery = async (request: Request, _url: URL, env: Env): Promise<Response> => {
  const caller = await deviceCaller(request, env);
  if (caller instanceof Response) return caller;
  const parsed = await parseBody(request, RecoveryRequestSchema, "ops.recovery");
  if (!parsed.ok) return parsed.response;
  if (parsed.value.tenantId !== caller.tenantId) {
    return problem(403, {
      code: "Forbidden",
      title: "Not your tenant",
      detail: `ops.recovery runs on the caller's own tenant, and ${parsed.value.tenantId} is not it`,
      fix: "Call POST /ops/recovery with your own tenant id",
    });
  }
  const refused = ownerRequired(caller, "ops.recovery");
  if (refused !== null) return refused;
  const tenant = env.TENANT.getByName(parsed.value.tenantId);
  switch (parsed.value.mode) {
    case "Preflight":
      return json(await tenant.recoveryPreflight(parsed.value.at));
    case "Run": {
      const outcome = await tenant.recoveryStart(parsed.value.at, parsed.value.fault);
      if (!outcome.ok) {
        return problem(409, {
          code: "Conflict",
          title: "The recovery run was refused",
          detail: outcome.refusal,
          fix: "Choose a time inside the tenant's point-in-time recovery window",
        });
      }
      return json({ started: outcome.started });
    }
    case "Status":
      return json({ status: await tenant.recoveryStatus() });
    case "RollForward":
      return json({ started: await tenant.recoveryRollForward(parsed.value.runId) });
    case "Read": {
      const outcome = await tenant.recoveryRead(parsed.value.at, parsed.value.runId, parsed.value.part);
      if (!outcome.ok) {
        return problem(409, {
          code: "Conflict",
          title: "The recovery export was not read",
          detail: outcome.refusal,
          fix: "Read the tenant's runs with mode Status, then ask for a listed part of a finished run",
        });
      }
      return json({ rows: outcome.rows });
    }
    case "RehearsalSeed":
      return json(await tenant.recoveryRehearsalSeed(parsed.value.rows));
    case "RehearsalDrop":
      await tenant.recoveryRehearsalDrop();
      return json({ dropped: true });
  }
};

type Route = (request: Request, url: URL, env: Env) => Promise<Response>;

const open =
  (route: Route): Route =>
  async (request, url, env) => {
    await guardAddress(env, request);
    return route(request, url, env);
  };

const ROUTES: Record<string, Route> = {
  "POST /ops/recovery": handleRecovery,
  [`POST ${SIGN_UP_PATH}`]: open(handleSignUp),
  "GET /v1/whoami": (request, _url, env) => handleWhoami(request, env),
  "GET /v1/whoami/tenants": handleListTenants,
  "POST /v1/device/code": open(handleDeviceStart),
  [`POST ${DEVICE_APPROVE_PATH}`]: open(handleDeviceApprove),
  [`POST ${DEVICE_DENY_PATH}`]: open(handleDeviceDeny),
  "GET /v1/devices": handleDevicesList,
  "GET /v1/oauth-grants": handleGrantsList,
  "POST /v1/tenant-config/plan": handleConfigPlan,
  "POST /v1/tenant-config/apply": handleConfigApply,
  "GET /v1/personas": handlePersonasList,
  "GET /v2/personas": handlePersonasListMetadata,
  "POST /v1/personas": handlePersonaCreate,
  "POST /v1/personas/file-uploads": handlePersonaFileUpload,
  "GET /v1/secret-sets": handleSecretSetsList,
  "POST /v1/secret-sets": handleSecretSetCreate,
  "GET /v1/harnesses": handleHarnessCatalog,
  "GET /v1/limits": handleLimitsRead,
  "PUT /v1/limits": handleLimitsSet,
  "GET /v1/deployment-limits": handleDeploymentLimitsRead,
  "PATCH /v1/deployment-limits": handleDeploymentLimitsSet,
  "GET /v1/session-lifecycle": handleSessionLifecycleRead,
  "PUT /v1/session-lifecycle": handleSessionLifecycleSet,
  "POST /v1/device/token": open((request, _url, env) => handleDeviceToken(request, env)),
  "POST /v1/enrolment-tokens": handleMint,
  "GET /v1/enrolment-tokens": handleListEnrolmentTokens,
  "POST /v1/hosts/enrol": open(handleEnrol),
  "GET /v1/hosts": handleListHosts,
  "GET /v1/hosts/usage": handleListHostUsage,
  "GET /v1/releases/current": open(handleCurrentRelease),
  "GET /v1/releases/rollout": open(handleReleaseRollout),
  "GET /v1/releases/install.sh": open(handleInstallScript),
  [`GET ${DEVICE_PAGE}`]: open(handleDevicePage),
  [`POST /mcp`]: (request, _url, env) => handleMcp(request, env),
  [`GET /mcp`]: (request, _url, env) => handleMcp(request, env),
  [`POST ${REGISTER_PATH}`]: open((request, _url, env) => handleRegister(request, env)),
  [`GET ${AUTHORIZE_PATH}`]: open(handleAuthorize),
  [`GET ${CONSENT_PATH}`]: open(handleConsent),
  [`POST ${CONSENT_PATH}`]: open(handleConsent),
  [`POST ${TOKEN_PATH}`]: open(handleToken),
  [`POST ${REVOKE_PATH}`]: open((request, _url, env) => handleRevoke(request, env)),
};

const routeRequest = async (request: Request, url: URL, env: Env): Promise<Response> => {
  if (request.method === "GET" && url.pathname === "/healthz") {
    await nameOpenCall(env, request);
    return json(HealthSchema.parse({ status: "Ok" }));
  }
  const document = wellKnown(url.pathname);
  if (request.method === "GET" && document !== null) {
    await nameOpenCall(env, request);
    return json(document(url.origin), 200, {
      "cache-control": "public, max-age=3600",
      "access-control-allow-origin": "*",
    });
  }
  const route = ROUTES[`${request.method} ${url.pathname}`];
  if (route) {
    nameCall(env, request);
    return route(request, url, env);
  }
  const resource =
    (await handleDeviceRevoke(request, url, env)) ??
    (await handleGrantRevoke(request, url, env)) ??
    (await handleRevokeEnrolmentToken(request, url, env)) ??
    (await handlePersonaPatch(request, url, env)) ??
    (await handlePersona(request, url, env)) ??
    (await handleSecretSetPatch(request, url, env)) ??
    (await handleSecretSet(request, url, env)) ??
    (await handleSecretMember(request, url, env));
  if (resource) return resource;
  const sessions =
    (await handleSessions(request, url, env, deviceCaller, !connectorTokens.has(request))) ??
    (await handleSubscriptions(request, url, env, deviceCaller)) ??
    (await handleSmartSubscriptions(request, url, env, deviceCaller)) ??
    (await handlePushSubscriptions(request, url, env, deviceCaller)) ??
    (await handleArbiters(request, url, env, deviceCaller)) ??
    (await handleRulings(request, url, env, deviceCaller)) ??
    (await handleTriggers(request, url, env, deviceCaller)) ??
    (await handleWebhooks(request, url, env, deviceCaller)) ??
    (await handleCrews(request, url, env, deviceCaller)) ??
    (await handleEvents(request, url, env, deviceCaller));
  if (sessions) return sessions;
  const prebuilds =
    (await handlePrebuilds(request, url, env, deviceCaller)) ??
    (await handlePrebuildTemplates(request, url, env, deviceCaller)) ??
    (await handlePrebuildConfigurations(request, url, env, deviceCaller));
  if (prebuilds) return prebuilds;
  const metrics = await handleMetrics(request, url, env, deviceCaller);
  if (metrics) return metrics;
  const claudeSetups = await handleClaudeSetups(request, url, env, deviceCaller);
  if (claudeSetups) return claudeSetups;
  const connections =
    (await handleConnectors(request, url, env, deviceCaller)) ??
    (await handleGitHubTokens(request, url, env)) ??
    (await handleConnections(request, url, env, deviceCaller)) ??
    (await handleOpenRouterAuthorizations(request, url, env, deviceCaller)) ??
    (await handleOpenRouterCallback(request, url, env)) ??
    (await handleMistralSignIns(request, url, env, deviceCaller));
  if (connections) return connections;
  const members = await handleMembers(request, url, env, {
    authenticate: deviceCaller,
    signedIn: assertedEmail,
    sameOrigin: sameOriginJson,
    signedOut: browserSignedOut,
  });
  if (members) return members;
  const webhook =
    (await handleGitHubConnection(request, url, env, deviceCaller)) ??
    (await handleGitHubPage(request, url, env, assertedEmail)) ??
    (await handleGitHubWebhook(request, url, env)) ??
    (await handleRecallWebhook(request, url, env));
  if (webhook) return webhook;
  const host = (await handleHostLabelsPatch(request, url, env)) ?? (await handleHost(request, url, env));
  if (host) return host;
  if (request.method === "GET") {
    const download = await handleReleaseDownload(request, url, env);
    if (download) return download;
  }
  await guardAddress(env, request);
  if (wantsHtml(request)) {
    return htmlPage(env, url, 404, (links) => noSuchPage(links, url.pathname));
  }
  return problem(404, {
    code: "NotFound",
    title: "No such route",
    detail: `No route for ${request.method} ${url.pathname}`,
    fix: "Call /healthz or an operation of the tumpel contract in typespec",
  });
};

const logged = (env: Env, answered: Response): Response => {
  const { call, tenantId, client, turnId } = senderOf(env);
  console.log(
    JSON.stringify({
      message: "RequestAnswered",
      call,
      status: answered.status,
      tenantId,
      clientKind: client?.kind,
      clientId: client === undefined ? undefined : idOf(client),
      turnId,
    }),
  );
  return answered;
};

const answer = async (request: Request, url: URL, env: Env): Promise<Response> => {
  if (url.hostname === env.ISSUER_HOSTNAME) return handleIssuerHost(request, url, env);
  if (request.method === "OPTIONS") return noContent();
  const bounded = await withinBodyBound(request, bodyBoundOf(request.method, url.pathname));
  if (!(bounded instanceof Response)) return routeRequest(bounded, url, env);
  refuseBody(env, bounded);
  await routeRequest(request, url, env);
  return bounded;
};

const statusClass = (status: number): "1xx" | "2xx" | "3xx" | "4xx" | "5xx" => {
  if (status < 200) return "1xx";
  if (status < 300) return "2xx";
  if (status < 400) return "3xx";
  if (status < 500) return "4xx";
  return "5xx";
};

const routeOf = (request: Request, url: URL, env: Env): string => {
  if (url.hostname === env.ISSUER_HOSTNAME) return "Unrouted";
  const key = `${request.method} ${url.pathname}`;
  return Object.hasOwn(ROUTES, key) ? key : "Unrouted";
};

const serve = async (request: Request, url: URL, env: Env): Promise<Response> => {
  const limited = tracked(env);
  const answered = await answer(request, url, limited).catch(requestFailed);
  const cors = url.hostname === env.ISSUER_HOSTNAME ? {} : corsHeaders(request, env);
  return logged(limited, withHeaders(answered, cors));
};

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const started = Date.now();
    let status: ReturnType<typeof statusClass> = "5xx";
    try {
      const response = await serve(request, url, env);
      status = statusClass(response.status);
      return response;
    } finally {
      const finished = Date.now();
      writeOperationalMetric(env, {
        index: CONTROL_PLANE_METRIC_INDEX,
        metric: "controlplane.request.duration",
        at: finished,
        value: Math.max(0, finished - started),
        dimensions: { route: routeOf(request, url, env), status },
      });
    }
  },
  async queue(batch, env): Promise<void> {
    if (batch.queue === env.SESSION_ARCHIVE_QUEUE) return deleteSnapshots(batch, env);
    await noticeRelease(
      env,
      batch.messages.map((message) => message.body),
      Date.now(),
    );
  },
} satisfies ExportedHandler<Env>;
