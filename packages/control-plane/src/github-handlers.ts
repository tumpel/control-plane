import {
  appBadOrganizationPage,
  appCreatedPage,
  appExistsPage,
  appGitHubRefusedPage,
  appNothingToCreatePage,
  appRequestRefusedPage,
  appSetupPage,
  gitHubConnectedPage,
  installationChoicePage,
  installationInUsePage,
  installationRequestedPage,
  installerUnconfirmedPage,
  installNothingToConnectPage,
  installRefusedPage,
  noGitHubAppPage,
  notTheInstallerPage,
  signInAgainPage,
} from "@tumpel/pages";
import {
  GitHubConnectionSchema,
  GitHubInstallationListQuerySchema,
  GitHubInstallationPageSchema,
  GitHubInstallationSchema,
  type GitHubInstallRefusalSchema,
  GitHubInstallStartSchema,
  GitHubIssueListQuerySchema,
  GitHubIssuePageSchema,
  GitHubIssueSchema,
  GitHubRepositoryListQuerySchema,
  GitHubRepositoryPageSchema,
  GitHubRepositorySchema,
  GitHubTokenPathSchema,
  GitHubTriggerEventSchema,
  ProblemSchema,
  type WhoamiSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import { TURN_TOKEN_PURPOSE, turnTokenRefused } from "./connector-oauth.ts";
import {
  AGENT_SCOPE,
  APP_CREATED_PATH,
  APP_INSTALLED_PATH,
  APP_SETUP_PATH,
  type AppKey,
  appManifest,
  authorizeUrl,
  botUserId,
  convertManifest,
  dashboardReturn,
  dispatchRelease,
  type Fetch,
  type GitHubAnswer,
  type GitHubInstallationRecord,
  githubRepository,
  installationSettings,
  installedBy,
  installUrl,
  listInstallationRepositories,
  listOpenIssues,
  manifestAction,
  mintInstallationToken,
  mintInstallationWideToken,
  notARepository,
  parseJson,
  RELEASE_TARGET,
  type RecordedInstaller,
  readInstallation,
  readState,
  repositoryUrl,
  STATE_KEY_PURPOSE,
  STATE_TTL_MS,
  signState,
  uncovered,
  verifyInstaller,
  verifyWebhookSignature,
  WEBHOOK_PATH,
} from "./github.ts";
import {
  GitHubInstallationChoiceQuerySchema,
  GitHubInstallationChoiceStateSchema,
  GitHubInstallationEventSchema,
  GitHubInstallerIdentityCallbackSchema,
  GitHubInstallerIdentityStateSchema,
  GitHubInstallStateSchema,
  GitHubManifestCallbackSchema,
  GitHubManifestStateSchema,
  GitHubMergedCandidateSchema,
  GitHubMergedPullRequestSchema,
  GitHubPushSchema,
  GitHubReleaseCandidateSchema,
  GitHubReleaseRunSchema,
  GitHubSetupActionSchema,
  GitHubSetupCallbackSchema,
  GitHubTriggerDeliverySchema,
} from "./github-schemas.ts";
import {
  appKey,
  installationOn,
  installationsOf,
  linkInstallation,
  oauthClient,
  recordedInstaller,
  recordInstaller,
  refreshInstallation,
  type StoredInstallation,
  setInstallationStatus,
  storeApp,
  storedApp,
  tenantOfInstallation,
  unlinkInstallation,
  unlinkTenantInstallation,
  webhookSecret,
} from "./github-store.ts";
import { fetchGitHubToken } from "./github-tokens.ts";
import { json, problem, seeOther } from "./http";
import { type Caller, membershipsOfEmail, whoamiOf } from "./identity";
import type { Env } from "./index";
import { keyStoreOf } from "./key-store.ts";
import { ownerRequired } from "./members";
import { htmlPage } from "./pages";
import {
  CURSOR_ISSUE,
  cursorOf,
  cursorPosition,
  keysOf,
  listedPage,
  listQuery,
  orderedBy,
  PAGE_LIMIT,
  type Position,
  pagedQuery,
  textMatches,
} from "./paging.ts";
import { tenantApi } from "./tenant-api.ts";
import { fireTriggers } from "./triggers.ts";

export type PersonCheck = { ok: true; email: string } | { ok: false; reason: string };
export type SignedInPerson = (request: Request, env: Env) => Promise<PersonCheck>;
export type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;

const TURN_TOKEN_PATH = /^\/v1\/turns\/([^/]+)\/github-tokens\/([^/]+)$/;
const START_PATH = "/v1/github-connection/start";
const CONNECTION_PATH = "/v1/github-connection";
const INSTALLATIONS_PATH = "/v1/github-connection/installations";
const INSTALLATION_PATH = /^\/v1\/github-connection\/installations\/([^/]+)$/;
const REPOSITORIES_PATH = "/v1/github-connection/repositories";
const ISSUES_PATH = /^\/v1\/github-connection\/repositories\/([^/]+)\/([^/]+)\/issues$/;
const fetcher: Fetch = (url, init) => fetch(url, init);
const stateKey = (env: Env): Promise<CryptoKey> => keyStoreOf(env).signingKey(STATE_KEY_PURPOSE);
const expiry = (now: number): string => new Date(now + STATE_TTL_MS).toISOString();
const issues = (error: z.ZodError): string =>
  error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");

export const appMissing = (origin: string): Response =>
  problem(409, {
    code: "GitHubAppMissing",
    title: "No GitHub App",
    detail: "this stage has no GitHub App yet",
    fix: `Create it once in a browser at ${origin}${APP_SETUP_PATH}`,
  });

const handleConnection = async (caller: Caller, url: URL, env: Env): Promise<Response> => {
  const app = await storedApp(env.DB);
  if (app === null) {
    return json(
      GitHubConnectionSchema.parse({
        tenantId: caller.tenantId,
        app: { state: "AppMissing", setupUrl: `${url.origin}${APP_SETUP_PATH}` },
      }),
    );
  }
  return json(GitHubConnectionSchema.parse({ tenantId: caller.tenantId, app: { state: "Ready", appSlug: app.slug } }));
};

const installationUnreadable = (installationId: number, detail: string): Response =>
  problem(503, {
    code: "GitHubInstallationUnreadable",
    title: "GitHub did not answer for an installation",
    detail: `${detail}; the control plane reads the account type of installation ${installationId} once`,
    fix: `List the installations again in a moment. If GitHub answers 404, the App was uninstalled there: disconnect installation ${installationId} and add the account again. See https://www.githubstatus.com if GitHub keeps failing`,
  });

type Typed = { ok: true; installation: z.infer<typeof GitHubInstallationSchema> } | { ok: false; response: Response };

const typed = async (env: Env, app: AppKey, installation: StoredInstallation): Promise<Typed> => {
  if (installation.accountType !== null) {
    return { ok: true, installation: GitHubInstallationSchema.parse(installation) };
  }
  const read = await readInstallation(fetcher, env.GITHUB_API_ORIGIN, app, installation.installationId, Date.now());
  if (!read.ok) return { ok: false, response: installationUnreadable(installation.installationId, read.detail) };
  await refreshInstallation(env.DB, read.value, Date.now());
  return {
    ok: true,
    installation: GitHubInstallationSchema.parse({
      ...installation,
      accountLogin: read.value.account.login,
      accountType: read.value.account.type,
    }),
  };
};

const typedInstallations = async (
  caller: Caller,
  url: URL,
  env: Env,
): Promise<
  { ok: true; installations: z.infer<typeof GitHubInstallationSchema>[] } | { ok: false; response: Response }
> => {
  const installations = await installationsOf(env.DB, caller.tenantId);
  if (installations.every((installation) => installation.accountType !== null)) {
    return {
      ok: true,
      installations: installations.map((installation) => GitHubInstallationSchema.parse(installation)),
    };
  }
  const app = await appKey(env.DB, keyStoreOf(env));
  if (app === null) return { ok: false, response: appMissing(url.origin) };
  const answers = await Promise.all(installations.map((installation) => typed(env, app, installation)));
  const refused = answers.find((answer) => !answer.ok);
  if (refused !== undefined && !refused.ok) return refused;
  return { ok: true, installations: answers.flatMap((answer) => (answer.ok ? [answer.installation] : [])) };
};

const handleList = async (caller: Caller, url: URL, env: Env): Promise<Response> => {
  const query = listQuery(
    url,
    pagedQuery(GitHubInstallationListQuerySchema, "CreatedDescending"),
    "githubConnection.listInstallations",
  );
  if (!query.ok) return query.response;
  const read = await typedInstallations(caller, url, env);
  if (!read.ok) return read.response;
  const { search, status, accountType } = query.value;
  const installations = read.installations.filter(
    (installation) =>
      (status === undefined || installation.status === status) &&
      (accountType === undefined || installation.accountType === accountType) &&
      textMatches(search, installation.accountLogin),
  );
  const page = listedPage(installations, query.value, "CreatedDescending", (installation, order) => ({
    id: String(installation.installationId),
    key: installation[orderedBy(order, { Created: "createdAt", Updated: "updatedAt", AccountLogin: "accountLogin" })],
  }));
  return json(GitHubInstallationPageSchema.parse(page));
};

const returnRefused = (operation: string, detail: string, env: Env): Response =>
  problem(400, {
    code: "InvalidRequest",
    title: "Return URL refused",
    detail: `${operation} refused the return URL: ${detail}`,
    fix: `Leave returnUrl out, or name a page on ${env.DASHBOARD_ORIGIN || "the dashboard"}`,
  });

const GITHUB_ID = /^[1-9][0-9]{0,15}$/;

const handleStart = async (caller: Caller, url: URL, env: Env): Promise<Response> => {
  const refused = ownerRequired(caller, "gitHubConnections.start");
  if (refused) return refused;
  const back = dashboardReturn(url.searchParams.get("returnUrl"), env.DASHBOARD_ORIGIN);
  if (!back.ok) return returnRefused("gitHubConnections.start", back.detail, env);
  const account = url.searchParams.get("gitHubAccountId");
  if (account !== null && !GITHUB_ID.test(account)) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Not a GitHub account id",
      detail: `gitHubAccountId ${account} is not a GitHub account id, which is a positive whole number`,
      fix: "Pass the id of a GitHub account or organization, or leave gitHubAccountId out to pick the account on GitHub's install page",
    });
  }
  const app = await storedApp(env.DB);
  if (app === null) return appMissing(url.origin);
  const expiresAt = expiry(Date.now());
  const gitHubAccountId = account === null ? null : Number(account);
  const { principal } = await whoamiOf(env.DB, caller);
  const state = await signState(await stateKey(env), {
    purpose: "Installation",
    tenantId: caller.tenantId,
    email: principal.email,
    expiresAt,
    ...(back.returnUrl === undefined ? {} : { returnUrl: back.returnUrl }),
    ...(gitHubAccountId === null ? {} : { gitHubAccountId }),
  });
  return json(GitHubInstallStartSchema.parse({ installUrl: installUrl(app.slug, state, gitHubAccountId), expiresAt }));
};

