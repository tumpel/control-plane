import {
  PrebuildConfigurationCreateSchema,
  PrebuildConfigurationPatchSchema,
  PrebuildConfigurationPathSchema,
  PrebuildConfigurationStatusSetSchema,
  PrebuildSettingsPatchSchema,
  SecretSetPathSchema,
} from "@tumpel/schemas";
import { githubRepository, repositoryUrl } from "./github.ts";
import { decodedSegment, issues, json, noContent, parseBody, problem, queryOf } from "./http";
import type { Caller } from "./identity";
import type { Env } from "./index";
import { ownerRequired } from "./members.ts";
import { readBranchTree } from "./prebuild-inputs.ts";
import { branchProblem, installationToken } from "./prebuild-templates.ts";
import { answer, checkOnboarding } from "./prebuilds.ts";
import { nameCall } from "./rate-limit.ts";
import { PagedPrebuildConfigurationListQuerySchema, type TenantResult, tenantApi } from "./tenant-api.ts";

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;
type Written =
  | TenantResult<"updatePrebuildConfiguration">["updated"]
  | TenantResult<"attachPrebuildConfigurationSecretSet">["attached"]
  | TenantResult<"createPrebuildConfiguration">["created"];

const CONFIGURATIONS_PATH = "/v1/prebuild-configurations";
const CONFIGURATION_PATH = /^\/v1\/prebuild-configurations\/(?<prebuildConfigurationId>[^/]+)(\/status)?$/d;
const CONFIGURATION_SECRET_SET_PATH =
  /^\/v1\/prebuild-configurations\/(?<prebuildConfigurationId>[^/]+)\/secret-sets\/(?<secretSetId>[^/]+)$/d;
const SETTINGS_PATH = "/v1/prebuild-settings";

const notFound = (prebuildConfigurationId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such prebuild configuration",
    detail: `your tenant has no prebuild configuration ${prebuildConfigurationId}`,
    fix: "List the prebuild configurations and use one of their ids",
  });

const written = (result: Written, prebuildConfigurationId: string): Response => {
  if (result.kind === "Written") return json(result.prebuildConfiguration);
  if (result.kind === "NotFound") return notFound(prebuildConfigurationId);
  if (result.kind === "Exists") {
    const stored = result.prebuildConfiguration;
    return problem(409, {
      code: "PrebuildConfigurationExists",
      title: "Repository already onboarded",
      detail: `${stored.repository} is onboarded as prebuild configuration ${stored.prebuildConfigurationId} on branch ${stored.branch}, which is ${stored.status.state}`,
      fix: `Change prebuild configuration ${stored.prebuildConfigurationId} instead, or offboard it first`,
    });
  }
  if (result.kind === "SecretSetNotFound") {
    return problem(404, {
      code: "NotFound",
      title: "No such secret set",
      detail: `your tenant has no secret set ${result.secretSetIds.join(", ")}`,
      fix: "List your secret sets and use their ids",
    });
  }
  return problem(400, {
    code: "InvalidRequest",
    title: "Too many secret sets",
    detail: `a prebuild configuration attaches at most ${result.maxSecretSets} secret sets, the tenant's maxSecretSets`,
    fix: `Attach ${result.maxSecretSets} secret sets or fewer, or ask an Owner to raise maxSecretSets`,
  });
};

const create = async (request: Request, url: URL, env: Env, caller: Caller): Promise<Response> => {
  const body = await parseBody(request, PrebuildConfigurationCreateSchema, "prebuildConfigurations.create");
  if (!body.ok) return body.response;
  const checked = await checkOnboarding(env, caller, url, body.value.repository, body.value.branch);
  if (!checked.ok) return answer(checked);
  const { created } = await tenantApi(env.TENANT, caller.tenantId).call("createPrebuildConfiguration", {
    tenantId: caller.tenantId,
    repository: checked.value.repository,
    branch: checked.value.branch,
    secretSetIds: body.value.secretSetIds,
    automaticBuilds: body.value.automaticBuilds,
    rebuildOnBaseImageChange: body.value.rebuildOnBaseImageChange,
    principalId: caller.principalId,
    now: Date.now(),
  });
  return written(created, "");
};

