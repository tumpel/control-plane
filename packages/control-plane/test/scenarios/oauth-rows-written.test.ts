import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { OAuthClientSchema, OAuthErrorSchema, OAuthTokenSchema, WhoamiSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

test("OAuth and device grants preserve central rows written and refuse expired codes", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const email = "oauth-owner@example.test";
  const browser = world.browser(email);
  const signedUp = await world.postJson("/v1/tenants", { name: "OAuth" }, browser);
  assert.equal(signedUp.status, 200, await signedUp.clone().text());
  const { tenantId } = WhoamiSchema.parse(await signedUp.json()).tenant;

  const redirectUri = "https://client.example.test/callback";
  let before = world.db.sql.rowsWritten;
  const registered = await world.postJson("/oauth/register", { client_name: "Scenario", redirect_uris: [redirectUri] });
  assert.equal(registered.status, 201, await registered.clone().text());
  const { client_id: clientId } = OAuthClientSchema.parse(await registered.json());
  assert.equal(world.db.sql.rowsWritten - before, 7, "register");

  const verifier = "a".repeat(43);
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  const authorizeCode = async (): Promise<string> => {
    let before = world.db.sql.rowsWritten;
    const redirected = await world.request(`/oauth/authorize?${authorize}`);
    assert.equal(redirected.status, 303, await redirected.clone().text());
    assert.equal(world.db.sql.rowsWritten - before, 2, "authorize");
    const consent = new URL(redirected.headers.get("location") ?? "");
    const page = await world.request(`${consent.pathname}${consent.search}`, { headers: browser });
    assert.equal(page.status, 200, await page.clone().text());
    const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const csrf = cookie.slice("__Host-tumpel_connect=".length);
    assert.ok(cookie.startsWith("__Host-tumpel_connect=") && csrf);
    before = world.db.sql.rowsWritten;
    const approved = await world.request(consent.pathname, {
      method: "POST",
      headers: { ...browser, cookie },
      body: new URLSearchParams({
        request: consent.searchParams.get("request") ?? "",
        csrf,
        tenant: tenantId,
        action: "approve",
      }),
    });
    assert.equal(approved.status, 303, await approved.clone().text());
    assert.equal(world.db.sql.rowsWritten - before, 4, "consent");
    const code = new URL(approved.headers.get("location") ?? "").searchParams.get("code");
    assert.ok(code);
    return code;
  };
  const exchange = (code: string): Promise<Response> =>
    world.request("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        code,
      }),
    });

  const code = await authorizeCode();
  before = world.db.sql.rowsWritten;
  const exchanged = await exchange(code);
  assert.equal(exchanged.status, 200, await exchanged.clone().text());
  const tokens = OAuthTokenSchema.parse(await exchanged.json());
  assert.equal(world.db.sql.rowsWritten - before, 11, "exchange");

  before = world.db.sql.rowsWritten;
  const refreshed = await world.request("/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    }),
  });
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  assert.notEqual(OAuthTokenSchema.parse(await refreshed.json()).refresh_token, tokens.refresh_token);
  assert.equal(world.db.sql.rowsWritten - before, 14, "refresh");

  const expiring = await authorizeCode();
  await world.tick(120_000);
  before = world.db.sql.rowsWritten;
  const expired = await exchange(expiring);
  assert.equal(expired.status, 400, await expired.clone().text());
  const error = OAuthErrorSchema.parse(await expired.json());
  assert.equal(error.error, "invalid_grant");
  assert.match(error.error_description ?? "", /expired/);
  assert.equal(world.db.sql.rowsWritten - before, 1, "expired exchange");

  before = world.db.sql.rowsWritten;
  const { bearer } = await world.device(tenantId, email);
  assert.equal(world.db.sql.rowsWritten - before, 18, "device grant");
  const signedIn = await world.request("/v1/whoami", { headers: bearer });
  assert.equal(signedIn.status, 200, await signedIn.clone().text());
  assert.equal(WhoamiSchema.parse(await signedIn.json()).principal.email, email);
});
