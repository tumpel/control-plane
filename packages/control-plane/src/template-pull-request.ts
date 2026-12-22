import type { PrebuildTemplatePullRequestSchema } from "@tumpel/schemas";
import { z } from "zod";
import { callGitHub, type Fetch, type GitHubAnswer, type GitHubRepository, repositoryUrl } from "./github.ts";
import { DEVCONTAINER_CONFIGS, readBranchTree } from "./prebuild-inputs.ts";
import type { PrebuildTemplateVersion } from "./template-catalog.ts";

export type PrebuildTemplatePullRequest = z.infer<typeof PrebuildTemplatePullRequestSchema>;

export const TEMPLATE_PATH = ".devcontainer/devcontainer.json";

const API_MEDIA_TYPE = "application/vnd.github+json";
const SHA = z.string().regex(/^[0-9a-f]{40}$/);
const ShaSchema = z.object({ sha: SHA });
const RefSchema = z.object({ object: z.object({ sha: SHA }) });
const CommitSchema = z.object({ sha: SHA, tree: z.object({ sha: SHA }), message: z.string() });
const COMMIT_PREFIX = "chore: add the tumpel ";
const PullSchema = z.object({
  number: z.number().int().min(1),
  html_url: z.url(),
  state: z.enum(["open", "closed"]),
  merged_at: z.string().nullable(),
  base: z.object({ ref: z.string() }),
});
const PullsSchema = z.array(PullSchema);

type Pull = z.infer<typeof PullSchema>;

export type Opened =
  | { kind: "Opened"; pullRequest: PrebuildTemplatePullRequest }
  | { kind: "Exists"; path: string }
  | { kind: "BranchNotFound"; detail: string }
  | { kind: "OtherBase"; pullRequest: PrebuildTemplatePullRequest }
  | { kind: "Edited"; branch: string }
  | { kind: "Refused"; detail: string };