const noInstallation = (installationId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such installation",
    detail: `your tenant holds no GitHub App installation ${installationId}`,
    fix: "List your GitHub installations and pass one of their installationIds",
  });

const handleDelete = async (caller: Caller, env: Env, installationText: string): Promise<Response> => {
  const refused = ownerRequired(caller, "gitHubConnections.delete");
  if (refused) return refused;
  if (!/^[1-9][0-9]{0,15}$/.test(installationText)) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Not an installation id",
      detail: `${installationText} is not a GitHub installation id, which is a positive whole number`,
      fix: "List your GitHub installations and pass one of their installationIds",
    });
  }
  if (!(await unlinkTenantInstallation(env.DB, caller.tenantId, Number(installationText)))) {
    return noInstallation(installationText);
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
};

const notConnected = (): Response =>
  problem(409, {
    code: "GitHubNotConnected",
    title: "GitHub not connected",
    detail: "GitHub is not connected, so no repository is covered",
    fix: "Connect GitHub first",
  });

const unreadable = (detail: string): Response =>
  problem(409, {
    code: "RepositoryUnreadable",
    title: "GitHub refused the listing",
    detail,
    fix: "Check the repositories the installation covers on GitHub, then list again; see https://www.githubstatus.com if GitHub keeps failing",
  });

