import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, test } from "node:test";
import { apiUrl, done, fromEnv, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import type { components } from "@tumpel/openapi/paths";
import { GuestProtocol, SessionPrebuildLayerSchema } from "@tumpel/schemas";
import { accessCookie, startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { claimTurn, completeTurn, finishTurn, runTurn, storeSnapshot, type TurnOffer } from "./turns.ts";

const run = await startOwnTenantRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

const { personas, secretSets } = await seed(run, profile("session"));
const host = await enrolTestHost(run, "Open");
const channel = host.dial();
after(() => channel.close());
await channel.welcome;

const INSTALLATION_ID = 2001;

const rowsOf = async (sessionId: string): Promise<string[]> => {
  const { tenantId } = must(
    await run.api.GET("/v1/personas/{personaId}", { params: { path: { personaId: personas.agent?.personaId ?? "" } } }),
    "GET /v1/personas/{personaId}",
  );
  const counter = new URL(process.env.TUMPEL_ROW_COUNTER ?? "");
  counter.searchParams.set("tenantId", tenantId);
  counter.searchParams.set("sessionId", sessionId);
  return (await fetch(counter)).json();
};

test("a start writes one row per name and tag, a first turn without a prebuild and a warm turn write 8 rows, and a repeated claim writes none", async () => {
  const personaId = personas.agent?.personaId ?? "";
  await rowsOf(run.prefix);
  const started = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId,
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "First",
        tags: [run.prefix.slice(0, -1), "rows-a", "rows-b"],
      },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = started.session;
  run.ledger.record("Session", sessionId);
  const session = { params: { path: { sessionId } } };
  const first = await channel.next("TurnOffer");
  const tag = "session_record_tags";
  assert.deepEqual(await rowsOf(sessionId), [
    ...["session_records", "session_record_names", tag, tag, tag, "turn_records"],
    "turn_records",
  ]);
  await channel.send({ type: "TurnClaim", turnId: first.turnId, boxId: first.boxId });
  await channel.next("TurnClaimed");
  await channel.send({ type: "TurnRepositoryReady", turnId: first.turnId });
  await finishTurn(first, channel);

  must(
    await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body: { prompt: "Second" } }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  const offer = await channel.next("TurnOffer");
  const send = ["session_records", "turn_records"];
  const offered = ["turn_records"];
  const claimed = ["turn_records", "event_pages"];
  const ended = ["session_records", "turn_records", "event_pages"];
  assert.deepEqual(await rowsOf(sessionId), [...claimed, ...ended, ...send, ...offered]);

  const claim = { type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId } as const;
  await channel.send(claim);
  await channel.next("TurnClaimed");
  assert.deepEqual(await rowsOf(sessionId), claimed);
  await channel.send(claim);
  await channel.next("TurnClaimed");
  assert.deepEqual(await rowsOf(sessionId), []);

  await completeTurn(offer, channel);
  await storeSnapshot(channel);
  assert.deepEqual(await rowsOf(sessionId), ended);

  must(
    await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body: { prompt: "Third" } }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  const failing = await claimTurn(channel);
  await rowsOf(sessionId);
  await channel.send({
    type: "TurnFailed",
    turnId: failing.turnId,
    reason: "HarnessExited",
    detail: "the harness exited",
    failedAt: new Date().toISOString(),
  });
  assert.deepEqual(await rowsOf(sessionId), ended);
  await storeSnapshot(channel);

  const handovers = must(
    await run.api.GET("/v1/sessions/{sessionId}/credential-handovers", session),
    "GET /v1/sessions/{sessionId}/credential-handovers",
  );
  assert.deepEqual(
    handovers.items.map(({ turnId }) => turnId),
    [failing.turnId, offer.turnId, first.turnId],
  );

  done(await run.api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId, boxId: offer.boxId });
});