const list = async (url: URL, env: Env, caller: Caller): Promise<Response> => {
  const query = PagedPrebuildConfigurationListQuerySchema.safeParse(queryOf(url, ["limit"]));
  if (!query.success) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Invalid query",
      detail: `prebuildConfigurations.list refused the query: ${issues(query.error)}`,
      fix: "Use CreatedDescending, CreatedAscending, UpdatedDescending or UpdatedAscending for order and 1 to 100 for limit. Pass the previous page's nextCursor as after.",
    });
  }
  const { repository, ...window } = query.data;
  const target = repository === undefined ? null : githubRepository(repository);
  if (repository !== undefined && target === null) return json({ items: [], nextCursor: null });
  const { prebuildConfigurations, nextCursor } = await tenantApi(env.TENANT, caller.tenantId).call(
    "listPrebuildConfigurations",
    { ...window, tenantId: caller.tenantId, repository: target === null ? null : repositoryUrl(target) },
  );
  return json({ items: prebuildConfigurations, nextCursor });
};

const branchExists = async (
  env: Env,
  caller: Caller,
  url: URL,
  repository: string,
  branch: string,
): Promise<Response | null> => {
  const token = await installationToken(env, caller, url, repository, { contents: "read" });
  if (!token.ok) return token.response;
  const tree = await readBranchTree(
    (input, init) => fetch(input, init),
    env.GITHUB_API_ORIGIN,
    token.target,
    token.token,
    branch,
  );
  if (tree.kind === "BranchNotFound") return branchProblem(tree.detail);
  if (tree.kind === "Unreadable") {
    return problem(409, {
      code: "RepositoryUnreadable",
      title: "Repository unreadable",
      detail: tree.detail,
      fix: "Give the GitHub App installation read access to the repository's contents, then try again",
    });
  }
  return null;
};

const one = async (
  request: Request,
  url: URL,
  env: Env,
  caller: Caller,
  prebuildConfigurationId: string,
  status: boolean,
): Promise<Response> => {
  const { tenantId } = caller;
  const tenant = tenantApi(env.TENANT, tenantId);
  if (request.method === "GET") {
    const { prebuildConfiguration } = await tenant.call("getPrebuildConfiguration", {
      tenantId,
      prebuildConfigurationId,
    });
    return prebuildConfiguration === null ? notFound(prebuildConfigurationId) : json(prebuildConfiguration);
  }
  const owner = ownerRequired(caller, status ? "prebuildConfigurations.setStatus" : "prebuildConfigurations.write");
  if (owner !== null) return owner;
  const now = Date.now();
  if (status) {
    const body = await parseBody(request, PrebuildConfigurationStatusSetSchema, "prebuildConfigurations.setStatus");
    if (!body.ok) return body.response;
    const { updated } = await tenant.call("setPrebuildConfigurationStatus", {
      tenantId,
      prebuildConfigurationId,
      status: body.value.status,
      principalId: caller.principalId,
      now,
    });
    return written(updated, prebuildConfigurationId);
  }
  if (request.method === "DELETE") {
    const { deleted } = await tenant.call("deletePrebuildConfiguration", { tenantId, prebuildConfigurationId, now });
    return deleted ? noContent() : notFound(prebuildConfigurationId);
  }
  const body = await parseBody(request, PrebuildConfigurationPatchSchema, "prebuildConfigurations.update");
  if (!body.ok) return body.response;
  if (body.value.branch !== undefined) {
    const { prebuildConfiguration } = await tenant.call("getPrebuildConfiguration", {
      tenantId,
      prebuildConfigurationId,
    });
    if (prebuildConfiguration === null) return notFound(prebuildConfigurationId);
    const missing = await branchExists(env, caller, url, prebuildConfiguration.repository, body.value.branch);
    if (missing !== null) return missing;
  }
  const { updated } = await tenant.call("updatePrebuildConfiguration", {
    tenantId,
    prebuildConfigurationId,
    patch: body.value,
    now,
  });
  return written(updated, prebuildConfigurationId);
};

