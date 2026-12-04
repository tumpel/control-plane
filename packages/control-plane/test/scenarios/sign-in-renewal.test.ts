import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { OAuthClientSchema, OAuthErrorSchema, OAuthTokenSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

const CALLBACK = "https://client.example.test/callback";
const HOUR_MS = 3_600_000;

test("a sign-in whose renewal answer was lost renews again across access-token expiry, and a revoke still ends it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const email = "renewal@example.test";
  const { tenantId } = await world.signUp("Renewal", email);
  const form = (body: Record<string, string>, headers: Record<string, string> = {}) => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(body).toString(),
  });
  const client = OAuthClientSchema.parse(
    await (await world.postJson("/oauth/register", { redirect_uris: [CALLBACK], client_name: "renewal" })).json(),
  );
  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: CALLBACK,
    state: "renewal",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  const consent = new URL((await world.request(`/oauth/authorize?${authorize}`)).headers.get("location") ?? "");
  const csrf = randomBytes(32).toString("base64url");
  const approved = await world.request(
    consent.pathname,
    form(
      { request: consent.searchParams.get("request") ?? "", csrf, tenant: tenantId, action: "approve" },
      { ...world.browser(email), cookie: `__Host-tumpel_connect=${csrf}` },
    ),
  );
  const code = new URL(approved.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const signedIn = OAuthTokenSchema.parse(
    await (
      await world.request(
        "/oauth/token",
        form({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: client.client_id,
          redirect_uri: CALLBACK,
        }),
      )
    ).json(),
  );
  const renew = (refreshToken: string) =>
    world.request(
      "/oauth/token",
      form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id }),
    );
  const whoami = async (accessToken: string): Promise<number> =>
    (await world.request("/v1/whoami", { headers: { authorization: `Bearer ${accessToken}` } })).status;

  await world.tick(HOUR_MS);
  assert.equal(await whoami(signedIn.access_token), 401);
  assert.equal((await renew(signedIn.refresh_token)).status, 200);
  const renewed = OAuthTokenSchema.parse(await (await renew(signedIn.refresh_token)).json());
  assert.equal(await whoami(renewed.access_token), 200);

  await world.tick(HOUR_MS);
  const later = OAuthTokenSchema.parse(await (await renew(renewed.refresh_token)).json());
  assert.equal(await whoami(later.access_token), 200);

  const revoked = await world.request(
    "/oauth/revoke",
    form({ token: later.refresh_token, client_id: client.client_id }),
  );
  assert.equal(revoked.status, 200);
  assert.equal(await whoami(later.access_token), 401);
  const refused = await renew(later.refresh_token);
  assert.equal(OAuthErrorSchema.parse(await refused.json()).error, "invalid_grant");
});