test("an Owner installs the GitHub App, and an event that fires a trigger while the only host is full starts one session once a box is freed", async () => {
  const { principal } = must(await run.api.GET("/v1/whoami"), "GET /v1/whoami");
  const cookie = await accessCookie(principal.email);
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

  const persona = must(
    await run.api.POST("/v1/personas", {
      body: {
        name: `${run.prefix}whole-host`,
        harness: "ClaudeCode",
        secretSetId: secretSets.agent?.secretSetId ?? "",
        connectorIds: [],
        boxMemoryMib: 16_384,
      },
    }),
    "POST /v1/personas",
  );
  run.ledger.record("Persona", persona.personaId);
  const target = { personaId: persona.personaId, model: "haiku" };
  const filler = must(
    await run.api.POST("/v1/sessions", {
      body: { ...target, repository: "ct-owner/sandbox", prompt: "Fill", tags: [run.prefix.slice(0, -1)] },
    }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", filler.sessionId);
  const filling = await claimTurn(channel);
  assert.equal(filling.sessionId, filler.sessionId);
  assert.equal(filling.credential.gitHubAccounts, undefined);

  const { triggerId } = must(
    await run.api.POST("/v1/triggers", {
      body: {
        ...target,
        name: `${run.prefix}review`,
        source: { kind: "GitHub", event: "pull_request", conditions: [{ field: "action", values: ["opened"] }] },
        prompt: "Review {{number}}",
      },
    }),
    "POST /v1/triggers",
  );
  const body = JSON.stringify({
    action: "opened",
    number: 7,
    installation: { id: INSTALLATION_ID },
    repository: { html_url: "https://github.com/local-user/sandbox" },
  });
  const signature = createHmac("sha256", fromEnv("TUMPEL_GITHUB_WEBHOOK_SECRET")).update(body).digest("hex");
  const deliver = async (name: string) => {
    const delivered = await fetch(new URL("/github/webhook", apiUrl), {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": `${run.prefix}${name}`,
        "x-hub-signature-256": `sha256=${signature}`,
      },
      body,
    });
    assert.equal(delivered.status, 204, await delivered.text());
  };
  const triggered = async () =>
    must(
      await run.api.GET("/v1/sessions", { params: { query: { triggerId, limit: 10 } } }),
      "GET /v1/sessions",
    ).items.map(({ sessionId, state }) => ({ sessionId, state }));

  await deliver("cancelled");
  const [cancelled] = await triggered();
  if (cancelled === undefined) assert.fail("the trigger started no session");
  must(
    await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId: cancelled.sessionId } } }),
    "POST /v1/sessions/{sessionId}/archive",
  );
  await deliver("cancelled");
  assert.deepEqual(await triggered(), []);

  await deliver("review");
  await deliver("review");
  const [queued, ...others] = await triggered();
  if (queued === undefined) assert.fail("the trigger started no session");
  run.ledger.record("Session", queued.sessionId);
  assert.deepEqual({ state: queued.state, others }, { state: "Queued", others: [] });

  await finishTurn(filling, channel);
  const stopped = { params: { path: { sessionId: filler.sessionId } } };
  must(await run.api.POST("/v1/sessions/{sessionId}/stop", stopped), "POST /v1/sessions/{sessionId}/stop");
  const { boxId } = await channel.next("BoxTeardown");
  await channel.send({ type: "BoxGone", sessionId: filler.sessionId, boxId });
  const offer = await claimTurn(channel);
  assert.deepEqual(
    { sessionId: offer.sessionId, prompt: offer.prompt },
    { sessionId: queued.sessionId, prompt: "Review 7" },
  );
  const [account, ...otherAccounts] = offer.credential.gitHubAccounts ?? [];
  if (account === undefined) assert.fail("the offer names no GitHub account");
  assert.deepEqual([account.owner, otherAccounts], ["local-user", []]);
  const fetchToken = () =>
    fetch(account.tokenUrl, { method: "POST", headers: { authorization: `Bearer ${account.tokenCredential}` } });
  const fresh = await fetchToken();
  assert.equal(fresh.status, 200);
  const { accessToken }: components["schemas"]["GitHubAccessToken"] = await fresh.json();
  assert.equal(accessToken, offer.credential.variables.find(({ name }) => name === "GITHUB_TOKEN")?.value);
  await finishTurn(offer, channel);
  assert.equal((await fetchToken()).status, 409);
  await deliver("review");
  assert.deepEqual(await triggered(), [{ sessionId: queued.sessionId, state: "Idle" }]);

  done(
    await run.api.DELETE("/v1/triggers/{triggerId}", { params: { path: { triggerId } } }),
    "DELETE /v1/triggers/{triggerId}",
  );

  const wakeOnOpened = async (prompt: string) =>
    must(
      await run.api.PUT("/v1/sessions/{sessionId}/wake-triggers/{wakeName}", {
        params: { path: { sessionId: queued.sessionId, wakeName: "pr-7" } },
        body: {
          triggers: [
            {
              source: { kind: "GitHub", event: "pull_request", conditions: [{ field: "action", values: ["opened"] }] },
              prompt,
            },
          ],
        },
      }),
      "PUT wake-triggers",
    );
  const eventsAfter = async (query: { afterEventId?: number; event?: "TriggerStartRefused"[] }) =>
    must(await run.api.GET("/v1/events", { params: { query } }), "GET /v1/events");
  await wakeOnOpened("Read {{absent}}");
  const { lastEventId } = await eventsAfter({});
  const rounds = Array.from({ length: 8 }, (_, round) => `replaced-${round}`);
  for (const round of rounds) await Promise.all([wakeOnOpened(`Read {{absent}} ${round}`), deliver(round)]);
  const { events } = await eventsAfter({ afterEventId: lastEventId, event: ["TriggerStartRefused"] });
  const heard = new Set(events.map((event) => ("deliveryId" in event ? event.deliveryId : "")));
  assert.deepEqual(
    rounds.filter((round) => !heard.has(`${run.prefix}${round}`)),
    [],
  );

  must(await run.api.POST("/v1/sessions/{sessionId}/archive", stopped), "POST /v1/sessions/{sessionId}/archive");
  must(
    await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId: queued.sessionId } } }),
    "POST /v1/sessions/{sessionId}/archive",
  );
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId: queued.sessionId, boxId: offer.boxId });
});