const hex = (digest: ArrayBuffer): string =>
  [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export const templateBranch = async (target: string): Promise<string> =>
  `tumpel/prebuild-setup-${hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(target))).slice(0, 16)}`;

export type Read =
  | { kind: "Read"; pullRequest: PrebuildTemplatePullRequest }
  | { kind: "None" }
  | { kind: "Refused"; detail: string };

const repositoryPath = (api: string, target: GitHubRepository): string =>
  `${api}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`;

const call = <T>(
  fetcher: Fetch,
  token: string,
  method: "GET" | "POST" | "PATCH",
  url: string,
  body: unknown,
  schema: z.ZodType<T>,
  name: string,
): Promise<GitHubAnswer<T>> =>
  callGitHub(fetcher, { method, url, accept: API_MEDIA_TYPE, bearer: token, body }, schema, name);

const answerOf = (target: GitHubRepository, branch: string, pull: Pull): PrebuildTemplatePullRequest => ({
  repository: repositoryUrl(target),
  branch,
  baseBranch: pull.base.ref,
  pullRequestNumber: pull.number,
  url: pull.html_url,
  state: pull.merged_at !== null ? "Merged" : pull.state === "open" ? "Open" : "Closed",
});

const pullsOf = (
  api: string,
  target: GitHubRepository,
  branch: string,
  state: "open" | "all",
  base: string | null,
): string =>
  `${repositoryPath(api, target)}/pulls?head=${encodeURIComponent(`${target.owner}:${branch}`)}${base === null ? "" : `&base=${encodeURIComponent(base)}`}&state=${state}&sort=created&direction=desc&per_page=1`;

const describe = (template: PrebuildTemplateVersion, replaced: string[]) => {
  const name = `${template.prebuildTemplateId} prebuild template, version ${template.prebuildTemplateVersion}`;
  return {
    title: `chore: add the tumpel ${name}`,
    message: `${COMMIT_PREFIX}${name}`,
    body: [
      `Adds the tumpel ${name} as ${TEMPLATE_PATH}. ${template.summary}`,
      ...(replaced.length > 0 ? [`It replaces the existing ${replaced.join(" and ")}.`] : []),
      "Edit the commands in this pull request if the repository needs more, then merge it and onboard the repository for prebuilds.",
    ].join("\n\n"),
  };
};

export const openTemplatePullRequest = async (
  fetcher: Fetch,
  api: string,
  token: string,
  target: GitHubRepository,
  request: { template: PrebuildTemplateVersion; replace: boolean; branch: string },
): Promise<Opened> => {
  const inputs = await readBranchTree(fetcher, api, target, token, request.branch);
  if (inputs.kind === "BranchNotFound") return inputs;
  if (inputs.kind !== "Read") return { kind: "Refused", detail: inputs.detail };
  const branch = await templateBranch(request.branch);
  const open = await call(
    fetcher,
    token,
    "GET",
    pullsOf(api, target, branch, "open", null),
    null,
    PullsSchema,
    "pull request list",
  );
  if (!open.ok) return { kind: "Refused", detail: open.detail };
  const [current] = open.value;
  if (current !== undefined && current.base.ref !== request.branch) {
    return { kind: "OtherBase", pullRequest: answerOf(target, branch, current) };
  }
  const existing = DEVCONTAINER_CONFIGS.filter((path) => inputs.files.some((file) => file.path === path));
  const [held] = existing;
  if (held !== undefined && !request.replace) return { kind: "Exists", path: held };
  const base = repositoryPath(api, target);
  const text = describe(request.template, existing);
  const removed = existing.filter((path) => path !== TEMPLATE_PATH);
  const ref = await call(fetcher, token, "GET", `${base}/git/ref/heads/${branch}`, null, RefSchema, "git ref");
  if (!ref.ok && ref.status !== 404) return { kind: "Refused", detail: ref.detail };
  const parent = ref.ok
    ? await call(fetcher, token, "GET", `${base}/git/commits/${ref.value.object.sha}`, null, CommitSchema, "git commit")
    : { ok: true as const, value: { sha: inputs.headSha, tree: { sha: inputs.treeSha }, message: COMMIT_PREFIX } };
  if (!parent.ok) return { kind: "Refused", detail: parent.detail };
  if (!parent.value.message.startsWith(COMMIT_PREFIX)) return { kind: "Edited", branch };
  const tree = await call(
    fetcher,
    token,
    "POST",
    `${base}/git/trees`,
    {
      base_tree: parent.value.tree.sha,
      tree: [
        { path: TEMPLATE_PATH, mode: "100644", type: "blob", content: request.template.devcontainer },
        ...removed.map((path) => ({ path, mode: "100644", type: "blob", sha: null })),
      ],
    },
    ShaSchema,
    "git tree",
  );
  if (!tree.ok) return { kind: "Refused", detail: tree.detail };
  const commit = await call(
    fetcher,
    token,
    "POST",
    `${base}/git/commits`,
    { message: text.message, tree: tree.value.sha, parents: [parent.value.sha] },
    ShaSchema,
    "git commit",
  );
  if (!commit.ok) return { kind: "Refused", detail: commit.detail };
  const moved = ref.ok
    ? await call(
        fetcher,
        token,
        "PATCH",
        `${base}/git/refs/heads/${branch}`,
        { sha: commit.value.sha, force: false },
        RefSchema,
        "git ref",
      )
    : await call(
        fetcher,
        token,
        "POST",
        `${base}/git/refs`,
        { ref: `refs/heads/${branch}`, sha: commit.value.sha },
        RefSchema,
        "git ref",
      );
  if (!moved.ok) return { kind: "Refused", detail: moved.detail };
  const pull =
    current === undefined
      ? await call(
          fetcher,
          token,
          "POST",
          `${base}/pulls`,
          { title: text.title, body: text.body, head: branch, base: request.branch },
          PullSchema,
          "pull request",
        )
      : await call(
          fetcher,
          token,
          "PATCH",
          `${base}/pulls/${current.number}`,
          { title: text.title, body: text.body },
          PullSchema,
          "pull request",
        );
  if (!pull.ok) return { kind: "Refused", detail: pull.detail };
  return { kind: "Opened", pullRequest: answerOf(target, branch, pull.value) };
};

export const readTemplatePullRequest = async (
  fetcher: Fetch,
  api: string,
  token: string,
  target: GitHubRepository,
  baseBranch: string,
): Promise<Read> => {
  const branch = await templateBranch(baseBranch);
  const pulls = await call(
    fetcher,
    token,
    "GET",
    pullsOf(api, target, branch, "all", baseBranch),
    null,
    PullsSchema,
    "pull request list",
  );
  if (!pulls.ok) return { kind: "Refused", detail: pulls.detail };
  const [newest] = pulls.value;
  if (newest === undefined) return { kind: "None" };
  return { kind: "Read", pullRequest: answerOf(target, branch, newest) };
};