type Access = { ok: true; app: AppKey; installations: StoredInstallation[] } | { ok: false; response: Response };

const installationAccess = async (caller: Caller, url: URL, env: Env): Promise<Access> => {
  const app = await appKey(env.DB, keyStoreOf(env));
  if (app === null) return { ok: false, response: appMissing(url.origin) };
  const installations = await installationsOf(env.DB, caller.tenantId);
  if (installations.length === 0) return { ok: false, response: notConnected() };
  return { ok: true, app, installations };
};

const repositoriesOf = async (
  app: AppKey,
  env: Env,
  installation: StoredInstallation,
): Promise<GitHubAnswer<z.infer<typeof GitHubRepositorySchema>[]>> => {
  const token = await mintInstallationWideToken(
    fetcher,
    env.GITHUB_API_ORIGIN,
    app,
    installation.installationId,
    Date.now(),
    { kind: "Exact", permissions: { metadata: "read" } },
  );
  if (!token.ok) return { ...token, detail: `${token.detail}, for the installation on ${installation.accountLogin}` };
  return listInstallationRepositories(fetcher, env.GITHUB_API_ORIGIN, token.value.token);
};

const handleRepositories = async (caller: Caller, url: URL, env: Env): Promise<Response> => {
  const query = listQuery(
    url,
    pagedQuery(GitHubRepositoryListQuerySchema, "NameAscending", (position) => keysOf(position.key).length === 2),
    "githubConnection.listRepositories",
    { flags: ["private"] },
  );
  if (!query.ok) return query.response;
  const access = await installationAccess(caller, url, env);
  if (!access.ok) return access.response;
  const active = access.installations.filter((installation) => installation.status === "Active");
  const answers = await Promise.all(active.map((installation) => repositoriesOf(access.app, env, installation)));
  const refused = answers.find((answer) => !answer.ok);
  if (refused !== undefined && !refused.ok) return unreadable(refused.detail);
  const { search, owner, private: hidden } = query.value;
  const repositories = answers
    .flatMap((answer) => (answer.ok ? answer.value : []))
    .map((repository) => GitHubRepositorySchema.parse(repository))
    .filter(
      (repository) =>
        (owner === undefined || repository.owner.toLowerCase() === owner.toLowerCase()) &&
        (hidden === undefined || repository.private === hidden) &&
        textMatches(search, `${repository.owner}/${repository.name}`),
    );
  const page = listedPage(repositories, query.value, "NameAscending", (repository) => ({
    id: `${repository.owner}/${repository.name}`,
    key: [repository.owner, repository.name],
  }));
  return json(GitHubRepositoryPageSchema.parse(page));
};

const ISSUE_OFFSET = "offset";

const issueOffsetOf = (position: Position): number | null =>
  position.id === ISSUE_OFFSET &&
  typeof position.key === "number" &&
  Number.isSafeInteger(position.key) &&
  position.key > 0
    ? position.key
    : null;

const IssueListQuerySchema = GitHubIssueListQuerySchema.strict().transform((query, ctx) => {
  const position = query.after === undefined ? null : cursorPosition(query.after, query.order ?? "UpdatedDescending");
  const offset = position === null ? null : issueOffsetOf(position);
  if (query.after === undefined) return { ...query, offset: 0 };
  if (offset !== null) return { ...query, offset };
  ctx.issues.push({ code: "custom", input: query.after, ...CURSOR_ISSUE });
  return z.NEVER;
});

const handleIssues = async (caller: Caller, url: URL, env: Env, owner: string, name: string): Promise<Response> => {
  const query = listQuery(url, IssueListQuerySchema, "githubConnection.listIssues", {
    lists: ["label"],
  });
  if (!query.ok) return query.response;
  const target = githubRepository(`${owner}/${name}`);
  if (target === null) {
    return problem(404, {
      ...notARepository(`${owner}/${name}`),
      code: "NotFound",
      title: "No such repository",
      fix: "List your GitHub repositories and pass an owner and name from it",
    });
  }
  const app = await appKey(env.DB, keyStoreOf(env));
  if (app === null) return appMissing(url.origin);
  const installation = await installationOn(env.DB, caller.tenantId, target.owner);
  const minted =
    installation === null
      ? uncovered(
          (await installationsOf(env.DB, caller.tenantId)).map(({ accountLogin }) => accountLogin),
          target,
        )
      : await mintInstallationToken(fetcher, env.GITHUB_API_ORIGIN, app, installation, target, Date.now(), {
          kind: "Exact",
          permissions: { issues: "read" },
        });
  if (minted.kind === "NoToken") return notConnected();
  if (minted.kind !== "Minted") return unreadable(minted.detail);
  const { search, label = [], order = "UpdatedDescending", limit = PAGE_LIMIT, offset } = query.value;
  const read = await listOpenIssues(fetcher, env.GITHUB_API_ORIGIN, minted.token, target, {
    sort: order.startsWith("Number") ? "created" : "updated",
    direction: order.endsWith("Ascending") ? "asc" : "desc",
    labels: label,
    search,
    offset,
    limit,
  });
  if (!read.ok) return unreadable(read.detail);
  const { issues, nextOffset } = read.value;
  return json(
    GitHubIssuePageSchema.parse({
      items: issues.map((issue) => GitHubIssueSchema.parse(issue)),
      nextCursor: nextOffset === null ? null : cursorOf(order, { id: ISSUE_OFFSET, key: nextOffset }),
    }),
  );
};

