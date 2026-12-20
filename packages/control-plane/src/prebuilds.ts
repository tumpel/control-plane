import type { PrebuildPageSchema } from "@tumpel/list-schemas";
import {
  PrebuildPathSchema,
  type PrebuildPreviewRequestSchema,
  type PrebuildPreviewSchema,
  PrebuildStartSchema,
  PrebuildPreviewRequestSchema as PreviewRequestSchema,
  ProblemResponseSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { type LifecycleCommand, readDevcontainer } from "./devcontainer.ts";
import { githubRepository, notARepository, repositoryUrl } from "./github.ts";
import { GUEST_TOOLCHAINS } from "./guest-toolchains.ts";
import type { Outcome } from "./hosts";
import { issues, json, parseBody, problem, queryOf, type Refused } from "./http";
import type { Caller } from "./identity";
import type { Env } from "./index";
import {
  DEVCONTAINER_CONFIGS,
  gitBlobSha,
  inputDigest,
  readBlobText,
  readDefaultBranch,
  readInputs,
} from "./prebuild-inputs.ts";
import { readRelease } from "./releases";
import { TEMPLATE_PATH } from "./template-pull-request.ts";
import {
  PagedPrebuildLatestListQuerySchema,
  PagedPrebuildListQuerySchema,
  type TenantResult,
  tenantApi,
} from "./tenant-api.ts";
import {
  devcontainerMissing,
  type Prebuild,
  type PrebuildFailure,
  personaImage,
  repositoryUnreadable,
} from "./tenant-prebuilds";
import { toolchainFindings } from "./toolchain-files.ts";

export type PrebuildStart = z.infer<typeof PrebuildStartSchema>;
export type PrebuildPreviewRequest = z.infer<typeof PrebuildPreviewRequestSchema>;
export type PrebuildPreview = z.infer<typeof PrebuildPreviewSchema>;

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;

const PREBUILDS_PATH = "/v1/prebuilds";
const LATEST_PATH = "/v1/prebuilds/latest";
const PREVIEW_PATH = "/v1/prebuilds/preview";
const PREBUILD_PATH = /^\/v1\/prebuilds\/([^/]+)(\/failure)?$/;

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });

const refuse = (status: Refused["status"], refused: Refused["problem"]): Refused => ({
  ok: false,
  status,
  problem: refused,
});

const prebuildNotFound = (prebuildId: string): Refused =>
  refuse(404, {
    code: "NotFound",
    title: "No such prebuild",
    detail: `your tenant has no prebuild ${prebuildId}`,
    fix: "List the repository's prebuilds and use one of their ids",
  });

const notGitHub = (repository: string): Refused => refuse(422, notARepository(repository));

const prebuildImage = async (env: Env, caller: Caller, personaId: string, now: number) => {
  const tenant = tenantApi(env.TENANT, caller.tenantId);
  const { persona } = await tenant.call("getPersona", { tenantId: caller.tenantId, personaId });
  const { pins } = await tenant.call("listPins", {});
  return personaImage(persona, personaId, pins, await readRelease(env.RELEASES, now));
};

export const startPrebuild = async (
  env: Env,
  caller: Caller,
  start: PrebuildStart,
  apiOrigin: string,
  now: number,
): Promise<Outcome<Prebuild>> => {
  const target = githubRepository(start.repository);
  if (target === null) return notGitHub(start.repository);
  const { started } = await tenantApi(env.TENANT, caller.tenantId).call("startPrebuild", {
    tenantId: caller.tenantId,
    principalId: caller.principalId,
    personaId: start.personaId,
    repository: target,
    startedBy: { kind: "Person", principalId: caller.principalId },
    reuse: start.rebuild ? "None" : "Stored",
    apiOrigin,
    now,
  });
  if (started.kind === "Started") return ok(started.started);
  if (started.kind === "Held") return ok(started.prebuild);
  if (started.kind === "Refused") {
    return refuse(ProblemResponseSchema.shape.statusCode.parse(started.status), started.problem);
  }
  throw new Error(
    `tenant ${caller.tenantId} answered a prebuild start with ${started.kind}, which it folds into Refused`,
  );
};

