import assert from "node:assert/strict";
import { after, test } from "node:test";
import { apiUrl, must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

const INSTALLATION_ID = 2001;

test("an Owner creates the GitHub App, installs it on an account and lists the repositories it covers", async () => {
  const { principal } = must(await run.api.GET("/v1/whoami"), "GET /v1/whoami");
  const signedIn = await fetch(new URL(`/cdn-cgi/access/sign-in?email=${encodeURIComponent(principal.email)}`, apiUrl));
  const [cookie = ""] = signedIn.headers.getSetCookie().map((header) => header.split(";")[0]);
  const page = (path: string): Promise<Response> => fetch(new URL(path, apiUrl), { headers: { cookie } });

  const missing = must(await run.api.GET("/v1/github-connection"), "GET /v1/github-connection");
  assert.equal(missing.app.state, "AppMissing");
  const setup = await page("/github/app/setup");
  assert.equal(setup.status, 200);
  const manifestState = /action="[^"]*\?state=([^"&]+)"/.exec(await setup.text())?.[1] ?? "";
  const created = await page(`/github/app/created?code=manifest-code&state=${manifestState}`);
  assert.equal(created.status, 200, await created.text());
  const ready = must(await run.api.GET("/v1/github-connection"), "GET /v1/github-connection");
  assert.deepEqual(ready.app, { state: "Ready", appSlug: "tumpel-local" });

  const started = must(await run.api.POST("/v1/github-connection/start"), "POST /v1/github-connection/start");
  const installState = new URL(started.installUrl).searchParams.get("state") ?? "";
  const installed = await page(
    `/github/app/installed?${new URLSearchParams({ installation_id: String(INSTALLATION_ID), setup_action: "install", code: "user-code", state: installState })}`,
  );
  run.ledger.record("GitHubInstallation", String(INSTALLATION_ID));
  assert.equal(installed.status, 200, await installed.text());

  const installations = must(
    await run.api.GET("/v1/github-connection/installations"),
    "GET /v1/github-connection/installations",
  );
  assert.deepEqual(
    installations.items.map(({ installationId, accountLogin, accountType, status }) => ({
      installationId,
      accountLogin,
      accountType,
      status,
    })),
    [{ installationId: INSTALLATION_ID, accountLogin: "local-user", accountType: "User", status: "Active" }],
  );
  const repositories = must(
    await run.api.GET("/v1/github-connection/repositories"),
    "GET /v1/github-connection/repositories",
  );
  assert.deepEqual(
    repositories.items.map(({ owner, name, defaultBranch }) => ({ owner, name, defaultBranch })),
    [{ owner: "local-user", name: "sandbox", defaultBranch: "main" }],
  );
});