test("a turn that boots a prebuild or a retained disk writes 9 rows, and its session reads what the box booted", async () => {
  const layerHost = async (name: string) => {
    const { hostId, dial } = await enrolTestHost(run, "Open", name);
    const on = dial(undefined, {
      guestProtocolOldest: GuestProtocol.Oldest,
      guestProtocolVersion: GuestProtocol.Version,
    });
    after(() => on.close());
    await on.welcome;
    return { on, path: { params: { path: { hostId } } } };
  };
  const place = async (placement: "Open" | "Paused") =>
    must(
      await run.api.PATCH("/v1/hosts/{hostId}", { params: { path: { hostId: host.hostId } }, body: { placement } }),
      "PATCH /v1/hosts/{hostId}",
    );
  await place("Paused");

  const builder = await layerHost("build-host");
  const repository = "local-user/sandbox";
  const { prebuildConfigurationId } = must(
    await run.api.POST("/v1/prebuild-configurations", {
      body: { repository, branch: "main", secretSetIds: [], automaticBuilds: false, rebuildOnBaseImageChange: false },
    }),
    "POST /v1/prebuild-configurations",
  );
  run.ledger.record("PrebuildConfiguration", prebuildConfigurationId);
  await runTurn(builder.on);
  must(await run.api.POST("/v1/hosts/{hostId}/revoke", builder.path), "POST /v1/hosts/{hostId}/revoke");
  const [prebuild] = must(await run.api.GET("/v1/prebuilds"), "GET /v1/prebuilds").items;
  if (prebuild === undefined) assert.fail("the build left no prebuild");

  const persona = must(
    await run.api.POST("/v1/personas", {
      body: {
        name: `${run.prefix}waking`,
        harness: "ClaudeCode",
        secretSetId: secretSets.agent?.secretSetId ?? "",
        connectorIds: [],
        sessionLifecycle: { idleSeconds: 1, suspendedSeconds: 3600, stoppedSeconds: 3600 },
      },
    }),
    "POST /v1/personas",
  );
  run.ledger.record("Persona", persona.personaId);
  const { on, path: waking } = await layerHost("wake-host");
  const { sessionId } = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId: persona.personaId,
        repository,
        model: "haiku",
        prompt: "First",
        tags: [run.prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", sessionId);
  const session = { params: { path: { sessionId } } };
  const reading = async () =>
    SessionPrebuildLayerSchema.parse(
      must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET /v1/sessions/{sessionId}").prebuildLayer,
    );
  const sent = ["session_records", "turn_records"];
  const offered = ["turn_records"];
  const claimed = ["turn_records", "event_pages"];
  const ended = ["session_records", "turn_records", "event_pages"];
  const suspendAndSend = async (offer: TurnOffer, prompt: string): Promise<TurnOffer> => {
    await finishTurn(offer, on);
    const { boxId } = await on.next("BoxSuspend");
    assert.deepEqual((await rowsOf(sessionId)).slice(0, ended.length), ended);
    await on.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
    await on.beat({ sessionIds: [], turnIds: [] });
    await rowsOf(sessionId);
    must(
      await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body: { prompt } }),
      "POST /v1/sessions/{sessionId}/turns",
    );
    return on.next("TurnOffer");
  };

  const first = await on.next("TurnOffer");
  const named = ["session_record_names", "session_record_tags"];
  assert.deepEqual(await rowsOf(sessionId), ["session_records", ...named, "turn_records", ...offered]);
  await on.send({ type: "TurnClaim", turnId: first.turnId, boxId: first.boxId });
  await on.next("TurnClaimed");
  assert.deepEqual(await rowsOf(sessionId), claimed);
  await on.send({
    type: "TurnRepositoryReady",
    turnId: first.turnId,
    prebuildInputDigest: prebuild.key.inputDigest,
  });
  const [layer] = first.prebuildLayers;
  const hit = { layer: "Hit", prebuildId: prebuild.prebuildId, layerDigest: layer?.digest };
  assert.deepEqual(await reading(), hit);
  const checkedOut = await rowsOf(sessionId);
  assert.deepEqual(checkedOut, ["turn_records"]);
  assert.equal([...sent, ...offered, ...claimed, ...checkedOut, ...ended].length, 9);

  const woken = await suspendAndSend(first, "Second");
  assert.deepEqual(await rowsOf(sessionId), [...sent, ...offered]);
  await on.send({ type: "TurnClaim", turnId: woken.turnId, boxId: woken.boxId, retainedDisk: true });
  await on.next("TurnClaimed");
  assert.deepEqual(await rowsOf(sessionId), claimed);
  assert.deepEqual(await reading(), hit);
  await on.send({ type: "TurnRepositoryReady", turnId: woken.turnId });
  await on.beat({ sessionIds: [sessionId], turnIds: [woken.turnId] });
  const diskKept = await rowsOf(sessionId);
  assert.deepEqual(diskKept, ["session_records"]);
  assert.equal([...sent, ...offered, ...claimed, ...diskKept, ...ended].length, 9);

  must(
    await run.api.PUT("/v1/prebuild-configurations/{prebuildConfigurationId}/status", {
      params: { path: { prebuildConfigurationId } },
      body: { status: "Inactive" },
    }),
    "PUT /v1/prebuild-configurations/{prebuildConfigurationId}/status",
  );
  const fresh = await suspendAndSend(woken, "Third");
  assert.deepEqual(await reading(), hit);
  await on.send({ type: "TurnClaim", turnId: fresh.turnId, boxId: fresh.boxId });
  await on.next("TurnClaimed");
  const absent = await reading();
  assert.equal(absent.layer === "None" ? absent.reason : absent.layer, "Inactive");

  await finishTurn(fresh, on);
  must(await run.api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  assert.deepEqual(await reading(), absent);
  for (const boxId of [woken.boxId, fresh.boxId]) {
    const discard = await on.next("BoxDiscard");
    assert.deepEqual({ sessionId: discard.sessionId, boxId: discard.boxId }, { sessionId, boxId });
    await on.send({ type: "BoxGone", sessionId, boxId });
  }
  must(await run.api.POST("/v1/hosts/{hostId}/revoke", waking), "POST /v1/hosts/{hostId}/revoke");
  await place("Open");
});
