import { type Devcontainer, type Finding, readDevcontainer } from "./devcontainer.ts";
import type { Fetch, GitHubRepository } from "./github.ts";
import type { Toolchain } from "./guest-toolchains.ts";
import { type InputFile, inputDigest, keyFiles } from "./input-digest.ts";
import { configFile, gitBlobSha, readBlobText, readBranchTree, TOOLCHAIN_FILES } from "./prebuild-inputs.ts";
import { TEMPLATE_PATH } from "./template-pull-request.ts";
import { toolchainFindings } from "./toolchain-files.ts";

export type Supplied = { path: string; text: string } | null;

export type BranchConfig =
  | {
      kind: "Read";
      headSha: string;
      path: string;
      devcontainer: Devcontainer;
      findings: Finding[];
      keyFiles: InputFile[];
      inputDigest: string;
    }
  | { kind: "Missing"; headSha: string }
  | { kind: "BranchNotFound"; detail: string }
  | { kind: "Truncated"; detail: string }
  | { kind: "Unreadable"; detail: string };

type ConfigText =
  | { kind: "Text"; path: string; text: string }
  | { kind: "Unreadable"; detail: string }
  | { kind: "Missing" };

const configText = async (
  files: readonly InputFile[],
  supplied: Supplied,
  read: (file: InputFile) => Promise<ConfigText>,
): Promise<ConfigText> => {
  if (supplied !== null) return { kind: "Text", ...supplied };
  const file = configFile(files);
  return file === undefined ? { kind: "Missing" } : read(file);
};

export const readBranchConfig = async (
  fetcher: Fetch,
  api: string,
  target: GitHubRepository,
  token: string,
  branch: string,
  supplied: Supplied,
  toolchains: Readonly<Record<Toolchain, string>>,
): Promise<BranchConfig> => {
  const tree = await readBranchTree(fetcher, api, target, token, branch);
  if (tree.kind !== "Read") return tree;
  const read = async (file: InputFile) => ({
    ...(await readBlobText(fetcher, api, target, token, file)),
    path: file.path,
  });
  const config = await configText(tree.files, supplied, read);
  if (config.kind === "Missing") return { kind: "Missing", headSha: tree.headSha };
  if (config.kind === "Unreadable") return config;
  const files =
    supplied === null
      ? tree.files
      : [
          ...tree.files.filter((file) => file.path !== TEMPLATE_PATH),
          { path: TEMPLATE_PATH, blobSha: await gitBlobSha(supplied.text) },
        ];
  const toolchainTexts = await Promise.all(
    tree.files.filter((file) => TOOLCHAIN_FILES.includes(file.path)).map((file) => read(file)),
  );
  const unreadable = toolchainTexts.find((text) => text.kind === "Unreadable");
  if (unreadable?.kind === "Unreadable") return unreadable;
  const devcontainer = readDevcontainer(config.text, config.path);
  const matched = devcontainer.cacheKey === null ? [] : keyFiles(files, devcontainer.cacheKey);
  return {
    kind: "Read",
    headSha: tree.headSha,
    path: config.path,
    devcontainer,
    findings: [
      ...devcontainer.findings,
      ...toolchainFindings(
        toolchainTexts.flatMap((text) => (text.kind === "Text" ? [{ path: text.path, text: text.text }] : [])),
        toolchains,
      ),
    ],
    keyFiles: matched,
    inputDigest: await inputDigest(matched),
  };
};
