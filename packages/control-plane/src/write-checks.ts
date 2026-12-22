import { type GitHubUser, REPOSITORY_TOKEN, tokenUser } from "./github.ts";
import { defaultEntry } from "./harness-catalog.ts";
import { problem } from "./http.ts";
import type { Env } from "./index.ts";
import { checkFiles, type PersonaFileWrite, type StoredFile, storeFiles } from "./persona-files.ts";

interface PersonaCheck {
  harness: string;
  files: PersonaFileWrite[];
}

export const personaFiles = async (
  env: Env,
  tenantId: string,
  check: PersonaCheck,
  operation: string,
): Promise<{ ok: true; value: StoredFile[] } | { ok: false; response: Response }> => {
  const entry = defaultEntry(check.harness);
  if (entry === undefined) {
    return {
      ok: false,
      response: problem(422, {
        code: "HarnessNotInCatalog",
        title: "Harness not in the catalog",
        detail: `${operation} names ${check.harness}, which the catalog does not list`,
        fix: "Name a harness the harness catalog lists",
      }),
    };
  }
  const checked = await checkFiles(entry, check.files, operation);
  if (!checked.ok) return { ok: false, response: problem(422, checked.problem) };
  const stored = await storeFiles(env.STORE, tenantId, checked.files, operation);
  if (!stored.ok) return { ok: false, response: problem(422, stored.problem) };
  return { ok: true, value: stored.files };
};

type TokenUserRead = { ok: true; user: GitHubUser | null } | { ok: false; response: Response };

export const repositoryTokenUser = async (
  env: Env,
  secrets: readonly { kind: string; name: string; value?: string }[],
  operation: string,
): Promise<TokenUserRead> => {
  const token = secrets.find((member) => member.kind === "Variable" && member.name === REPOSITORY_TOKEN);
  if (token?.value === undefined) return { ok: true, user: null };
  const read = await tokenUser((url, init) => fetch(url, init), env.GITHUB_API_ORIGIN, token.value);
  if (read.ok) return { ok: true, user: read.value };
  return {
    ok: false,
    response: problem(400, {
      code: "InvalidRequest",
      title: "GitHub token refused",
      detail: `${operation} refused the value of member ${REPOSITORY_TOKEN}: ${read.detail}`,
      fix: `Write a ${REPOSITORY_TOKEN} that GitHub accepts; the box commits as its GitHub user`,
    }),
  };
};

export const noRelease = (): Response =>
  problem(404, {
    code: "NoRelease",
    title: "No release published",
    detail: "the release bucket of this stage holds no current.json",
    fix: "Publish a release with the release workflow, then try again",
  });