export const handleGitHubConnection = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const starting = url.pathname === START_PATH && request.method === "POST";
  const reading = url.pathname === CONNECTION_PATH && request.method === "GET";
  const deleting = request.method === "DELETE" ? INSTALLATION_PATH.exec(url.pathname) : null;
  const getting = request.method === "GET";
  const listing = getting && url.pathname === INSTALLATIONS_PATH;
  const repositories = getting && url.pathname === REPOSITORIES_PATH;
  const issuesOf = getting ? ISSUES_PATH.exec(url.pathname) : null;
  const known = starting || reading || listing || repositories;
  if (!known && deleting === null && issuesOf === null) return null;
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (deleting !== null) return handleDelete(caller, env, decodeURIComponent(deleting[1] ?? ""));
  if (listing) return handleList(caller, url, env);
  if (repositories) return handleRepositories(caller, url, env);
  if (issuesOf !== null) {
    return handleIssues(caller, url, env, decodeURIComponent(issuesOf[1] ?? ""), decodeURIComponent(issuesOf[2] ?? ""));
  }
  return starting ? handleStart(caller, url, env) : handleConnection(caller, url, env);
};

const appExists = (env: Env, url: URL, email: string, slug: string, htmlUrl: string): Response =>
  htmlPage(env, url, 409, (links) => appExistsPage(links, email, slug, htmlUrl));

const handleSetupPage = async (url: URL, env: Env, email: string): Promise<Response> => {
  const app = await storedApp(env.DB);
  if (app !== null) return appExists(env, url, email, app.slug, app.htmlUrl);
  const organization = url.searchParams.get("organization") ?? "";
  if (organization !== "" && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(organization)) {
    return htmlPage(env, url, 400, (links) => appBadOrganizationPage(links, email, organization));
  }
  const state = await signState(await stateKey(env), {
    purpose: "AppManifest",
    email,
    expiresAt: expiry(Date.now()),
  });
  const form = { manifest: appManifest(url.origin), action: manifestAction(organization, state), organization };
  return htmlPage(env, url, 200, (links) => appSetupPage(links, email, form));
};

const handleCreated = async (url: URL, env: Env, email: string): Promise<Response> => {
  const query = GitHubManifestCallbackSchema.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success) return htmlPage(env, url, 400, (links) => appNothingToCreatePage(links, email));
  const state = await readState(await stateKey(env), query.data.state, GitHubManifestStateSchema, Date.now());
  if (!state.ok) return htmlPage(env, url, 403, (links) => appRequestRefusedPage(links, email, `${state.reason}.`));
  if (state.claims.email !== email) {
    const detail = `The App setup was started by ${state.claims.email}, and you are signed in as ${email}.`;
    return htmlPage(env, url, 403, (links) => appRequestRefusedPage(links, email, detail));
  }
  const existing = await storedApp(env.DB);
  if (existing !== null) return appExists(env, url, email, existing.slug, existing.htmlUrl);
  const converted = await convertManifest(fetcher, env.GITHUB_API_ORIGIN, query.data.code);
  if (!converted.ok) return htmlPage(env, url, 502, (links) => appGitHubRefusedPage(links, email, converted.detail));
  const bot = await botUserId(fetcher, env.GITHUB_API_ORIGIN, converted.value.slug, null);
  const stored = await storeApp(env.DB, keyStoreOf(env), converted.value, bot.ok ? bot.value : null, Date.now());
  if (stored.kind === "Exists") return appExists(env, url, email, stored.app.slug, stored.app.htmlUrl);
  return htmlPage(env, url, 200, (links) => appCreatedPage(links, email, stored.app.slug, stored.app.htmlUrl));
};

const refuseInstall = (
  env: Env,
  url: URL,
  email: string,
  tenantId: string | null,
  status: number,
  title: string,
  text: string,
): Response => htmlPage(env, url, status, (links) => installRefusedPage(links, email, tenantId, title, text));

const ownedTenants = async (env: Env, email: string): Promise<z.infer<typeof WhoamiSchema>[]> =>
  (await membershipsOfEmail(env.DB, email)).filter((membership) => membership.principal.role === "Owner");

const ownsTenant = async (env: Env, email: string, tenantId: string): Promise<boolean> =>
  (await ownedTenants(env, email)).some(({ tenant }) => tenant.tenantId === tenantId);

type Refusal = { reason: z.infer<typeof GitHubInstallRefusalSchema>; detail: string };

const otherTenantRefusal = (record: GitHubInstallationRecord): Refusal => ({
  reason: "OtherTenant",
  detail: `another Tumpel tenant holds installation ${record.id} on ${record.account.login}; disconnect it there, then add the account again`,
});

