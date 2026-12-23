import assert from "node:assert/strict";
import { test } from "node:test";
import type { Installation } from "./github.ts";
import { fetchGitHubToken, type GitHubTokenSources, gitHubAccounts } from "./github-tokens.ts";

const INSTALLATIONS: Installation[] = [
  { installationId: 1, accountLogin: "Second-Org", status: "Active" },
  { installationId: 2, accountLogin: "Octo", status: "Active" },
];

const key = await crypto.subtle.importKey(
  "raw",
  crypto.getRandomValues(new Uint8Array(32)),
  { name: "HMAC", hash: "SHA-256" },
  false,
  ["sign", "verify"],
);

const [octo, second] = await gitHubAccounts(key, "https://api.test", "tenant-1", "turn-1", INSTALLATIONS, "octo");
if (octo === undefined || second === undefined) throw new Error("the turn reaches two accounts");

const SOURCES: GitHubTokenSources = {
  key,
  turnState: async (tenantId, turnId) => (tenantId === "tenant-1" && turnId === "turn-1" ? "Running" : null),
  installationOn: async (_, owner) =>
    INSTALLATIONS.find(({ accountLogin }) => accountLogin.toLowerCase() === owner.toLowerCase()) ?? null,
  mint: async (installationId) => ({
    ok: true,
    value: { token: `ghs_${installationId}`, expiresAt: "2026-12-23T02:00:00Z" },
  }),
};

const asked = async (
  credential: string | null,
  turnId: string,
  owner: string,
  sources: Partial<GitHubTokenSources> = {},
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const headers: Record<string, string> = credential === null ? {} : { authorization: `Bearer ${credential}` };
  const request = new Request("https://api.test", { method: "POST", headers });
  const response = await fetchGitHubToken(request, turnId, owner, { ...SOURCES, ...sources });
  return { status: response.status, body: await response.json() };
};

test("a turn's grant names the session's own account first and every other one after it", () => {
  assert.deepEqual(
    [octo, second].map(({ owner, tokenUrl }) => ({ owner, tokenUrl })),
    [
      { owner: "octo", tokenUrl: "https://api.test/v1/turns/turn-1/github-tokens/octo" },
      { owner: "second-org", tokenUrl: "https://api.test/v1/turns/turn-1/github-tokens/second-org" },
    ],
  );
});

test("a running turn mints a token for a second account, also while its host is out of touch", async () => {
  const minted = { status: 200, body: { accessToken: "ghs_1", expiresAt: "2026-12-23T02:00:00Z" } };
  assert.deepEqual(await asked(second.tokenCredential, "turn-1", "Second-Org"), minted);
  const unknown = { turnState: async () => "Unknown" };
  assert.deepEqual(await asked(second.tokenCredential, "turn-1", "second-org", unknown), minted);
});

test("a missing credential and one of another account or turn are refused", async () => {
  for (const refused of [
    await asked(null, "turn-1", "octo"),
    await asked(octo.tokenCredential, "turn-1", "second-org"),
    await asked(octo.tokenCredential, "turn-2", "octo"),
  ])
    assert.deepEqual([refused.status, refused.body.code], [401, "ConnectorTurnTokenRefused"]);
});

test("a turn that ended fetches no token", async () => {
  const ended = await asked(octo.tokenCredential, "turn-1", "octo", { turnState: async () => "Completed" });
  assert.deepEqual([ended.status, ended.body.code], [409, "ConnectorTurnNotRunning"]);
});

test("an account the App left or is suspended on is disconnected", async () => {
  const left = await asked(octo.tokenCredential, "turn-1", "octo", { installationOn: async () => null });
  assert.deepEqual([left.status, left.body.code], [409, "ConnectorDisconnected"]);
  const suspended = await asked(octo.tokenCredential, "turn-1", "octo", {
    installationOn: async () => ({ installationId: 2, accountLogin: "Octo", status: "Suspended" }),
  });
  assert.deepEqual([suspended.status, suspended.body.code], [409, "ConnectorDisconnected"]);
});

test("a mint GitHub refuses answers with GitHub's reason", async () => {
  const refused = await asked(octo.tokenCredential, "turn-1", "octo", {
    mint: async () => ({ ok: false, status: 502, detail: "GitHub answered 502 Bad Gateway" }),
  });
  assert.deepEqual([refused.status, refused.body.code], [503, "ConnectorRefreshFailed"]);
  assert.match(String(refused.body.detail), /GitHub answered 502 Bad Gateway/);
});
