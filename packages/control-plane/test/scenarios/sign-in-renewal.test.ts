import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, mock, suite, test } from "node:test";
import { OAuthErrorSchema, OAuthTokenSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { request } from "./harness/server.ts";
import { World } from "./harness/world.ts";

type Token = z.infer<typeof OAuthTokenSchema>;

const DASHBOARD_CLIENT = "tumpel-dashboard";
const DASHBOARD_CALLBACK = "https://app.scenario.test/auth/callback";
const EMAIL = "renewal@example.test";
const CSRF_COOKIE = "__Host-tumpel_connect";
const ACCESS_TTL_MS = 3_600_000;
const REFRESH_TTL_MS = 2_592_000_000;

suite("a dashboard sign-in renews in the background and ends only on a revoke or reuse", () => {
  let world: World;
  let signedUp: Token;

  const form = (body: Record<string, string>) => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });

  const authorize = async (): Promise<{ consentAt: URL; verifier: string }> => {
    const verifier = randomBytes(32).toString("base64url");
    const ask = new URLSearchParams({
      response_type: "code",
      client_id: DASHBOARD_CLIENT,
      redirect_uri: DASHBOARD_CALLBACK,
      state: "renewal",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const consentAt = new URL((await world.request(`/oauth/authorize?${ask}`)).headers.get("location") ?? "");
    return { consentAt, verifier };
  };

  const approve = async ({ consentAt, verifier }: { consentAt: URL; verifier: string }): Promise<Token> => {
    const page = await world.request(`${consentAt.pathname}${consentAt.search}`, { headers: world.browser(EMAIL) });
    assert.equal(page.status, 200);
    const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.ok(cookie.startsWith(`${CSRF_COOKIE}=`));
    const html = await page.text();
    const field = (name: string): string => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] ?? "";
    const consented = await world.request(consentAt.pathname, {
      method: "POST",
      headers: { ...world.browser(EMAIL), cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        request: field("request"),
        csrf: field("csrf"),
        tenant: /<select[^>]*name="tenant"[^>]*><option value="([^"]+)"/.exec(html)?.[1] ?? "",
        action: "approve",
      }).toString(),
    });
    assert.equal(consented.status, 303);
    const code = new URL(consented.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const issued = await world.request(
      "/oauth/token",
      form({
        grant_type: "authorization_code",
        client_id: DASHBOARD_CLIENT,
        code,
        code_verifier: verifier,
        redirect_uri: DASHBOARD_CALLBACK,
      }),
    );
    assert.equal(issued.status, 200);
    return OAuthTokenSchema.parse(await issued.json());
  };

  const signIn = async (): Promise<Token> => approve(await authorize());

  const renew = (refreshToken: string) =>
    world.request(
      "/oauth/token",
      form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: DASHBOARD_CLIENT }),
    );

  const renewed = async (refreshToken: string): Promise<Token> => {
    const answer = await renew(refreshToken);
    assert.equal(answer.status, 200);
    return OAuthTokenSchema.parse(await answer.json());
  };

  const refusal = async (refreshToken: string): Promise<string> =>
    OAuthErrorSchema.parse(await (await renew(refreshToken)).json()).error;

  const whoami = async (accessToken: string): Promise<number> =>
    (await world.request("/v1/whoami", { headers: { authorization: `Bearer ${accessToken}` } })).status;

  before(async () => {
    world = await World.open();
    world.db.sql.exec(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at, first_party) VALUES (?, ?, ?, ?, 1) ON CONFLICT (client_id) DO UPDATE SET client_name = excluded.client_name, redirect_uris = excluded.redirect_uris, first_party = 1",
      DASHBOARD_CLIENT,
      "the tumpel dashboard",
      JSON.stringify([DASHBOARD_CALLBACK]),
      Date.now(),
    );
    const pending = await authorize();
    const page = await world.request(`${pending.consentAt.pathname}${pending.consentAt.search}`, {
      headers: world.browser(EMAIL),
    });
    assert.match(await page.text(), /id="signup"/);
    for (const name of ["Renewal", "Renewal spare"]) {
      assert.equal((await world.postJson("/v1/tenants", { name }, world.browser(EMAIL))).status, 200);
    }
    signedUp = await approve(pending);
  });

  after(() => world.close());

  test("a first renewal stays within 14 rows written and a replay within 5", async () => {
    const beforeFirst = world.db.sql.rowsWritten;
    await renewed(signedUp.refresh_token);
    const beforeReplay = world.db.sql.rowsWritten;
    await renewed(signedUp.refresh_token);
    assert.deepEqual([beforeReplay - beforeFirst, world.db.sql.rowsWritten - beforeReplay], [14, 5]);
  });

  test("a lost answer, then a replay after the access token expired, gets the same successor and renews on", async () => {
    const signedIn = await signIn();
    await renew(signedIn.refresh_token);
    await world.tick(ACCESS_TTL_MS);
    assert.equal(await whoami(signedIn.access_token), 401);
    const replayed = await renewed(signedIn.refresh_token);
    assert.equal(await whoami(replayed.access_token), 200);
    const next = await renewed(replayed.refresh_token);
    assert.equal(await whoami(next.access_token), 200);
  });

  test("two overlapping renewals of one token answer the same refresh token, and the next renewal works", async () => {
    const signedIn = await signIn();
    const [first, second] = await Promise.all([renewed(signedIn.refresh_token), renewed(signedIn.refresh_token)]);
    assert.equal(first?.refresh_token, second?.refresh_token);
    assert.notEqual(first?.access_token, second?.access_token);
    const next = await renewed(first?.refresh_token ?? "");
    assert.equal(await whoami(next.access_token), 200);
  });

  test("an abandoned renewal that commits after the next tab saved the successor leaves that successor live", async (t) => {
    const signedIn = await signIn();
    const batch = world.db.batch.bind(world.db);
    let reach = (): void => undefined;
    let release = (): void => undefined;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = t.mock.method(world.db, "batch", async (statements: Parameters<typeof batch>[0]) => {
      if (held.mock.callCount() === 0) {
        reach();
        await released;
      }
      return batch(statements);
    });
    const renewing = () =>
      request(
        `${world.origin}/oauth/token`,
        form({ grant_type: "refresh_token", refresh_token: signedIn.refresh_token, client_id: DASHBOARD_CLIENT }),
      );
    const abandoned = renewing();
    await reached;
    const saved = OAuthTokenSchema.parse(await (await renewing()).json());
    release();
    await abandoned;
    held.mock.restore();
    await world.settle();
    const next = await renewed(saved.refresh_token);
    assert.equal(await whoami(next.access_token), 200);
  });

  test("a replay after the successor was used revokes the grant", async () => {
    const signedIn = await signIn();
    const successor = await renewed(signedIn.refresh_token);
    const next = await renewed(successor.refresh_token);
    assert.equal(await refusal(signedIn.refresh_token), "invalid_grant");
    assert.equal(await whoami(next.access_token), 401);
    assert.equal(await refusal(next.refresh_token), "invalid_grant");
  });

  test("an explicit revoke ends the grant", async () => {
    const signedIn = await signIn();
    const successor = await renewed(signedIn.refresh_token);
    const revoked = await world.request(
      "/oauth/revoke",
      form({ token: successor.refresh_token, client_id: DASHBOARD_CLIENT }),
    );
    assert.equal(revoked.status, 200);
    assert.equal(await whoami(successor.access_token), 401);
    assert.equal(await refusal(successor.refresh_token), "invalid_grant");
    assert.equal(await refusal(signedIn.refresh_token), "invalid_grant");
  });

  test("an answer lost a minute before the refresh token expires is recovered after the boundary", async () => {
    const signedIn = await signIn();
    mock.timers.setTime(Date.now() + REFRESH_TTL_MS - 60_000);
    const lost = await renewed(signedIn.refresh_token);
    mock.timers.setTime(Date.now() + 120_000);
    const replayed = await renewed(signedIn.refresh_token);
    assert.equal(replayed.refresh_token, lost.refresh_token);
    assert.equal(await whoami(replayed.access_token), 200);
  });
});
