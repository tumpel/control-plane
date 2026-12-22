import {
  type PrebuildPageSchema,
  PrebuildPathSchema,
  type PrebuildPreviewRequestSchema,
  type PrebuildPreviewSchema,
  PrebuildPreviewRequestSchema as PreviewRequestSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { type LifecycleCommand, readDevcontainer } from "./devcontainer.ts";
import { type GitHubRepository, githubRepository, notARepository, repositoryUrl } from "./github.ts";
import { GUEST_TOOLCHAINS } from "./guest-toolchains.ts";
import type { Outcome } from "./hosts";
import { issues, json, parseBody, problem, queryOf, type Refused } from "./http";
import type { Caller } from "./identity";
import type { Env } from "./index";
import {
  configFile,
  gitBlobSha,
  type InputFile,
  inputDigest,
  keyFiles,
  readBlobText,
  readBranchTree,
  TOOLCHAIN_FILES,
} from "./prebuild-inputs.ts";
import { PREBUILD_ARCHITECTURE } from "./prebuild-rules.ts";
import { installationToken, SHIPPED_TEMPLATES, targetBranch } from "./prebuild-templates.ts";
import { type ReleaseBaseImage, readRelease, releaseUnreadable } from "./releases";
import { TEMPLATE_PATH } from "./template-pull-request.ts";
import { PagedPrebuildListQuerySchema, type TenantResult, tenantApi } from "./tenant-api.ts";
import { toolchainFindings } from "./toolchain-files.ts";

export type PrebuildPreviewRequest = z.infer<typeof PrebuildPreviewRequestSchema>;
export type PrebuildPreview = z.infer<typeof PrebuildPreviewSchema>;
type Prebuild = NonNullable<TenantResult<"getPrebuild">["prebuild"]>;
type PrebuildFailure = NonNullable<TenantResult<"getPrebuildFailure">["failure"]>;

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;

const PREBUILDS_PATH = "/v1/prebuilds";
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

export const amd64Base = async (env: Env, now: number): Promise<Outcome<ReleaseBaseImage>> => {
  const release = await readRelease(env.RELEASES, now);
  if (release.kind === "Unreadable") return refuse(422, releaseUnreadable(release.detail, "try again"));
  if (release.kind === "Unpublished") {
    return refuse(409, {
      code: "NoRelease",
      title: "No release published",
      detail: "the release bucket of this stage holds no current.json, so no base image exists to build a prebuild on",
      fix: "Ask the operator to publish a release with the release workflow, then try again",
    });
  }
  const base = release.manifest.bases.find((each) => each.architecture === PREBUILD_ARCHITECTURE);
  if (base === undefined) {
    return refuse(422, {
      code: "ImageNotReleased",
      title: "No base image in the current release",
      detail: `release ${release.manifest.releaseVersion} carries no base image for ${PREBUILD_ARCHITECTURE}, the architecture prebuilds build on`,
      fix: `Ask the operator to publish a release with a ${PREBUILD_ARCHITECTURE} base image, then try again`,
    });
  }
  return ok(base);
};

const templateIds = (): string =>
  [...new Set(SHIPPED_TEMPLATES.map((template) => template.prebuildTemplateId))].join(", ");

export const devcontainerMissing = (target: GitHubRepository, branch: string): Refused =>
  refuse(409, {
    code: "DevcontainerMissing",
    title: "No devcontainer.json",
    detail: `${target.owner}/${target.name} holds neither .devcontainer/devcontainer.json nor .devcontainer.json on branch ${branch}, so a prebuild has no commands to run`,
    fix: `Open a pull request with one of the templates ${templateIds()}, or commit a .devcontainer/devcontainer.json, then try again`,
  });

export const repositoryUnreadable = (detail: string): Refused =>
  refuse(409, {
    code: "RepositoryUnreadable",
    title: "Repository unreadable",
    detail,
    fix: "Give the GitHub App installation read access to the repository's contents, then try again",
  });

const branchNotFound = (detail: string): Refused =>
  refuse(409, {
    code: "BranchNotFound",
    title: "No such branch",
    detail,
    fix: "Name a branch the repository has, or leave the branch out to use its default branch",
  });

const treeTruncated = (detail: string): Refused =>
  refuse(409, {
    code: "RepositoryTreeTruncated",
    title: "Repository tree too large",
    detail,
    fix: "Narrow the repository so GitHub lists its whole tree, then try again",
  });

const LIFECYCLE_NAMES: Record<LifecycleCommand, PrebuildPreview["commands"][number]["lifecycle"]> = {
  onCreateCommand: "OnCreateCommand",
  updateContentCommand: "UpdateContentCommand",
  postCreateCommand: "PostCreateCommand",
  postStartCommand: "PostStartCommand",
};

type Supplied = { path: string; text: string } | null;

const readPreview = async (
  env: Env,
  token: string,
  target: GitHubRepository,
  branch: string,
  supplied: Supplied,
): Promise<Outcome<PrebuildPreview>> => {
  const fetcher = (url: string, init: RequestInit) => fetch(url, init);
  const api = env.GITHUB_API_ORIGIN;
  const tree = await readBranchTree(fetcher, api, target, token, branch);
  if (tree.kind === "BranchNotFound") return branchNotFound(tree.detail);
  if (tree.kind === "Truncated") return treeTruncated(tree.detail);
  if (tree.kind === "Unreadable") return repositoryUnreadable(tree.detail);
  const repositoryFile = configFile(tree.files);
  const read = async (file: InputFile) => ({
    ...(await readBlobText(fetcher, api, target, token, file)),
    path: file.path,
  });
  const config =
    supplied !== null
      ? { kind: "Text" as const, ...supplied }
      : repositoryFile === undefined
        ? { kind: "Missing" as const }
        : await read(repositoryFile);
  if (config.kind === "Missing") return devcontainerMissing(target, branch);
  if (config.kind === "Unreadable") return repositoryUnreadable(config.detail);
  const files =
    supplied === null
      ? tree.files
      : [
          ...tree.files.filter((file) => file.path !== TEMPLATE_PATH),
          { path: TEMPLATE_PATH, blobSha: await gitBlobSha(supplied.text) },
        ];
  const toolchainTexts = await Promise.all(
    tree.files.filter((file) => TOOLCHAIN_FILES.includes(file.path)).map(async (file) => await read(file)),
  );
  const unreadableToolchain = toolchainTexts.find((text) => text.kind === "Unreadable");
  if (unreadableToolchain?.kind === "Unreadable") return repositoryUnreadable(unreadableToolchain.detail);
  const devcontainer = readDevcontainer(config.text, config.path);
  const matched = devcontainer.cacheKey === null ? [] : keyFiles(files, devcontainer.cacheKey);
  return ok({
    repository: repositoryUrl(target),
    configSource: supplied === null ? "RepositoryFile" : "Supplied",
    commands: devcontainer.commands.map((command) => ({
      lifecycle: LIFECYCLE_NAMES[command.lifecycle],
      label: command.label,
      argv: [command.file, ...command.args],
    })),
    containerEnv: devcontainer.containerEnv,
    branch,
    inputDigest: await inputDigest(matched),
    findings: [
      ...devcontainer.findings,
      ...toolchainFindings(
        toolchainTexts.flatMap((text) => (text.kind === "Text" ? [{ path: text.path, text: text.text }] : [])),
        GUEST_TOOLCHAINS,
      ),
    ],
    keyFiles: matched.map((file) => file.path),
  });
};

export type OnboardingCheck = { repository: string; branch: string };

export const checkOnboarding = async (
  env: Env,
  caller: Caller,
  url: URL,
  repository: string,
  branch: string | undefined,
): Promise<Outcome<OnboardingCheck> | { ok: false; response: Response }> => {
  const token = await installationToken(env, caller, url, repository, { contents: "read" });
  if (!token.ok) return token;
  const resolved = await targetBranch(env, token.token, token.target, branch);
  if (!resolved.ok) return resolved;
  const preview = await readPreview(env, token.token, token.target, resolved.branch, null);
  if (!preview.ok) return preview;
  if (preview.value.findings.length > 0) {
    return refuse(409, {
      code: "PrebuildConfigInvalid",
      title: "Devcontainer config not buildable",
      detail: `a build would refuse the devcontainer config on branch ${resolved.branch}: ${preview.value.findings.map((finding) => `${finding.field}: ${finding.detail}`).join("; ")}`,
      fix: preview.value.findings.map((finding) => finding.fix).join("; "),
    });
  }
  if (preview.value.keyFiles.length === 0) {
    return refuse(409, {
      code: "CacheKeyMissing",
      title: "No cache key",
      detail: `the devcontainer config on branch ${resolved.branch} of ${preview.value.repository} sets no customizations.tumpel.prebuild.cacheKey, or its files match nothing`,
      fix: `Set customizations.tumpel.prebuild.cacheKey.files to the files that decide the install, as the templates ${templateIds()} do, then try again`,
    });
  }
  return ok({ repository: preview.value.repository, branch: resolved.branch });
};

export const previewPrebuild = async (
  env: Env,
  caller: Caller,
  url: URL,
  request: PrebuildPreviewRequest,
  now: number,
): Promise<Outcome<PrebuildPreview> | { ok: false; response: Response }> => {
  const base = await amd64Base(env, now);
  if (!base.ok) return base;
  const token = await installationToken(env, caller, url, request.repository, { contents: "read" });
  if (!token.ok) return token;
  const branch = await targetBranch(env, token.token, token.target, request.branch);
  if (!branch.ok) return branch;
  const supplied = request.source === "Supplied" ? { path: TEMPLATE_PATH, text: request.devcontainer } : null;
  return readPreview(env, token.token, token.target, branch.branch, supplied);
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

export const getPrebuild = async (env: Env, caller: Caller, prebuildId: string): Promise<Outcome<Prebuild>> => {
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

export const answer = <T>(outcome: Outcome<T> | { ok: false; response: Response }): Response => {
  if (outcome.ok) return json(outcome.value);
  if ("response" in outcome) return outcome.response;
  return problem(outcome.status, outcome.problem);
};

export const handlePrebuilds = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const { pathname } = url;
  const preview = pathname === PREVIEW_PATH && request.method === "POST";
  const one = preview ? null : PREBUILD_PATH.exec(pathname);
  const collection = pathname === PREBUILDS_PATH && request.method === "GET";
  if (!preview && !collection && !(one !== null && request.method === "GET")) return null;
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (preview) {
    const body = await parseBody(request, PreviewRequestSchema, "prebuilds.preview");
    if (!body.ok) return body.response;
    return answer(await previewPrebuild(env, caller, url, body.value, Date.now()));
  }
  if (collection) {
    const query = PagedPrebuildListQuerySchema.safeParse(queryOf(url, ["limit"]));
    if (!query.success) {
      return problem(400, {
        code: "InvalidRequest",
        title: "Invalid query",
        detail: `prebuilds.list refused the query: ${issues(query.error)}`,
        fix: `Use ${PagedPrebuildListQuerySchema.shape.state.unwrap().options.join(", ")} for state. Use CreatedDescending, CreatedAscending, UpdatedDescending or UpdatedAscending for order. Use 1 to 100 for limit. Pass the previous page's nextCursor as after.`,
      });
    }
    return answer(await listPrebuilds(env, caller, query.data));
  }
  const raw = decodeURIComponent(one?.[1] ?? "");
  const path = PrebuildPathSchema.safeParse({ prebuildId: raw });
  if (!path.success) return answer(prebuildNotFound(raw));
  if (one?.[2] === "/failure") return answer(await getPrebuildFailure(env, caller, path.data.prebuildId));
  return answer(await getPrebuild(env, caller, path.data.prebuildId));
};