const secretSet = async (
  request: Request,
  env: Env,
  caller: Caller,
  configurationSegment: string,
  secretSetSegment: string,
): Promise<Response> => {
  const attaching = request.method === "PUT";
  const owner = ownerRequired(caller, `prebuildConfigurationSecretSets.${attaching ? "attach" : "detach"}`);
  if (owner !== null) return owner;
  const rawConfigurationId = decodedSegment(configurationSegment);
  const rawSecretSetId = decodedSegment(secretSetSegment);
  if (rawConfigurationId === null || rawSecretSetId === null) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Not an id",
      detail: "the path holds an id with malformed percent-encoding",
      fix: "Use the ids from your lists of prebuild configurations and secret sets",
    });
  }
  const configuration = PrebuildConfigurationPathSchema.safeParse({ prebuildConfigurationId: rawConfigurationId });
  if (!configuration.success) return notFound(rawConfigurationId);
  const { prebuildConfigurationId } = configuration.data;
  const set = SecretSetPathSchema.safeParse({ secretSetId: rawSecretSetId });
  if (!set.success)
    return written({ kind: "SecretSetNotFound", secretSetIds: [rawSecretSetId] }, prebuildConfigurationId);
  const { tenantId } = caller;
  const tenant = tenantApi(env.TENANT, tenantId);
  const input = { tenantId, prebuildConfigurationId, secretSetId: set.data.secretSetId, now: Date.now() };
  if (attaching) {
    const { attached } = await tenant.call("attachPrebuildConfigurationSecretSet", input);
    return written(attached, prebuildConfigurationId);
  }
  const { detached } = await tenant.call("detachPrebuildConfigurationSecretSet", input);
  return written(detached, prebuildConfigurationId);
};

const settings = async (request: Request, env: Env, caller: Caller): Promise<Response> => {
  const { tenantId } = caller;
  const tenant = tenantApi(env.TENANT, tenantId);
  if (request.method === "GET") return json((await tenant.call("getPrebuildSettings", { tenantId })).settings);
  const owner = ownerRequired(caller, "prebuildSettings.update");
  if (owner !== null) return owner;
  const body = await parseBody(request, PrebuildSettingsPatchSchema, "prebuildSettings.update");
  if (!body.ok) return body.response;
  const { settings: updated } = await tenant.call("updatePrebuildSettings", {
    tenantId,
    patch: body.value,
    now: Date.now(),
  });
  return json(updated);
};

export const handlePrebuildConfigurations = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const { pathname } = url;
  const match = CONFIGURATION_PATH.exec(pathname);
  const collection = pathname === CONFIGURATIONS_PATH && ["GET", "POST"].includes(request.method);
  const settingsRoute = pathname === SETTINGS_PATH && ["GET", "PATCH"].includes(request.method);
  const status = match?.[2] === "/status";
  const item =
    match !== null && (status ? request.method === "PUT" : ["GET", "PATCH", "DELETE"].includes(request.method));
  const setMatch = ["PUT", "DELETE"].includes(request.method) ? CONFIGURATION_SECRET_SET_PATH.exec(pathname) : null;
  if (!collection && !settingsRoute && !item && setMatch === null) return null;
  nameCall(env, request, setMatch ?? match);
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (settingsRoute) return settings(request, env, caller);
  if (setMatch !== null) return secretSet(request, env, caller, setMatch[1] ?? "", setMatch[2] ?? "");
  if (collection && request.method === "GET") return list(url, env, caller);
  if (collection) {
    const owner = ownerRequired(caller, "prebuildConfigurations.create");
    if (owner !== null) return owner;
    return create(request, url, env, caller);
  }
  const raw = decodeURIComponent(match?.[1] ?? "");
  const path = PrebuildConfigurationPathSchema.safeParse({ prebuildConfigurationId: raw });
  if (!path.success) return notFound(raw);
  return one(request, url, env, caller, path.data.prebuildConfigurationId, status);
};
