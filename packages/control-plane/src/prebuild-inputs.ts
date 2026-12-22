import { z } from "zod";
import { callGitHub, type Fetch, type GitHubRepository } from "./github.ts";
import { GitHubCommitSchema } from "./github-schemas.ts";

export const DEVCONTAINER_DIRECTORY = ".devcontainer";
export const DEVCONTAINER_FILE = ".devcontainer.json";
export const TOOLCHAIN_FILES = ["rust-toolchain.toml", ".nvmrc", ".python-version"];
export const DEVCONTAINER_CONFIGS = [`${DEVCONTAINER_DIRECTORY}/devcontainer.json`, DEVCONTAINER_FILE];

const API_MEDIA_TYPE = "application/vnd.github+json";

export interface InputFile {
  path: string;
  blobSha: string;
}

export type BranchTree =
  | { kind: "Read"; headSha: string; treeSha: string; files: InputFile[] }
  | { kind: "BranchNotFound"; detail: string }
  | { kind: "Truncated"; detail: string }
  | { kind: "Unreadable"; detail: string };

export type DefaultBranch = { kind: "Branch"; branch: string } | { kind: "Unreadable"; detail: string };

const encoder = new TextEncoder();

const hex = (digest: ArrayBuffer): string =>
  [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const byteOrder = (a: string, b: string): number => {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
};

export const inputDigest = async (files: readonly InputFile[]): Promise<string> => {
  const lines = [...files]
    .sort((a, b) => byteOrder(a.path, b.path))
    .map((file) => `${file.path}\0${file.blobSha}\n`);
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(lines.join(""))));
};

const globPattern = (glob: string): RegExp => {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] ?? "";
    if (glob.startsWith("**/", index)) {
      source += "(?:.*/)?";
      index += 2;
    } else if (glob.startsWith("**", index)) {
      source += ".*";
      index += 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
};

export const keyFiles = (files: readonly InputFile[], patterns: readonly string[]): InputFile[] => {
  const matched = new Set<string>();
  for (const pattern of patterns) {
    const removes = pattern.startsWith("!");
    const glob = globPattern(removes ? pattern.slice(1) : pattern);
    for (const file of files) {
      if (!glob.test(file.path)) continue;
      if (removes) matched.delete(file.path);
      else matched.add(file.path);
    }
  }
  return files.filter((file) => matched.has(file.path)).sort((a, b) => byteOrder(a.path, b.path));
};

export const configFile = (files: readonly InputFile[]): InputFile | undefined =>
  DEVCONTAINER_CONFIGS.flatMap((path) => files.filter((file) => file.path === path))[0];

const RepositorySchema = z.object({ default_branch: z.string().min(1) });
const TreeSchema = z.object({
  tree: z.array(z.object({ path: z.string(), type: z.string(), sha: z.string() })),
  truncated: z.boolean(),
});

const read = <T>(fetcher: Fetch, url: string, token: string, schema: z.ZodType<T>, name: string) =>
  callGitHub(fetcher, { method: "GET", url, accept: API_MEDIA_TYPE, bearer: token, body: null }, schema, name);

const unreadable = (target: GitHubRepository, detail: string): { kind: "Unreadable"; detail: string } => ({
  kind: "Unreadable",
  detail: `${detail}; check that the token reads ${target.owner}/${target.name}`,
});

const repositoryBase = (api: string, target: GitHubRepository): string =>
  `${api}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`;

export const readDefaultBranch = async (
  fetcher: Fetch,
  api: string,
  target: GitHubRepository,
  token: string,
): Promise<DefaultBranch> => {
  const described = await read(fetcher, repositoryBase(api, target), token, RepositorySchema, "repository");
  if (!described.ok) return unreadable(target, described.detail);
  return { kind: "Branch", branch: described.value.default_branch };
};

const MISSING_REF = [404, 422];

export const readBranchTree = async (
  fetcher: Fetch,
  api: string,
  target: GitHubRepository,
  token: string,
  branch: string,
): Promise<BranchTree> => {
  const base = repositoryBase(api, target);
  const head = await read(
    fetcher,
    `${base}/commits/${encodeURIComponent(branch)}`,
    token,
    GitHubCommitSchema,
    "commit",
  );
  if (!head.ok && MISSING_REF.includes(head.status)) {
    return { kind: "BranchNotFound", detail: `${target.owner}/${target.name} has no branch ${branch}` };
  }
  if (!head.ok) return unreadable(target, head.detail);
  const tree = await read(
    fetcher,
    `${base}/git/trees/${head.value.commit.tree.sha}?recursive=1`,
    token,
    TreeSchema,
    "git tree",
  );
  if (!tree.ok) return unreadable(target, tree.detail);
  if (tree.value.truncated) {
    return {
      kind: "Truncated",
      detail: `GitHub truncated the tree of ${target.owner}/${target.name} at ${head.value.sha}, so its key files cannot be listed`,
    };
  }
  const files = tree.value.tree
    .filter((entry) => entry.type === "blob")
    .map((entry) => ({ path: entry.path, blobSha: entry.sha }));
  return { kind: "Read", headSha: head.value.sha, treeSha: head.value.commit.tree.sha, files };
};

const BlobSchema = z.object({ content: z.string(), encoding: z.literal("base64") });

const decoder = new TextDecoder();

export type BlobText = { kind: "Text"; text: string } | { kind: "Unreadable"; detail: string };

export const readBlobText = async (
  fetcher: Fetch,
  api: string,
  target: GitHubRepository,
  token: string,
  file: InputFile,
): Promise<BlobText> => {
  const blob = await read(
    fetcher,
    `${repositoryBase(api, target)}/git/blobs/${file.blobSha}`,
    token,
    BlobSchema,
    "git blob",
  );
  if (!blob.ok) return unreadable(target, `${blob.detail}, reading ${file.path}`);
  const bytes = Uint8Array.from(atob(blob.value.content.replace(/\s/g, "")), (char) => char.charCodeAt(0));
  return { kind: "Text", text: decoder.decode(bytes) };
};

export const gitBlobSha = async (text: string): Promise<string> => {
  const content = encoder.encode(text);
  const header = encoder.encode(`blob ${content.length}\0`);
  const bytes = new Uint8Array(header.length + content.length);
  bytes.set(header);
  bytes.set(content, header.length);
  return hex(await crypto.subtle.digest("SHA-1", bytes));
};