const LIFECYCLE_NAMES: Record<LifecycleCommand, PrebuildPreview["commands"][number]["lifecycle"]> = {
  onCreateCommand: "OnCreateCommand",
  updateContentCommand: "UpdateContentCommand",
  postCreateCommand: "PostCreateCommand",
  postStartCommand: "PostStartCommand",
};

export const previewPrebuild = async (
  env: Env,
  caller: Caller,
  request: PrebuildPreviewRequest,
  now: number,
): Promise<Outcome<PrebuildPreview>> => {
  const target = githubRepository(request.repository);
  if (target === null) return notGitHub(request.repository);
  const harness = await prebuildImage(env, caller, request.personaId, now);
  if (!harness.ok) return harness;
  const { read: token } = await tenantApi(env.TENANT, caller.tenantId).call("repositoryReadToken", {
    tenantId: caller.tenantId,
    personaId: request.personaId,
    repository: target,
    now,
    permissions: { contents: "read" },
  });
  if (token.kind === "Refused") return repositoryUnreadable(token.detail);
  const fetcher = (url: string, init: RequestInit) => fetch(url, init);
  const api = env.GITHUB_API_ORIGIN;
  const described = await readDefaultBranch(fetcher, api, target, token.token);
  if (described.kind === "Unreadable") return repositoryUnreadable(described.detail);
  const inputs = await readInputs(fetcher, api, target, token.token, described.branch);
  if (inputs.kind === "Unreadable") return repositoryUnreadable(inputs.detail);
  const [repositoryFile] = DEVCONTAINER_CONFIGS.flatMap((path) => inputs.files.filter((file) => file.path === path));
  const config =
    request.source === "Supplied"
      ? { kind: "Text" as const, path: TEMPLATE_PATH, text: request.devcontainer }
      : repositoryFile === undefined
        ? { kind: "Missing" as const }
        : { ...(await readBlobText(fetcher, api, target, token.token, repositoryFile)), path: repositoryFile.path };
  if (config.kind === "Missing") return devcontainerMissing(target);
  if (config.kind === "Unreadable") return repositoryUnreadable(config.detail);
  const files =
    request.source === "Supplied"
      ? [
          ...inputs.files.filter((file) => file.path !== TEMPLATE_PATH),
          { path: TEMPLATE_PATH, blobSha: await gitBlobSha(config.text) },
        ]
      : inputs.files;
  const toolchainTexts = await Promise.all(
    inputs.toolchainFiles.map(async (file) => ({
      path: file.path,
      read: await readBlobText(fetcher, api, target, token.token, file),
    })),
  );
  const unreadableToolchain = toolchainTexts.find(({ read }) => read.kind === "Unreadable");
  if (unreadableToolchain?.read.kind === "Unreadable") return repositoryUnreadable(unreadableToolchain.read.detail);
  const devcontainer = readDevcontainer(config.text, config.path);
  return ok({
    repository: repositoryUrl(target),
    configSource: request.source,
    commands: devcontainer.commands.map((command) => ({
      lifecycle: LIFECYCLE_NAMES[command.lifecycle],
      label: command.label,
      argv: [command.file, ...command.args],
    })),
    containerEnv: devcontainer.containerEnv,
    inputDigest: await inputDigest(files),
    findings: [
      ...devcontainer.findings,
      ...toolchainFindings(
        toolchainTexts.flatMap(({ path, read }) => (read.kind === "Text" ? [{ path, text: read.text }] : [])),
        GUEST_TOOLCHAINS,
      ),
    ],
  });
};

export const listPrebuilds = async (
  env: Env,
  caller: Caller,
  { repository, ...query }: z.infer<typeof PagedPrebuildListQuerySchema>,
): Promise<Outcome<z.infer<typeof PrebuildPageSchema>>> => {
  const target = repository === undefined ? null : githubRepository(repository);
  if (repository !== undefined && target === null) return notGitHub(repository);
  const { prebuilds, nextCursor } = await tenantApi(env.TENANT, caller.tenantId).call("listPrebuilds", {
    ...query,
    tenantId: caller.tenantId,
    repository: target === null ? null : repositoryUrl(target),
  });
  return ok({ items: prebuilds, nextCursor });
};

