import type { DispatchGitHubAccountSchema, GitHubAccessTokenSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { gitHubAccountHolder, turnBearer, turnToken } from "./connector-oauth.ts";
import type { GitHubAnswer, Installation, InstallationToken } from "./github.ts";
import { json, problem } from "./http.ts";

type DispatchGitHubAccount = z.infer<typeof DispatchGitHubAccountSchema>;

const RUNNING_STATES = ["Running", "Unknown"];

export const gitHubAccounts = async (
  key: CryptoKey,
  endpoint: string,
  tenantId: string,
  turnId: string,
  installations: Installation[],
  sessionOwner: string,
): Promise<DispatchGitHubAccount[]> => {
  const own = sessionOwner.toLowerCase();
  const owners = installations.map(({ accountLogin }) => accountLogin.toLowerCase());
  return Promise.all(
    [own, ...owners.filter((owner) => owner !== own)].map(async (owner) => ({
      owner,
      tokenUrl: `${endpoint}/v1/turns/${encodeURIComponent(turnId)}/github-tokens/${owner}`,
      tokenCredential: await turnToken(key, tenantId, turnId, gitHubAccountHolder(owner)),
    })),
  );
};

export interface GitHubTokenSources {
  key: CryptoKey;
  turnState: (tenantId: string, turnId: string) => Promise<string | null>;
  installationOn: (tenantId: string, owner: string) => Promise<Installation | null>;
  mint: (installationId: number) => Promise<GitHubAnswer<InstallationToken>>;
}

export const fetchGitHubToken = async (
  request: Request,
  turnId: string,
  owner: string,
  sources: GitHubTokenSources,
): Promise<Response> => {
  const bearer = await turnBearer(request, sources.key, turnId, gitHubAccountHolder(owner), `GitHub account ${owner}`);
  if (bearer instanceof Response) return bearer;
  const state = await sources.turnState(bearer.tenantId, turnId);
  if (state === null || !RUNNING_STATES.includes(state)) {
    return problem(409, {
      code: "ConnectorTurnNotRunning",
      title: "Turn not running",
      detail: `turn ${turnId} is not running, so it fetches no GitHub token`,
      fix: "Send a new turn; each turn's box gets its own GitHub credentials",
    });
  }
  const installation = await sources.installationOn(bearer.tenantId, owner);
  if (installation?.status !== "Active") {
    return problem(409, {
      code: "ConnectorDisconnected",
      title: "GitHub account not connected",
      detail: `the GitHub App is ${installation === null ? "no longer installed" : "suspended"} on ${owner}`,
      fix: `Connect GitHub for ${owner}, or unsuspend the App there, then run the command again`,
    });
  }
  const minted = await sources.mint(installation.installationId);
  if (!minted.ok) {
    return problem(503, {
      code: "ConnectorRefreshFailed",
      title: "GitHub token not minted",
      detail: `${minted.detail}, for the installation on ${owner}`,
      fix: "Run the command again, and check https://www.githubstatus.com if it keeps failing",
    });
  }
  const { token, expiresAt } = minted.value;
  return json({ accessToken: token, expiresAt } satisfies z.infer<typeof GitHubAccessTokenSchema>);
};
