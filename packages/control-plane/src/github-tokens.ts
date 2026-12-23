import {
  type ConnectorAccessTokenSchema,
  type DispatchGitHubAccountSchema,
  GitHubTokenPathSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { gitHubAccountHolder, TURN_TOKEN_PURPOSE, turnBearer, turnToken, turnTokenRefused } from "./connector-oauth.ts";
import {
  AGENT_SCOPE,
  type GitHubAnswer,
  type Installation,
  type InstallationToken,
  mintInstallationWideToken,
} from "./github.ts";
import { appKey, installationOn } from "./github-store.ts";
import { json, problem } from "./http.ts";
import type { Env } from "./index";
import { keyStoreOf } from "./key-store.ts";
import { tenantApi } from "./tenant-api.ts";

type DispatchGitHubAccount = z.infer<typeof DispatchGitHubAccountSchema>;

const TOKEN_PATH = /^\/v1\/turns\/([^/]+)\/github-tokens\/([^/]+)$/;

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
  return json({ accessToken: token, expiresAt } satisfies z.infer<typeof ConnectorAccessTokenSchema>);
};

export const handleGitHubTokens = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const match = request.method === "POST" ? TOKEN_PATH.exec(url.pathname) : null;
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
      return mintInstallationWideToken(
        (input, init) => fetch(input, init),
        env.GITHUB_API_ORIGIN,
        app,
        installationId,
        Date.now(),
        AGENT_SCOPE,
      );
    },
  });
};