const unavailablePage = (
  env: Env,
  url: URL,
  email: string,
  tenantId: string | null,
  installation: { id: number; login: string },
  refusal: Refusal,
): Response => {
  if (refusal.reason === "OtherTenant") {
    return htmlPage(env, url, 409, (links) =>
      installationInUsePage(links, email, tenantId, installation.login, installationSettings(installation.id)),
    );
  }
  if (refusal.reason === "NotInstaller") {
    return htmlPage(env, url, 403, (links) => notTheInstallerPage(links, email, tenantId, refusal.detail));
  }
  return refuseInstall(
    env,
    url,
    email,
    tenantId,
    409,
    "GitHub has not named the installer yet",
    `${refusal.detail}. GitHub sends that notice when the App is installed, sometimes a moment after you return here. An installation made before this control plane recorded installers has no such notice: uninstall the App on GitHub and install it again.`,
  );
};

const linked = async (
  env: Env,
  url: URL,
  email: string,
  tenantId: string,
  record: GitHubInstallationRecord,
): Promise<Response> => {
  const outcome = await linkInstallation(env.DB, tenantId, record, Date.now());
  if (outcome.kind === "OtherTenant")
    return unavailablePage(env, url, email, tenantId, refusedOn(record), otherTenantRefusal(record));
  const installation = {
    tenantId: outcome.installation.tenantId,
    accountLogin: outcome.installation.accountLogin,
    settingsUrl: installationSettings(record.id),
  };
  return htmlPage(env, url, 200, (links) => gitHubConnectedPage(links, email, installation));
};

const confirmInstallation = async (
  env: Env,
  url: URL,
  email: string,
  record: GitHubInstallationRecord,
): Promise<Response> => {
  const tenants = await ownedTenants(env, email);
  if (tenants.length === 0) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      403,
      "No tenant to connect",
      `${email} owns no tenant, and only an Owner connects GitHub. Ask an Owner of your tenant to connect ${record.account.login}.`,
    );
  }
  const choice = await signState(await stateKey(env), {
    purpose: "InstallationChoice",
    email,
    installation: record,
    expiresAt: expiry(Date.now()),
  });
  const request = {
    email,
    accountLogin: record.account.login,
    action: APP_INSTALLED_PATH,
    choice,
    tenants: tenants.map(({ tenant }) => ({ tenantId: tenant.tenantId, name: tenant.name })),
  };
  return htmlPage(env, url, 200, (links) => installationChoicePage(links, request));
};

const choiceOf = async (request: Request): Promise<Record<string, string>> => {
  const form = await request.formData().catch(() => new FormData());
  const fields: Record<string, string> = {};
  for (const [name, value] of form) if (typeof value === "string") fields[name] = value;
  return fields;
};

const handleChoice = async (request: Request, env: Env, url: URL, email: string): Promise<Response> => {
  const origin = request.headers.get("origin");
  if (origin !== url.origin) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      403,
      "Request refused",
      `The confirmation came from ${origin ?? "a page that sent no origin"}, and only this control plane's own confirmation page connects an installation.`,
    );
  }
  const picked = GitHubInstallationChoiceQuerySchema.safeParse(await choiceOf(request));
  if (!picked.success) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      400,
      "Nothing to connect",
      "The confirmation names no installation and tenant.",
    );
  }
  const state = await readState(
    await stateKey(env),
    picked.data.choice,
    GitHubInstallationChoiceStateSchema,
    Date.now(),
  );
  if (!state.ok)
    return refuseInstall(
      env,
      url,
      email,
      null,
      403,
      "Request refused",
      `The confirmation is no longer valid: ${state.reason}.`,
    );
  if (state.claims.email !== email) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      403,
      "Request refused",
      `The installation was confirmed for ${state.claims.email}, and you are signed in as ${email}.`,
    );
  }
  if (!(await ownsTenant(env, email, picked.data.tenant))) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      403,
      "Request refused",
      `${email} is no Owner of tenant ${picked.data.tenant}.`,
    );
  }
  return linked(env, url, email, picked.data.tenant, state.claims.installation);
};

type StartedBy = { ok: true; tenantId: string; returnUrl: string | undefined } | { ok: false; response: Response };

const ownerRefusal = async (
  env: Env,
  url: URL,
  email: string,
  claims: { tenantId: string; email: string },
  started: string,
): Promise<Response | null> => {
  if (claims.email !== email) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      403,
      "Request refused",
      `${started} was started by ${claims.email}, and you are signed in as ${email}. Each person connects GitHub from their own Tumpel session.`,
    );
  }
  if (!(await ownsTenant(env, email, claims.tenantId))) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      403,
      "Request refused",
      `${email} is no longer an Owner of tenant ${claims.tenantId}, and only an Owner connects GitHub.`,
    );
  }
  return null;
};

const startedBy = async (env: Env, url: URL, email: string, stateText: string): Promise<StartedBy> => {
  const state = await readState(await stateKey(env), stateText, GitHubInstallStateSchema, Date.now());
  if (!state.ok) {
    return {
      ok: false,
      response: refuseInstall(
        env,
        url,
        email,
        null,
        403,
        "Request refused",
        `The link from Tumpel is no longer valid: ${state.reason}.`,
      ),
    };
  }
  const refused = await ownerRefusal(env, url, email, state.claims, "This installation");
  if (refused !== null) return { ok: false, response: refused };
  return { ok: true, tenantId: state.claims.tenantId, returnUrl: state.claims.returnUrl };
};

type Verified =
  | { kind: "Installer"; installation: GitHubInstallationRecord }
  | { kind: "AppMissing" }
  | { kind: "Failed"; detail: string }
  | { kind: "Refused"; installation: { id: number; login: string }; refusal: Refusal };

const refusedOn = (record: GitHubInstallationRecord): { id: number; login: string } => ({
  id: record.id,
  login: record.account.login,
});