const listLatestPrebuilds = async (
  env: Env,
  caller: Caller,
  query: z.infer<typeof PagedPrebuildLatestListQuerySchema>,
): Promise<z.infer<typeof PrebuildPageSchema>> => {
  const { prebuilds, nextCursor } = await tenantApi(env.TENANT, caller.tenantId).call("listLatestPrebuilds", {
    ...query,
    tenantId: caller.tenantId,
  });
  return { items: prebuilds, nextCursor };
};

export const getPrebuild = async (
  env: Env,
  caller: Caller,
  prebuildId: string,
): Promise<Outcome<NonNullable<TenantResult<"getPrebuild">["prebuild"]>>> => {
  const { prebuild } = await tenantApi(env.TENANT, caller.tenantId).call("getPrebuild", {
    tenantId: caller.tenantId,
    prebuildId,
  });
  return prebuild === null ? prebuildNotFound(prebuildId) : ok(prebuild);
};

export const getPrebuildFailure = async (
  env: Env,
  caller: Caller,
  prebuildId: string,
): Promise<Outcome<PrebuildFailure>> => {
  const tenant = tenantApi(env.TENANT, caller.tenantId);
  const { failure } = await tenant.call("getPrebuildFailure", { tenantId: caller.tenantId, prebuildId });
  if (failure !== null) return ok(failure);
  const { prebuild } = await tenant.call("getPrebuild", { tenantId: caller.tenantId, prebuildId });
  if (prebuild === null) return prebuildNotFound(prebuildId);
  return refuse(404, {
    code: "NotFound",
    title: "Prebuild did not fail",
    detail: `prebuild ${prebuildId} is ${prebuild.status.state}, and only a Failed prebuild has a failure`,
    fix: `Read prebuild ${prebuildId}`,
  });
};

const answer = <T>(outcome: Outcome<T>): Response =>
  outcome.ok ? json(outcome.value) : problem(outcome.status, outcome.problem);

export const handlePrebuilds = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const { pathname } = url;
  const latest = pathname === LATEST_PATH && request.method === "GET";
  const preview = pathname === PREVIEW_PATH && request.method === "POST";
  const one = latest ? null : PREBUILD_PATH.exec(pathname);
  const collection = pathname === PREBUILDS_PATH && (request.method === "POST" || request.method === "GET");
  if (!latest && !preview && !collection && !(one !== null && request.method === "GET")) return null;
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (preview) {
    const body = await parseBody(request, PreviewRequestSchema, "prebuilds.preview");
    if (!body.ok) return body.response;
    return answer(await previewPrebuild(env, caller, body.value, Date.now()));
  }
  if (collection && request.method === "POST") {
    const body = await parseBody(request, PrebuildStartSchema, "prebuilds.start");
    if (!body.ok) return body.response;
    return answer(await startPrebuild(env, caller, body.value, url.origin, Date.now()));
  }
  if (latest || collection) {
    const schema = latest ? PagedPrebuildLatestListQuerySchema : PagedPrebuildListQuerySchema;
    const query = schema.safeParse(queryOf(url, ["limit"]));
    if (!query.success) {
      return problem(400, {
        code: "InvalidRequest",
        title: "Invalid query",
        detail: `prebuilds.${latest ? "listLatest" : "list"} refused the query: ${issues(query.error)}`,
        fix: `Use ${schema.shape.state.unwrap().options.join(", ")} for state. Use CreatedDescending, CreatedAscending, UpdatedDescending or UpdatedAscending for order. Use 1 to 200 characters for search, 1 to 64 for personaId and 1 to 100 for limit. Pass the previous page's nextCursor as after.`,
      });
    }
    if (latest) return json(await listLatestPrebuilds(env, caller, query.data));
    return answer(await listPrebuilds(env, caller, query.data));
  }
  const raw = decodeURIComponent(one?.[1] ?? "");
  const path = PrebuildPathSchema.safeParse({ prebuildId: raw });
  if (!path.success) return answer(prebuildNotFound(raw));
  if (one?.[2] === "/failure") return answer(await getPrebuildFailure(env, caller, path.data.prebuildId));
  return answer(await getPrebuild(env, caller, path.data.prebuildId));
};
