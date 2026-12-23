import { type DispatchGitHubAccountSchema, type GitHubAccessTokenSchema, GitHubTokenPathSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { TURN_TOKEN_PURPOSE, turnBearer, turnToken, turnTokenRefused } from "./connector-oauth.ts";
import { AGENT_SCOPE, type Installation, mintInstallationWideToken } from "./github.ts";
import { appKey, installationOn } from "./github-store.ts";
import { decodedSegment, json, problem } from "./http.ts";
import { bearerOf } from "./identity";
import type { Env } from "./index";
import { keyStoreOf } from "./key-store.ts";
import { nameCall, nameSender } from "./rate-limit.ts";
import { tenantApi } from "./tenant-api.ts";

const TOKEN_PATH = /^\/v1\/turns\/(?<turnId>[^/]+)\/github-tokens\/(?<owner>[^/]+)$/d;

const holderOf = (boxId: string, owner: string): string => `github/${boxId}/${owner.toLowerCase()}`;

export const gitHubAccounts = async (
  key: CryptoKey,
  endpoint: string,
  tenantId: string,
  turnId: string,
  boxId: string,
  installations: Installation[],
  sessionOwner: string,
): Promise<z.infer<typeof DispatchGitHubAccountSchema>[]> => {
  const own = sessionOwner.toLowerCase();
  const owners = installations.map(({ accountLogin }) => accountLogin.toLowerCase());
  return Promise.all(
    [own, ...owners.filter((owner) => owner !== own)].map(async (owner) => ({
      owner,
      tokenUrl: `${endpoint}/v1/turns/${encodeURIComponent(turnId)}/github-tokens/${owner}`,
      tokenCredential: `${boxId}.${await turnToken(key, tenantId, turnId, holderOf(boxId, owner))}`,
    })),
  );
};

export const handleGitHubTokens = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  const match = request.method === "POST" ? TOKEN_PATH.exec(url.pathname) : null;
  if (match === null) return null;
  nameCall(env, request, match);
  const path = GitHubTokenPathSchema.safeParse({
    turnId: decodedSegment(match[1] ?? ""),
    owner: decodedSegment(match[2] ?? ""),
  });
  if (!path.success) return turnTokenRefused("the request names no turn and GitHub account");
  const { turnId, owner } = path.data;
  const keyStore = keyStoreOf(env);
  const [boxId = "", ...credential] = bearerOf(request).split(".");
  const bearer = await turnBearer(
    credential.join("."),
    await keyStore.signingKey(TURN_TOKEN_PURPOSE),
    turnId,
    holderOf(boxId, owner),
    `GitHub account ${owner}`,
  );
  if (bearer instanceof Response) return bearer;
  nameSender(env, { tenantId: bearer.tenantId, turnId });
  const { admission } = await tenantApi(env.TENANT, bearer.tenantId).call("turnInBox", { turnId, boxId });
  if (admission === "Refused")
    return turnTokenRefused(`turn ${turnId} no longer runs in the box that holds this token`);
  if (admission === "NotRunning") {
    return problem(409, {
      code: "ConnectorTurnNotRunning",
      title: "Turn not running",
      detail: `turn ${turnId} is not running, so it fetches no GitHub token`,
      fix: "Send a new turn; each turn's box gets its own GitHub credentials",
    });
  }
  const installation = await installationOn(env.DB, bearer.tenantId, owner);
  if (installation?.status !== "Active") {
    return problem(409, {
      code: "ConnectorDisconnected",
      title: "GitHub account not connected",
      detail: `the GitHub App is ${installation === null ? "no longer installed" : "suspended"} on ${owner}`,
      fix: `Connect GitHub for ${owner}, or unsuspend the App there, then run the command again`,
    });
  }
  const app = await appKey(env.DB, keyStore);
  if (app === null) {
    throw new Error(
      `tenant ${bearer.tenantId} holds GitHub installation ${installation.installationId}, and the stage holds no GitHub App; create it again and connect GitHub`,
    );
  }
  const minted = await mintInstallationWideToken(
    (input, init) => fetch(input, init),
    env.GITHUB_API_ORIGIN,
    app,
    installation.installationId,
    Date.now(),
    AGENT_SCOPE,
  );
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