const verifiedInstaller = async (env: Env, code: string, installationId: number): Promise<Verified> => {
  const client = await oauthClient(env.DB, keyStoreOf(env));
  if (client === null) return { kind: "AppMissing" };
  const access = await verifyInstaller(
    fetcher,
    { api: env.GITHUB_API_ORIGIN, web: env.GITHUB_WEB_ORIGIN },
    client,
    code,
    installationId,
  );
  if (access.kind === "Failed") return { kind: "Failed", detail: access.detail };
  if (access.kind === "NotInstaller") {
    return {
      kind: "Refused",
      installation: { id: installationId, login: `installation ${installationId}` },
      refusal: { reason: "NotInstaller", detail: access.detail },
    };
  }
  const { user, installation } = access;
  const recorded: RecordedInstaller =
    installation.account.type === "User" ? { kind: "Unrecorded" } : await recordedInstaller(env.DB, installation.id);
  const installer = installedBy(user, installation, recorded);
  if (installer.kind !== "Installer") {
    return {
      kind: "Refused",
      installation: refusedOn(installation),
      refusal: { reason: installer.kind, detail: installer.detail },
    };
  }
  return { kind: "Installer", installation: installer.installation };
};

const unverifiedPage = (
  env: Env,
  url: URL,
  email: string,
  tenantId: string | null,
  verified: Exclude<Verified, { kind: "Installer" }>,
): Response => {
  if (verified.kind === "AppMissing")
    return htmlPage(env, url, 409, (links) => noGitHubAppPage(links, email, tenantId));
  if (verified.kind === "Failed") {
    return htmlPage(env, url, 502, (links) => installerUnconfirmedPage(links, email, tenantId, verified.detail));
  }
  return unavailablePage(env, url, email, tenantId, verified.installation, verified.refusal);
};

const RETURN_PARAMETERS = ["from", "refused", "account", "failed"];

const backTo = (returnUrl: string, outcome: Record<string, string>): Response => {
  const target = new URL(returnUrl);
  for (const name of RETURN_PARAMETERS) target.searchParams.delete(name);
  target.searchParams.set("from", "github");
  for (const [name, value] of Object.entries(outcome)) target.searchParams.set(name, value);
  return seeOther(target.href);
};

const installReturn = async (
  env: Env,
  url: URL,
  email: string,
  started: { tenantId: string; returnUrl: string | undefined },
  code: string,
  installationId: number,
): Promise<Response> => {
  const { tenantId, returnUrl } = started;
  const verified = await verifiedInstaller(env, code, installationId);
  if (verified.kind !== "Installer") {
    if (returnUrl === undefined || verified.kind === "AppMissing")
      return unverifiedPage(env, url, email, tenantId, verified);
    if (verified.kind === "Failed") return backTo(returnUrl, { failed: verified.detail });
    return backTo(returnUrl, { refused: verified.refusal.reason, account: verified.installation.login });
  }
  const { installation } = verified;
  const linking = await linkInstallation(env.DB, tenantId, installation, Date.now());
  if (linking.kind === "OtherTenant") {
    if (returnUrl !== undefined) {
      return backTo(returnUrl, { refused: "OtherTenant", account: installation.account.login });
    }
    return unavailablePage(env, url, email, tenantId, refusedOn(installation), otherTenantRefusal(installation));
  }
  if (returnUrl !== undefined) return backTo(returnUrl, {});
  const connected = {
    tenantId,
    accountLogin: installation.account.login,
    settingsUrl: installationSettings(installation.id),
  };
  return htmlPage(env, url, 200, (links) => gitHubConnectedPage(links, email, connected));
};

const askInstallerIdentity = async (env: Env, url: URL, email: string, installationId: number): Promise<Response> => {
  const client = await oauthClient(env.DB, keyStoreOf(env));
  if (client === null) return htmlPage(env, url, 409, (links) => noGitHubAppPage(links, email, null));
  const state = await signState(await stateKey(env), {
    purpose: "InstallerIdentity",
    email,
    installationId,
    expiresAt: expiry(Date.now()),
  });
  return seeOther(authorizeUrl(env.GITHUB_WEB_ORIGIN, client.clientId, `${url.origin}${APP_INSTALLED_PATH}`, state));
};

const handleInstallerIdentity = async (env: Env, url: URL, email: string): Promise<Response> => {
  const callback = GitHubInstallerIdentityCallbackSchema.safeParse(Object.fromEntries(url.searchParams));
  if (!callback.success) return htmlPage(env, url, 400, (links) => installNothingToConnectPage(links, email));
  const state = await readState(
    await stateKey(env),
    callback.data.state,
    GitHubInstallerIdentityStateSchema,
    Date.now(),
  );
  if (!state.ok) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      403,
      "Request refused",
      `The GitHub sign-in for this installation is no longer valid: ${state.reason}.`,
    );
  }
  if (state.claims.email !== email) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      403,
      "Request refused",
      `The GitHub sign-in for this installation was started by ${state.claims.email}, and you are signed in as ${email}. Each person connects GitHub from their own Tumpel session.`,
    );
  }
  const verified = await verifiedInstaller(env, callback.data.code, state.claims.installationId);
  if (verified.kind !== "Installer") return unverifiedPage(env, url, email, null, verified);
  return confirmInstallation(env, url, email, verified.installation);
};

const handleInstalled = async (env: Env, url: URL, email: string): Promise<Response> => {
  if (!url.searchParams.has("setup_action")) return handleInstallerIdentity(env, url, email);
  const query = Object.fromEntries(url.searchParams);
  const action = GitHubSetupActionSchema.safeParse(query);
  if (!action.success) {
    return htmlPage(env, url, 400, (links) => installNothingToConnectPage(links, email));
  }
  if (action.data.setup_action === "request") {
    const requested =
      action.data.state === undefined
        ? null
        : await readState(await stateKey(env), action.data.state, GitHubInstallStateSchema, Date.now());
    if (requested?.ok === true && requested.claims.returnUrl !== undefined)
      return backTo(requested.claims.returnUrl, {});
    const tenantId = requested?.ok === true ? requested.claims.tenantId : null;
    return htmlPage(env, url, 202, (links) => installationRequestedPage(links, email, tenantId));
  }
  const callback = GitHubSetupCallbackSchema.safeParse(query);
  if (!callback.success) {
    return refuseInstall(
      env,
      url,
      email,
      null,
      400,
      "Nothing to connect",
      "GitHub sent the installer back without an installation and a sign-in code. The App must request user authorization during installation; the stage operator turns that on in the App's settings on GitHub.",
    );
  }
  const { code, installation_id: installationText, state: stateText } = callback.data;
  const installationId = Number(installationText);
  if (stateText === undefined) return askInstallerIdentity(env, url, email, installationId);
  const started = await startedBy(env, url, email, stateText);
  if (!started.ok) return started.response;
  return installReturn(env, url, email, started, code, installationId);
};

export const handleGitHubPage = async (
  request: Request,
  url: URL,
  env: Env,
  signedIn: SignedInPerson,
): Promise<Response | null> => {
  const pages = [APP_SETUP_PATH, APP_CREATED_PATH, APP_INSTALLED_PATH];
  const confirming = request.method === "POST" && url.pathname === APP_INSTALLED_PATH;
  if (!confirming && (request.method !== "GET" || !pages.includes(url.pathname))) return null;
  const person = await signedIn(request, env);
  if (!person.ok) {
    return htmlPage(env, url, 401, (links) =>
      signInAgainPage(links, person.reason, confirming ? `${links.dashboard}/connections` : url.href),
    );
  }
  if (confirming) return handleChoice(request, env, url, person.email);
  if (url.pathname === APP_SETUP_PATH) return handleSetupPage(url, env, person.email);
  if (url.pathname === APP_CREATED_PATH) return handleCreated(url, env, person.email);
  return handleInstalled(env, url, person.email);
};

const BRANCH_REF = "refs/heads/";

const pushed = async (
  env: Env,
  tenantId: string,
  repository: string,
  deliveryId: string,
  payload: unknown,
  noContent: Response,
): Promise<Response> => {
  const push = GitHubPushSchema.safeParse(payload);
  if (!push.success) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Not a push event",
      detail: `the push delivery does not parse: ${issues(push.error)}`,
      fix: "Send push events as GitHub does, with the pushed ref",
    });
  }
  const target = githubRepository(repository);
  if (target === null || !push.data.ref.startsWith(BRANCH_REF)) return noContent;
  await tenantApi(env.TENANT, tenantId).call("prebuildPushed", {
    tenantId,
    repository: repositoryUrl(target),
    branch: push.data.ref.slice(BRANCH_REF.length),
    deliveryId,
    now: Date.now(),
  });
  return noContent;
};

const handleTriggerEvent = async (
  env: Env,
  event: string,
  deliveryId: string | null,
  body: ArrayBuffer,
  noContent: Response,
): Promise<Response> => {
  const payload = parseJson(new TextDecoder().decode(body));
  const delivery = GitHubTriggerDeliverySchema.safeParse(payload);
  if (!delivery.success || deliveryId === null) {
    return problem(400, {
      code: "InvalidRequest",
      title: `Not a ${event} event`,
      detail: delivery.success
        ? "the delivery carries no X-GitHub-Delivery header"
        : `the ${event} delivery does not parse: ${issues(delivery.error)}`,
      fix: `Send ${event} events as GitHub does, with an X-GitHub-Delivery header, an installation and a repository`,
    });
  }
  const tenantId = await tenantOfInstallation(env.DB, delivery.data.installation.id);
  if (tenantId === null) return noContent;
  const repository = delivery.data.repository.html_url;
  await fireTriggers(env, { tenantId, event, deliveryId, repository, payload });
  if (event === "push") return pushed(env, tenantId, repository, deliveryId, payload, noContent);
  if (event !== "pull_request" || !GitHubMergedCandidateSchema.safeParse(payload).success) return noContent;
  const merged = GitHubMergedPullRequestSchema.safeParse(payload);
  if (!merged.success) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Not a merged pull request",
      detail: `the merged pull_request delivery does not parse: ${issues(merged.error)}`,
      fix: "Send pull_request events as GitHub does, with the head ref and the head and base SHAs",
    });
  }
  const { number: pullNumber, head, base, merged_at } = merged.data.pull_request;
  const target = repository.toLowerCase();
  if (head.repo?.html_url.toLowerCase() !== target) return noContent;
  const { merged: recorded } = await tenantApi(env.TENANT, tenantId).call("changeMerged", {
    tenantId,
    repository: target,
    pullNumber,
    branch: head.ref,
    commitRange: `${base.sha}..${head.sha}`,
    mergedAt: Date.parse(merged_at),
    now: Date.now(),
  });
  if (recorded.kind !== "Ambiguous") return noContent;
  return problem(409, {
    code: "Conflict",
    title: "Merged branch belongs to several sessions",
    detail: boundedTo(
      ProblemSchema.shape.detail.maxLength,
      `pull request branch ${head.ref} merged into ${target}, and sessions ${recorded.sessionIds.join(", ")} all started from its issue, so no single session's work is known to have merged`,
    ),
    fix: "Start one session per issue branch, so the next merge names one session",
  });
};

const RELEASE_WORKFLOWS: ReadonlyMap<string, string> = new Map([
  ["tumpel/control-plane", "checks"],
  ["tumpel/infra", "checks"],
  ["tumpel/dashboard", "checks"],
  ["tumpel/supervisor", "release"],
  ["tumpel/cli", "release"],
]);
const RELEASE_DEADLINE_MS = 8_000;

const handleWorkflowRun = async (
  env: Env,
  url: URL,
  body: ArrayBuffer,
  noContent: Response,
  deadline: AbortSignal,
): Promise<Response> => {
  const payload = parseJson(new TextDecoder().decode(body));
  const candidate = GitHubReleaseCandidateSchema.safeParse(payload);
  if (!candidate.success) return noContent;
  const { repository, workflow_run: run } = candidate.data;
  if (RELEASE_WORKFLOWS.get(repository.full_name) !== run.name) return noContent;
  const release = GitHubReleaseRunSchema.safeParse(payload);
  if (!release.success) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Not a workflow_run event",
      detail: `the workflow_run delivery does not parse: ${issues(release.error)}`,
      fix: "Send workflow_run events as GitHub does, with an installation and a 40-character head SHA",
    });
  }
  const { installation, workflow_run: head } = release.data;
  const app = await appKey(env.DB, keyStoreOf(env));
  if (app === null) return appMissing(url.origin);
  const bounded: Fetch = (address, init) => fetcher(address, { ...init, signal: deadline });
  const target = `${RELEASE_TARGET.owner}/${RELEASE_TARGET.name}`;
  const dispatched = await dispatchRelease(
    bounded,
    env.GITHUB_API_ORIGIN,
    app,
    installation.id,
    repository.full_name,
    head.head_sha,
    Date.now(),
  );
  if (dispatched.ok) return noContent;
  console.error(`ReleaseDispatchFailed: ${repository.full_name} ${head.head_sha} to ${target}: ${dispatched.detail}`);
  return problem(502, {
    code: "GitHubRefused",
    title: "GitHub refused the release dispatch",
    detail: `${dispatched.detail}; ${repository.full_name} at ${head.head_sha} did not reach ${target}`,
    fix: `Redeliver this delivery from Recent Deliveries in the GitHub App's advanced settings, or run assemble-rc in ${target} by hand; check that the App installation covers ${target} with contents write`,
  });
};

export const handleGitHubWebhook = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  if (request.method !== "POST" || url.pathname !== WEBHOOK_PATH) return null;
  const deadline = AbortSignal.timeout(RELEASE_DEADLINE_MS);
  const secret = await webhookSecret(env.DB, keyStoreOf(env));
  if (secret === null) {
    return problem(404, {
      code: "NotFound",
      title: "No GitHub App",
      detail: "this stage has no GitHub App, so no webhook delivery belongs to it",
      fix: `Create the App at ${url.origin}${APP_SETUP_PATH}, or remove this webhook on GitHub`,
    });
  }
  const body = await request.arrayBuffer();
  if (!(await verifyWebhookSignature(secret, body, request.headers.get("x-hub-signature-256")))) {
    return problem(403, {
      code: "Forbidden",
      title: "Signature mismatch",
      detail: "X-Hub-Signature-256 is missing or does not match the body under the App's webhook secret",
      fix: "Send deliveries from the stage's GitHub App, whose webhook secret the control plane stored at creation",
    });
  }
  const noContent = new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  const event = request.headers.get("x-github-event");
  const triggered = GitHubTriggerEventSchema.safeParse(event);
  if (triggered.success) {
    const deliveryId = request.headers.get("x-github-delivery");
    return handleTriggerEvent(env, triggered.data, deliveryId, body, noContent);
  }
  if (event === "workflow_run") return handleWorkflowRun(env, url, body, noContent, deadline);
  if (event !== "installation") return noContent;
  const delivery = GitHubInstallationEventSchema.safeParse(parseJson(new TextDecoder().decode(body)));
  if (!delivery.success) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Not an installation event",
      detail: `the installation delivery does not parse: ${issues(delivery.error)}`,
      fix: "Send installation events in the shape GitHub documents, with an action, an installation and a sender",
    });
  }
  const { action, installation, sender } = delivery.data;
  if (action === "deleted") {
    await unlinkInstallation(env.DB, installation.id);
    return noContent;
  }
  const now = Date.now();
  if (action === "created" || action === "new_permissions_accepted") {
    await recordInstaller(env.DB, installation.id, sender.id);
  }
  await refreshInstallation(env.DB, installation, now);
  if (action === "suspend") await setInstallationStatus(env.DB, installation.id, "Suspended", now);
  if (action === "unsuspend") await setInstallationStatus(env.DB, installation.id, "Active", now);
  return noContent;
};

export const handleGitHubTokens = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const match = request.method === "POST" ? TURN_TOKEN_PATH.exec(url.pathname) : null;
  if (match === null) return null;
  const path = GitHubTokenPathSchema.safeParse({
    turnId: decodeURIComponent(match[1] ?? ""),
    owner: decodeURIComponent(match[2] ?? ""),
  });
  if (!path.success) return turnTokenRefused("the request names no turn and GitHub account");
  const keyStore = keyStoreOf(env);
  return fetchGitHubToken(request, path.data.turnId, path.data.owner, {
    key: await keyStore.signingKey(TURN_TOKEN_PURPOSE),
    turnState: async (tenantId, turnId) =>
      (await tenantApi(env.TENANT, tenantId).call("getTurn", { tenantId, turnId })).turn?.state ?? null,
    installationOn: (tenantId, owner) => installationOn(env.DB, tenantId, owner),
    mint: async (installationId) => {
      const app = await appKey(env.DB, keyStore);
      if (app === null) {
        throw new Error(
          `GitHub installation ${installationId} is linked, and the stage holds no GitHub App; create it again and connect GitHub`,
        );
      }
      return mintInstallationWideToken(fetcher, env.GITHUB_API_ORIGIN, app, installationId, Date.now(), AGENT_SCOPE);
    },
  });
};
