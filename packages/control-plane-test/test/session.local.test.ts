import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { apiUrl, done, fromEnv, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import type { components, paths } from "@tumpel/openapi/paths";
import { GuestProtocol, SessionPrebuildLayerSchema, TurnPageSchema } from "@tumpel/schemas";
import createClient from "openapi-fetch";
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

const statusesOf = async () =>
  must(
    await run.api.GET("/v1/session-statuses", { params: { query: { tag: [run.prefix.slice(0, -1)], limit: 50 } } }),
    "GET /v1/session-statuses",
  ).items;

const statusOf = async (sessionId: string) => {
  const status = (await statusesOf()).find((each) => each.sessionId === sessionId);
  if (status === undefined) assert.fail(`session ${sessionId} has no status`);
  return status;
};

test("a session runs its turn on the test host, snapshots its box and ends archived", async () => {
  const started = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "Say hello",
        tags: [run.prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = started.session;
  run.ledger.record("Session", sessionId);
  const session = { params: { path: { sessionId } } };

  const offer = await channel.next("TurnOffer");
  assert.deepEqual({ sessionId: offer.sessionId, turnId: offer.turnId }, { sessionId, turnId: started.turn.turnId });
  await channel.send({ type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId });
  await channel.next("TurnClaimed");
  const lines = [
    JSON.stringify({ type: "user", text: "Say hello" }),
    JSON.stringify({ type: "assistant", text: "Hello" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Hello" }),
  ];
  await channel.send({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: offer.lastLineSeq + 1, lines });
  await channel.send({
    type: "TurnComplete",
    turnId: offer.turnId,
    lastLineSeq: offer.lastLineSeq + lines.length,
    completedAt: new Date().toISOString(),
  });

  await storeSnapshot(channel);

  const turn = must(
    await run.api.GET("/v1/turns/{turnId}", { params: { path: { turnId: offer.turnId } } }),
    "GET /v1/turns/{turnId}",
  );
  assert.equal(turn.state, "Completed");
  const transcript = must(
    await run.api.GET("/v1/sessions/{sessionId}/transcript", session),
    "GET /v1/sessions/{sessionId}/transcript",
  );
  if (transcript.form !== "Raw") assert.fail(`the transcript reads ${transcript.form}`);
  assert.deepEqual(
    transcript.lines.map(({ text }) => text),
    lines,
  );

  const archived = must(
    await run.api.POST("/v1/sessions/{sessionId}/archive", session),
    "POST /v1/sessions/{sessionId}/archive",
  );
  assert.deepEqual([archived.state, archived.name], ["Archived", started.session.name]);
  const named = await run.api.GET("/v1/sessions/{sessionId}", {
    params: { path: { sessionId: archived.name ?? "" } },
  });
  assert.equal(named.response.status, 404);
  const discard = await channel.next("BoxDiscard");
  assert.deepEqual({ sessionId: discard.sessionId, boxId: discard.boxId }, { sessionId, boxId: offer.boxId });
  await channel.send({ type: "BoxGone", sessionId, boxId: offer.boxId });
});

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
  assert.equal([...send, ...offered, ...claimed, ...ended].length, 8);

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

test("a config plan refuses to drop a persona with a queued session, and drops it once the session is archived", async () => {
  const persona = must(
    await run.api.POST("/v1/personas", {
      body: {
        name: `${run.prefix}dropped`,
        harness: "ClaudeCode",
        secretSetId: secretSets.agent?.secretSetId ?? "",
        connectorIds: [],
      },
    }),
    "POST /v1/personas",
  );
  run.ledger.record("Persona", persona.personaId);
  const started = must(
    await run.api.POST("/v1/sessions", {
      body: { personaId: persona.personaId, repository: "ct-owner/sandbox", prompt: "Wait for a host" },
    }),
    "POST /v1/sessions",
  );
  const { sessionId, state } = started.session;
  assert.equal(state, "Queued");

  const plan = () =>
    run.api.POST("/v1/tenant-config/plan", {
      body: { config: { personas: [], secretSets: [], hosts: [] }, files: [], expiryValues: [], secretValues: [] },
    });
  const refused = await plan();
  assert.equal(refused.response.status, 422);
  assert.match(
    refused.error?.detail ?? "",
    new RegExp(`delete persona ${persona.name} .* it is still used by session ${sessionId},`),
  );

  must(
    await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId } } }),
    "POST /v1/sessions/{sessionId}/archive",
  );
  const { changes } = must(await plan(), "POST /v1/tenant-config/plan");
  assert.ok(changes.some((change) => change.action === "Delete" && change.name === persona.name));
});

test("a stopped session takes its scheduled turn from its snapshot, and is archived after its last trigger goes", async () => {
  const persona = must(
    await run.api.POST("/v1/personas", {
      body: {
        name: `${run.prefix}lifecycle`,
        harness: "ClaudeCode",
        secretSetId: secretSets.agent?.secretSetId ?? "",
        connectorIds: [],
        sessionLifecycle: { idleSeconds: 1, suspendedSeconds: 1, stoppedSeconds: 1 },
      },
    }),
    "POST /v1/personas",
  );
  run.ledger.record("Persona", persona.personaId);
  const target = { personaId: persona.personaId, model: "haiku" };
  const started = must(
    await run.api.POST("/v1/sessions", {
      body: { ...target, repository: "ct-owner/sandbox", prompt: "First", tags: [run.prefix.slice(0, -1)] },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = started.session;
  run.ledger.record("Session", sessionId);

  const armAndStop = async (name: string, at: Date) => {
    const offer = await channel.next("TurnOffer");
    await channel.send({ type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId });
    await channel.next("TurnClaimed");
    const trigger = must(
      await run.api.POST("/v1/triggers", {
        body: {
          ...target,
          name: `${run.prefix}${name}`,
          source: { kind: "Schedule", when: { kind: "At", at: at.toISOString() } },
          prompt: "Wake up",
          sessionId,
        },
      }),
      "POST /v1/triggers",
    );
    const lines = [
      JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done" }),
    ];
    await channel.send({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: offer.lastLineSeq + 1, lines });
    await channel.send({
      type: "TurnComplete",
      turnId: offer.turnId,
      lastLineSeq: offer.lastLineSeq + lines.length,
      completedAt: new Date().toISOString(),
    });
    await storeSnapshot(channel);
    const { boxId } = await channel.next("BoxSuspend");
    await channel.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
    await channel.next("BoxTeardown");
    await channel.send({ type: "BoxGone", sessionId, boxId });
    return { offer, trigger };
  };

  const { trigger: first } = await armAndStop("wake", new Date(Date.now() + 10_000));
  const { offer: wake, trigger: last } = await armAndStop("last", new Date(Date.now() + 3_600_000));
  assert.deepEqual(
    { sessionId: wake.sessionId, prompt: wake.prompt, snapshots: wake.snapshots.length },
    { sessionId, prompt: "Wake up", snapshots: 1 },
  );

  const session = { params: { path: { sessionId } } };
  const turns = must(await run.api.GET("/v1/sessions/{sessionId}/turns", session), "GET turns");
  const senders = TurnPageSchema.parse(turns).items.map(({ sender }) => sender);
  assert.deepEqual(
    senders.map((sender) => (sender?.kind === "Trigger" ? sender.triggerId : sender?.kind)),
    [first.triggerId, "Person"],
  );
  await setTimeout(2000);
  assert.equal(must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET session").state, "Stopped");
  done(
    await run.api.DELETE("/v1/triggers/{triggerId}", { params: { path: { triggerId: last.triggerId } } }),
    "DELETE /v1/triggers/{triggerId}",
  );
  let state = "Stopped";
  for (let attempt = 1; attempt <= 10 && state !== "Archived"; attempt += 1) {
    await setTimeout(attempt * 100);
    state = must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET session").state;
  }
  assert.equal(state, "Archived");
});

test("turns that wait behind another each run on the model they were sent with", async () => {
  const started = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "First",
        tags: [run.prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = started.session;
  run.ledger.record("Session", sessionId);
  const session = { params: { path: { sessionId } } };
  for (const body of [
    { prompt: "Second", model: "sonnet" },
    { prompt: "Third" },
    { prompt: "Fourth", model: "opus" },
  ]) {
    must(
      await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body }),
      "POST /v1/sessions/{sessionId}/turns",
    );
  }

  const setWakes = (triggers: components["schemas"]["WakeTrigger"][]) =>
    run.api.PUT("/v1/sessions/{sessionId}/wake-triggers/{wakeName}", {
      params: { path: { sessionId, wakeName: "pr-1" } },
      body: { triggers },
    });
  const event = { event: "status" as const, conditions: [] };
  const set = must(await setWakes([{ source: { kind: "GitHub", ...event }, prompt: "Read it" }]), "PUT wake-triggers");
  const refused = await setWakes([{ source: { kind: "Connector", connectorId: "none", ...event }, prompt: "Read it" }]);
  const wakes = must(
    await run.api.GET("/v1/triggers", { params: { query: { sessionId, limit: 10 } } }),
    "GET /v1/triggers",
  );
  assert.deepEqual([refused.response.status, wakes.items], [404, set.triggers]);
  const view = must(await run.api.GET("/v1/sessions/{sessionId}/view", session), "GET /v1/sessions/{sessionId}/view");
  assert.deepEqual([view.session.sessionId, view.turns.items.length, view.triggers], [sessionId, 4, wakes]);
  const uncounted = must(
    await run.api.GET("/v1/sessions", { params: { query: { limit: 1, withTotal: false } } }),
    "GET /v1/sessions",
  );
  assert.deepEqual([uncounted.items[0]?.sessionId, uncounted.total], [sessionId, undefined]);

  const first = await claimTurn(channel);
  const status = await statusOf(sessionId);
  const running = must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET /v1/sessions/{sessionId}");
  assert.deepEqual(
    [status.label, status.state, status.lastTurn.turnId, status.lastTurn.state, status.waitingTurns],
    [running.name, "Running", running.lastTurn.turnId, "Offered", 3],
  );
  await finishTurn(first, channel);
  const second = await runTurn(channel);
  const fourth = await runTurn(channel);
  assert.deepEqual([first.model, second.model, fourth.model], ["haiku", "sonnet", "opus"]);
  assert.match(second.prompt, /Second[\s\S]*Third/);
  assert.equal(fourth.prompt, "Fourth");
  const read = must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET /v1/sessions/{sessionId}");
  assert.equal(read.model, "opus");

  const idle = await statusOf(sessionId);
  must(
    await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body: { prompt: "Fifth" } }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  const resumed = await statusOf(sessionId);
  assert.deepEqual([idle.state, resumed.state, resumed.waitingTurns], ["Idle", "Running", 0]);
  assert.ok(Date.parse(resumed.enteredAt) > Date.parse(idle.enteredAt));
  await runTurn(channel);

  must(await run.api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId, boxId: fourth.boxId });
});

test("a turn sent without a model runs the persona's model until a send names one", async () => {
  const { personaId = "", name = "" } = personas.agent ?? {};
  must(
    await run.api.PUT("/v1/personas/{personaId}", {
      params: { path: { personaId } },
      body: {
        name,
        connectorIds: [],
        files: [
          {
            source: "Inline",
            path: ".claude/settings.json",
            mediaType: "application/json",
            content: Buffer.from(JSON.stringify({ model: "sonnet" })).toString("base64"),
          },
        ],
      },
    }),
    "PUT /v1/personas/{personaId}",
  );
  const started = must(
    await run.api.POST("/v1/sessions", {
      body: { personaId, repository: "ct-owner/sandbox", prompt: "First", tags: [run.prefix.slice(0, -1)] },
    }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", started.sessionId);
  const session = { params: { path: { sessionId: started.sessionId } } };
  must(
    await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body: { prompt: "Second" } }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  must(
    await run.api.PUT("/v1/personas/{personaId}", {
      params: { path: { personaId } },
      body: {
        name,
        connectorIds: [],
        files: [
          {
            source: "Inline",
            path: ".claude/settings.json",
            mediaType: "application/json",
            content: Buffer.from(JSON.stringify({ model: "opus" })).toString("base64"),
          },
        ],
      },
    }),
    "PUT /v1/personas/{personaId}",
  );
  const first = await runTurn(channel);
  const second = await runTurn(channel);
  must(
    await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body: { prompt: "Third", model: "haiku" } }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  const third = await runTurn(channel);
  must(
    await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body: { prompt: "Fourth" } }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  const fourth = await runTurn(channel);
  assert.deepEqual(
    [started.model, first.model, second.model, third.model, fourth.model],
    ["sonnet", "sonnet", "opus", "haiku", "haiku"],
  );

  must(await run.api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId: started.sessionId, boxId: fourth.boxId });
});

test("a crew's work reads its goal and work item, and stays without a crew once the crew is deleted", async () => {
  const personaId = personas.agent?.personaId ?? "";
  const spineItem = "https://github.com/ct-owner/sandbox/issues/7";
  const { sessionId } = must(
    await run.api.POST("/v1/sessions", {
      body: { personaId, repository: "ct-owner/sandbox", model: "haiku", prompt: "Lead the work", spineItem },
    }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", sessionId);
  const session = { params: { path: { sessionId } } };
  const { boxId } = await runTurn(channel);
  const read = must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET /v1/sessions/{sessionId}");
  assert.equal(read.spineItem, spineItem);

  const { crewId } = must(
    await run.api.POST("/v1/crews", {
      body: {
        name: `${run.prefix}crew`,
        foremanPersonaId: personaId,
        members: [{ personaId, description: "Builds" }],
        picker: { kind: "Foreman" },
      },
    }),
    "POST /v1/crews",
  );
  run.ledger.record("Crew", crewId);
  const subscribe = (crew: string) =>
    run.api.POST("/v1/subscriptions", {
      body: {
        sessionId,
        crewId: crew,
        spineItem,
        prompt: "The plan",
        goal: "The issue is closed",
        events: ["TurnCompleted"],
        crewTags: [],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
  const refused = await subscribe("no-such-crew");
  assert.equal(refused.response.status, 404);
  assert.match(refused.error?.detail ?? "", /no crew no-such-crew/);
  const { subscriptionId } = must(await subscribe(crewId), "POST /v1/subscriptions");

  const listed = async () => {
    const query = { params: { query: { crewId } } };
    const { items } = must(await run.api.GET("/v1/subscriptions", query), "GET /v1/subscriptions");
    return items.map(({ subscriptionId, goal, spineItem }) => ({ subscriptionId, goal, spineItem }));
  };
  assert.deepEqual(await listed(), [{ subscriptionId, goal: "The issue is closed", spineItem }]);

  await run.ledger.remove(run.api, "Crew", crewId);
  assert.deepEqual(await listed(), []);
  const kept = must(
    await run.api.GET("/v1/subscriptions/{subscriptionId}", { params: { path: { subscriptionId } } }),
    "GET /v1/subscriptions/{subscriptionId}",
  );
  assert.deepEqual([kept.crewId, kept.spineItem, kept.state], [undefined, spineItem, "Active"]);

  must(await run.api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId, boxId });
});

test("a turn edits sessions in bulk and reads one outcome per distinct session in request order", async () => {
  const personaId = personas.agent?.personaId ?? "";
  must(
    await run.api.PATCH("/v1/personas/{personaId}", { params: { path: { personaId } }, body: { tumpelMcp: true } }),
    "PATCH /v1/personas/{personaId}",
  );
  const start = async (prompt: string) => {
    const { session } = must(
      await run.api.POST("/v1/sessions", {
        body: { personaId, repository: "ct-owner/sandbox", model: "haiku", prompt, tags: [run.prefix.slice(0, -1)] },
      }),
      "POST /v1/sessions",
    );
    run.ledger.record("Session", session.sessionId);
    return claimTurn(channel);
  };
  const idle = await start("Finish");
  await finishTurn(idle, channel);
  const running = await start("Keep running");

  const connector = running.credential.connectors.find(({ connectorId }) => connectorId === "tumpel");
  if (connector === undefined) assert.fail("the offer carries no tumpel connector");
  const traded = await fetch(connector.tokenUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${connector.tokenCredential}` },
  });
  assert.equal(traded.status, 200);
  const { accessToken }: components["schemas"]["ConnectorAccessToken"] = await traded.json();
  const turn = createClient<paths>({ baseUrl: apiUrl, headers: { authorization: `Bearer ${accessToken}` } });

  const setNone = async (sessionId: string) => {
    const path = { sessionId, wakeName: "pr-1" };
    const set = await turn.PUT("/v1/sessions/{sessionId}/wake-triggers/{wakeName}", {
      params: { path },
      body: { triggers: [] },
    });
    return set.response.status;
  };
  assert.deepEqual([await setNone(running.sessionId), await setNone(idle.sessionId)], [200, 403]);

  const unknown = "00000000-0000-4000-8000-000000000000";
  const sessionIds = [idle.sessionId, unknown, running.sessionId, idle.sessionId];
  const tags = [run.prefix.slice(0, -1), "ct-bulk"];
  const tagged = must(
    await turn.POST("/v1/sessions/bulk-edit", { body: { sessionIds, edit: { kind: "SetTags", tags } } }),
    "POST /v1/sessions/bulk-edit",
  );
  assert.deepEqual(
    tagged.results.map((result) => [
      result.sessionId,
      result.kind === "Edited" ? result.session.tags.toSorted() : result.problem.code,
    ]),
    [
      [idle.sessionId, tags.toSorted()],
      [unknown, "NotFound"],
      [running.sessionId, tags.toSorted()],
    ],
  );

  const archived = must(
    await turn.POST("/v1/sessions/bulk-edit", { body: { sessionIds, edit: { kind: "Archive" } } }),
    "POST /v1/sessions/bulk-edit",
  );
  assert.deepEqual(
    archived.results.map((result) => [
      result.sessionId,
      result.kind === "Edited" ? result.session.state : result.problem.code,
    ]),
    [
      [idle.sessionId, "Archived"],
      [unknown, "NotFound"],
      [running.sessionId, "SessionNotStopped"],
    ],
  );
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId: idle.sessionId, boxId: idle.boxId });

  await finishTurn(running, channel);
  must(
    await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId: running.sessionId } } }),
    "POST /v1/sessions/{sessionId}/archive",
  );
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId: running.sessionId, boxId: running.boxId });
});

test("a start and a warm session that nobody names a model for both wait for a newer host and run there", async () => {
  const { personaId = "", name = "" } = personas.agent ?? {};
  must(
    await run.api.PUT("/v1/personas/{personaId}", {
      params: { path: { personaId } },
      body: {
        name,
        connectorIds: [],
        files: [
          {
            source: "Inline",
            path: ".claude/settings.json",
            mediaType: "application/json",
            content: Buffer.from(JSON.stringify({ model: "sonnet" })).toString("base64"),
          },
        ],
      },
    }),
    "PUT /v1/personas/{personaId}",
  );
  const warm = must(
    await run.api.POST("/v1/sessions", {
      body: { personaId, repository: "ct-owner/sandbox", prompt: "First", tags: [run.prefix.slice(0, -1)] },
    }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", warm.sessionId);
  const before = await runTurn(channel);
  assert.equal(before.model, "sonnet");
  must(
    await run.api.PUT("/v1/personas/{personaId}", {
      params: { path: { personaId } },
      body: { name, connectorIds: [], files: [] },
    }),
    "PUT /v1/personas/{personaId}",
  );
  must(
    await run.api.POST("/v1/sessions/{sessionId}/turns", {
      params: { path: { sessionId: warm.sessionId } },
      body: { prompt: "Second" },
    }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  const queued = must(
    await run.api.POST("/v1/sessions", {
      body: { personaId, repository: "ct-owner/sandbox", prompt: "Only", tags: [run.prefix.slice(0, -1)] },
    }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", queued.sessionId);
  assert.deepEqual({ state: queued.state, model: queued.model }, { state: "Queued", model: undefined });
  assert.deepEqual(
    (await statusesOf()).map(({ sessionId, state }) => ({ sessionId, state })),
    [
      { sessionId: queued.sessionId, state: "Queued" },
      { sessionId: warm.sessionId, state: "Idle" },
    ],
  );

  const newer = await enrolTestHost(run, "Open", "newer-host");
  const newest = newer.dial(undefined, {
    guestProtocolOldest: GuestProtocol.Oldest,
    guestProtocolVersion: GuestProtocol.Version,
  });
  after(() => newest.close());
  const suspend = await channel.next("BoxSuspend");
  assert.deepEqual(
    { sessionId: suspend.sessionId, boxId: suspend.boxId },
    { sessionId: warm.sessionId, boxId: before.boxId },
  );
  await channel.send({ type: "BoxSuspended", sessionId: suspend.sessionId, boxId: suspend.boxId, diskBytes: 1024 });
  const offers = [await runTurn(newest), await runTurn(newest)];
  assert.deepEqual(
    new Map(offers.map((offer) => [offer.sessionId, "model" in offer])),
    new Map([
      [queued.sessionId, false],
      [warm.sessionId, false],
    ]),
  );
  const discard = await channel.next("BoxDiscard");
  assert.deepEqual(
    { sessionId: discard.sessionId, boxId: discard.boxId },
    { sessionId: warm.sessionId, boxId: before.boxId },
  );

  for (const { sessionId, boxId } of offers) {
    must(
      await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId } } }),
      "POST /v1/sessions/{sessionId}/archive",
    );
    await newest.next("BoxDiscard");
    await newest.send({ type: "BoxGone", sessionId, boxId });
  }
  must(
    await run.api.POST("/v1/hosts/{hostId}/revoke", { params: { path: { hostId: newer.hostId } } }),
    "POST /v1/hosts/{hostId}/revoke",
  );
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
  const offer = await runTurn(channel);
  assert.deepEqual(
    { sessionId: offer.sessionId, prompt: offer.prompt },
    { sessionId: queued.sessionId, prompt: "Review 7" },
  );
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

test("a turn waits while its host has no slot, and a host that refused it gets it once more after a box goes", async () => {
  const start = async (prompt: string) => {
    const { session } = must(
      await run.api.POST("/v1/sessions", {
        body: {
          personaId: personas.agent?.personaId ?? "",
          repository: "ct-owner/sandbox",
          model: "haiku",
          prompt,
          tags: [run.prefix.slice(0, -1)],
        },
      }),
      "POST /v1/sessions",
    );
    run.ledger.record("Session", session.sessionId);
    return session;
  };
  const refuse = async () => {
    const { turnId } = await channel.next("TurnOffer");
    await channel.send({
      type: "TurnFailed",
      turnId,
      reason: "PoolExhausted",
      detail: "all 2 TAP devices of this host are held by boxes",
      failedAt: new Date().toISOString(),
    });
    return turnId;
  };
  const turns = async (sessionId: string) =>
    must(
      await run.api.GET("/v1/sessions/{sessionId}/turns", { params: { path: { sessionId } } }),
      "GET /v1/sessions/{sessionId}/turns",
    ).items.map(({ turnId, state }) => ({ turnId, state }));
  const archive = async (sessionId: string, boxId: string) => {
    must(
      await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId } } }),
      "POST /v1/sessions/{sessionId}/archive",
    );
    await channel.next("BoxDiscard");
    await channel.send({ type: "BoxGone", sessionId, boxId });
  };

  await channel.beat({ sessionIds: ["first-box"], turnIds: [], claudeSetupIds: ["second-box"] });
  const waiting = await start("Wait for a slot");
  assert.equal(waiting.state, "Queued");
  const { name, lastTurnId } = waiting;
  if (name === undefined) assert.fail("the queued session has no name");
  const listed = await run.api.GET("/v1/sessions", {
    params: { query: { search: name, order: "NameAscending", limit: 50 } },
  });
  assert.deepEqual(
    must(listed, "GET /v1/sessions").items.map(({ sessionId }) => sessionId),
    [waiting.sessionId],
  );
  const inTurn = { params: { path: { turnId: lastTurnId } } };
  assert.deepEqual(must(await run.api.GET("/v1/turns/{turnId}/steers", inTurn), "GET steers").items, []);
  const transcript = async (turnId: string) =>
    must(
      await run.api.GET("/v1/sessions/{sessionId}/transcript", {
        params: { path: { sessionId: name }, query: { turnId, compact: true } },
      }),
      "GET transcript",
    );
  const unwritten = { form: "Compact", sessionId: waiting.sessionId, sessionState: "Queued", turns: [], cursor: 0 };
  assert.deepEqual(await transcript(lastTurnId), { ...unwritten, finished: false });
  assert.deepEqual(await transcript("another-turn"), { ...unwritten, finished: true });
  const inSession = { params: { path: { sessionId: waiting.sessionId } } };
  for (const path of ["snapshots", "credential-handovers", "stop-failures"] as const) {
    assert.deepEqual(must(await run.api.GET(`/v1/sessions/{sessionId}/${path}`, inSession), `GET ${path}`).items, []);
  }

  const oneFree = { sessionIds: ["first-box"], turnIds: [] };
  await channel.beat(oneFree);
  const refused = await refuse();
  const received = channel.received();
  await channel.beat(oneFree);
  assert.equal(channel.received(), received);
  assert.deepEqual(await turns(waiting.sessionId), [{ turnId: refused, state: "Offered" }]);

  const empty = { sessionIds: [], turnIds: [] };
  await channel.beat(empty);
  const ran = await runTurn(channel);
  assert.deepEqual(await turns(waiting.sessionId), [{ turnId: refused, state: "Completed" }]);
  assert.equal(must(await run.api.GET("/v1/sessions/{sessionId}", inSession), "GET session").name, name);
  await archive(waiting.sessionId, ran.boxId);

  const unclonable = await start("Fail to clone");
  const cloning = await claimTurn(channel);
  await channel.send({
    type: "TurnRepositoryCloneFailed",
    turnId: cloning.turnId,
    cause: "Other",
    detail: "the repository is gone",
    failedAt: new Date().toISOString(),
  });
  await channel.next("BoxDiscard");
  const next = await start("Wait for the failed box");
  const refusedNext = await refuse();
  const receivedNext = channel.received();
  await channel.beat(empty);
  await channel.beat(empty);
  assert.equal(channel.received(), receivedNext);
  await channel.send({ type: "BoxGone", sessionId: unclonable.sessionId, boxId: cloning.boxId });
  const ranNext = await runTurn(channel);
  assert.equal(ranNext.turnId, refusedNext);
  await archive(next.sessionId, ranNext.boxId);
});

test("a session finds its newest work on a host that refused its wake and lost the first discard", async (t) => {
  const refusedWake = await startOwnTenantRun("refused-wake");
  const { api, ledger, prefix } = refusedWake;
  t.after(() => ledger.clear(api));
  const { secretSets } = await seed(refusedWake, { ...profile("session"), personas: {} });
  const place = async (hostId: string, placement: "Open" | "Paused") =>
    must(
      await api.PATCH("/v1/hosts/{hostId}", { params: { path: { hostId } }, body: { placement } }),
      "PATCH /v1/hosts/{hostId}",
    );
  const first = await enrolTestHost(refusedWake, "Open", "refusing-host");
  const second = await enrolTestHost(refusedWake, "Paused", "other-host");
  const before = first.dial();
  after(() => before.close());
  const other = second.dial();
  after(() => other.close());
  await Promise.all([before.welcome, other.welcome]);

  const persona = must(
    await api.POST("/v1/personas", {
      body: {
        name: `${prefix}refused`,
        harness: "ClaudeCode",
        secretSetId: secretSets.agent?.secretSetId ?? "",
        connectorIds: [],
        sessionLifecycle: { idleSeconds: 1, suspendedSeconds: 3600, stoppedSeconds: 3600 },
      },
    }),
    "POST /v1/personas",
  );
  ledger.record("Persona", persona.personaId);
  const { sessionId } = must(
    await api.POST("/v1/sessions", {
      body: {
        personaId: persona.personaId,
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "First",
        tags: [prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  ).session;
  ledger.record("Session", sessionId);
  const session = { params: { path: { sessionId } } };
  const send = async (prompt: string) =>
    must(
      await api.POST("/v1/sessions/{sessionId}/turns", { ...session, body: { prompt } }),
      "POST /v1/sessions/{sessionId}/turns",
    );
  const suspend = async (on: typeof channel, boxId: string) => {
    await on.next("BoxSuspend");
    await on.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
  };
  const refuse = async (on: typeof channel, reason: "PoolExhausted" | "HostUpdating") => {
    const { turnId } = await on.next("TurnOffer");
    const failedAt = new Date().toISOString();
    await on.send({ type: "TurnFailed", turnId, reason, detail: "this host took no turn", failedAt });
    return turnId;
  };

  const kept = await runTurn(before);
  await suspend(before, kept.boxId);
  await send("Newer");
  await place(first.hostId, "Paused");
  await place(second.hostId, "Open");
  const refused = await refuse(before, "PoolExhausted");
  await other.beat({ sessionIds: [], turnIds: [] });
  const newer = await other.next("TurnOffer");
  assert.equal(newer.turnId, refused);
  const lost = await before.next("BoxDiscard");
  assert.equal(lost.boxId, kept.boxId);

  before.close();
  const again = first.dial(undefined, undefined, before.received());
  after(() => again.close());
  const resent = await again.next("BoxDiscard");
  assert.equal(resent.boxId, kept.boxId);
  await again.send({ type: "BoxGone", sessionId, boxId: kept.boxId });

  await other.send({ type: "TurnClaim", turnId: newer.turnId, boxId: newer.boxId });
  await finishTurn(newer, other);
  await suspend(other, newer.boxId);
  const [stored] = must(
    await api.GET("/v1/sessions/{sessionId}/snapshots", {
      params: { path: { sessionId }, query: { turnId: newer.turnId } },
    }),
    "GET /v1/sessions/{sessionId}/snapshots",
  ).items;

  await place(first.hostId, "Open");
  await send("Returned");
  await refuse(other, "HostUpdating");
  const left = await other.next("BoxDiscard");
  assert.equal(left.boxId, newer.boxId);
  const returned = await claimTurn(again);
  assert.equal(returned.snapshots.at(-1)?.snapshotId, stored?.snapshotId ?? "no snapshot of the newer turn");

  await finishTurn(returned, again);
  await suspend(again, returned.boxId);
  await send("Refused again");
  await refuse(again, "PoolExhausted");
  must(await api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  const archived = await again.next("BoxDiscard");
  assert.equal(archived.boxId, returned.boxId);
  await again.send({ type: "BoxGone", sessionId, boxId: returned.boxId });
});

test("a turn that lost transcript lines is cancelled on its host, so its session stops and starts the turn that waited", async (t) => {
  const lostLines = await startOwnTenantRun("lost-lines");
  const { api, ledger } = lostLines;
  t.after(() => ledger.clear(api));
  const { personas } = await seed(lostLines, profile("session"));
  const channel = (await enrolTestHost(lostLines, "Open")).dial();
  t.after(() => channel.close());
  await channel.welcome;
  const { session } = must(
    await api.POST("/v1/sessions", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "Lose lines",
      },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = session;
  ledger.record("Session", sessionId);
  const path = { params: { path: { sessionId } } };
  const { turnId, boxId, lastLineSeq } = await claimTurn(channel);
  const lines = [JSON.stringify({ type: "assistant", text: "Working" })];
  await channel.send({ type: "TurnLines", turnId, firstLineSeq: lastLineSeq + 1, lines });
  await channel.send({ type: "TurnLines", turnId, firstLineSeq: lastLineSeq + 3, lines });

  const stopping = must(await api.POST("/v1/sessions/{sessionId}/stop", path), "POST /v1/sessions/{sessionId}/stop");
  assert.equal(stopping.state, "Stopping");
  const waiting = must(
    await api.POST("/v1/sessions/{sessionId}/turns", { ...path, body: { prompt: "Go on" } }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  assert.equal(waiting.state, "Offered");

  const cancel = await Promise.race([channel.next("TurnCancel"), setTimeout(5_000, null, { ref: false })]);
  assert.equal(cancel?.turnId, turnId, "the host was never told to end the failed turn, so its harness keeps the box");
  await channel.send({
    type: "TurnFailed",
    turnId,
    reason: "Cancelled",
    detail: "the harness ended on the cancel",
    failedAt: new Date().toISOString(),
  });
  await storeSnapshot(channel);
  assert.equal((await channel.next("BoxTeardown")).boxId, boxId);
  await channel.send({ type: "BoxGone", sessionId, boxId });

  const next = await claimTurn(channel);
  assert.equal(next.turnId, waiting.turnId);
  const running = must(await api.GET("/v1/sessions/{sessionId}", path), "GET /v1/sessions/{sessionId}");
  assert.equal(running.state, "Running");
  await finishTurn(next, channel);
  must(await api.POST("/v1/sessions/{sessionId}/archive", path), "POST /v1/sessions/{sessionId}/archive");
  assert.equal((await channel.next("BoxDiscard")).boxId, next.boxId);
  await channel.send({ type: "BoxGone", sessionId, boxId: next.boxId });
});

test("a completed turn that its host then reports failed keeps its snapshot while the next turn starts", async () => {
  const { session } = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "Crash the supervisor",
        tags: [run.prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = session;
  run.ledger.record("Session", sessionId);
  const path = { params: { path: { sessionId } } };
  const crashed = await claimTurn(channel);
  const waiting = must(
    await run.api.POST("/v1/sessions/{sessionId}/turns", { ...path, body: { prompt: "Go on" } }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  await completeTurn(crashed, channel);
  await channel.send({
    type: "TurnFailed",
    turnId: crashed.turnId,
    reason: "HarnessExited",
    detail: "the supervisor stopped unexpectedly",
    failedAt: new Date().toISOString(),
  });
  const next = await claimTurn(channel);
  assert.equal(next.turnId, waiting.turnId);
  await storeSnapshot(channel);

  const failed = must(
    await run.api.GET("/v1/turns/{turnId}", { params: { path: { turnId: crashed.turnId } } }),
    "GET /v1/turns/{turnId}",
  );
  assert.equal(failed.state === "Failed" ? failed.reason : failed.state, "SnapshotNotStored");
  const snapshots = must(
    await run.api.GET("/v1/sessions/{sessionId}/snapshots", path),
    "GET /v1/sessions/{sessionId}/snapshots",
  );
  assert.deepEqual(
    snapshots.items.map(({ turnId }) => turnId),
    [crashed.turnId],
  );

  await finishTurn(next, channel);
  must(await run.api.POST("/v1/sessions/{sessionId}/archive", path), "POST /v1/sessions/{sessionId}/archive");
  assert.equal((await channel.next("BoxDiscard")).boxId, next.boxId);
  await channel.send({ type: "BoxGone", sessionId, boxId: next.boxId });
});

test("a host short of memory frees the next idle box when the oldest one cannot store its snapshot", async () => {
  const start = async (prompt: string) => {
    const { session } = must(
      await run.api.POST("/v1/sessions", {
        body: {
          personaId: personas.agent?.personaId ?? "",
          repository: "ct-owner/sandbox",
          model: "haiku",
          prompt,
          tags: [run.prefix.slice(0, -1)],
        },
      }),
      "POST /v1/sessions",
    );
    run.ledger.record("Session", session.sessionId);
    const offer = await claimTurn(channel);
    assert.equal(offer.sessionId, session.sessionId);
    return offer;
  };

  const oldest = await start("Oldest");
  await completeTurn(oldest, channel);
  for (const attempt of ["the turn's snapshot", "the snapshot of the failed turn"]) {
    const asked = await channel.next("SnapshotRequest");
    assert.equal(asked.sessionId, oldest.sessionId, attempt);
    await channel.send({
      type: "SnapshotFailed",
      snapshotId: asked.snapshotId,
      reason: "SnapshotUnwritable",
      detail: "the snapshot directory is missing",
      failedAt: new Date().toISOString(),
    });
  }

  const next = await start("Next");
  await finishTurn(next, channel);

  channel.beat({ sessionIds: [oldest.sessionId, next.sessionId], turnIds: [] }, 1024);
  const suspend = await channel.next("BoxSuspend");
  assert.deepEqual(
    { sessionId: suspend.sessionId, boxId: suspend.boxId },
    { sessionId: next.sessionId, boxId: next.boxId },
  );
  await channel.send({ type: "BoxSuspended", sessionId: next.sessionId, boxId: next.boxId, diskBytes: 1 });

  for (const { sessionId, boxId } of [oldest, next]) {
    must(
      await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId } } }),
      "POST /v1/sessions/{sessionId}/archive",
    );
    const discard = await channel.next("BoxDiscard");
    assert.deepEqual({ sessionId: discard.sessionId, boxId: discard.boxId }, { sessionId, boxId });
    await channel.send({ type: "BoxGone", sessionId, boxId });
  }
});

const startOnDeterioratingHost = async (name: string) => {
  const relief = await startOwnTenantRun(name);
  const { api, ledger } = relief;
  after(() => ledger.clear(api));
  const { personas } = await seed(relief, profile("session"));
  const first = (await enrolTestHost(relief, "Open", "deteriorating-host")).dial();
  after(() => first.close());
  const second = (await enrolTestHost(relief, "Open", "other-host")).dial();
  after(() => second.close());
  await Promise.all([first.welcome, second.welcome]);
  await second.beat({ sessionIds: ["first-box", "second-box"], turnIds: [] });

  const start = async (prompt: string) => {
    const { session } = must(
      await api.POST("/v1/sessions", {
        body: { personaId: personas.agent?.personaId ?? "", repository: "ct-owner/sandbox", model: "haiku", prompt },
      }),
      "POST /v1/sessions",
    );
    ledger.record("Session", session.sessionId);
    const offer = await claimTurn(first);
    assert.equal(offer.sessionId, session.sessionId);
    return offer;
  };
  const send = async (sessionId: string, prompt: string) =>
    must(
      await api.POST("/v1/sessions/{sessionId}/turns", { params: { path: { sessionId } }, body: { prompt } }),
      "POST /v1/sessions/{sessionId}/turns",
    );
  const stateOf = async (sessionId: string) =>
    must(await api.GET("/v1/sessions/{sessionId}", { params: { path: { sessionId } } }), "GET session").state;
  const deteriorate = (offers: TurnOffer[], turnIds: string[]) =>
    first.beat({ sessionIds: offers.map(({ sessionId }) => sessionId), turnIds }, 16_384, undefined, {
      health: "Deteriorated",
    });
  const suspend = async ({ sessionId, boxId }: TurnOffer) => {
    const order = await first.next("BoxSuspend");
    assert.deepEqual({ sessionId: order.sessionId, boxId: order.boxId }, { sessionId, boxId });
    await first.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
  };
  return { api, first, second, start, send, stateOf, deteriorate, suspend };
};

test("a Deteriorated host gives up its idle boxes, and a turn that waits for it starts on another host once one has room", async () => {
  const { api, first, second, start, send, stateOf, deteriorate, suspend } =
    await startOnDeterioratingHost("deteriorated");
  const running = await start("Keep running");
  const before = await start("First");
  await deteriorate([running, before], [running.turnId, before.turnId]);
  const waiting = await send(before.sessionId, "Second");
  await finishTurn(before, first);

  const received = first.received();
  await second.beat({ sessionIds: ["first-box", "second-box"], turnIds: [] });
  await deteriorate([running, before], [running.turnId]);
  assert.equal(first.received(), received);
  assert.equal(await stateOf(before.sessionId), "Idle");

  await second.beat({ sessionIds: [], turnIds: [] });
  await suspend(before);
  const moved = await claimTurn(second);
  const [stored] = must(
    await api.GET("/v1/sessions/{sessionId}/snapshots", { params: { path: { sessionId: before.sessionId } } }),
    "GET /v1/sessions/{sessionId}/snapshots",
  ).items;
  assert.equal(moved.turnId, waiting.turnId);
  assert.equal(moved.snapshots.at(-1)?.snapshotId, stored?.snapshotId ?? "no snapshot of the first turn");
  assert.equal((await first.next("BoxDiscard")).boxId, before.boxId);
  await first.send({ type: "BoxGone", sessionId: before.sessionId, boxId: before.boxId });
  await finishTurn(moved, second);

  await deteriorate([running], [running.turnId]);
  assert.equal(await stateOf(running.sessionId), "Running");
  await finishTurn(running, first);
  await deteriorate([running], []);
  await suspend(running);
  assert.equal(await stateOf(running.sessionId), "Suspended");
});

test("a box that cannot store its snapshot stays on its Deteriorated host, which gives up the next idle box", async () => {
  const { first, second, start, send, stateOf, deteriorate, suspend } =
    await startOnDeterioratingHost("unstored-snapshot");
  const unstored = await start("Lose the harness");
  const next = await start("Next");
  await deteriorate([unstored, next], [unstored.turnId, next.turnId]);
  await send(unstored.sessionId, "Wait");
  await second.beat({ sessionIds: [], turnIds: [] });
  await first.send({
    type: "TurnFailed",
    turnId: unstored.turnId,
    reason: "HarnessExited",
    detail: "the harness exited with 1",
    failedAt: new Date().toISOString(),
  });
  const asked = await first.next("SnapshotRequest");
  assert.equal(asked.sessionId, unstored.sessionId);
  await finishTurn(next, first);
  for (let beat = 0; beat < 3; beat++) await deteriorate([unstored, next], []);

  await first.send({
    type: "SnapshotFailed",
    snapshotId: asked.snapshotId,
    reason: "SnapshotUnwritable",
    detail: "the snapshot directory is missing",
    failedAt: new Date().toISOString(),
  });
  const received = first.received();
  await deteriorate([unstored, next], []);
  await suspend(next);
  await deteriorate([unstored], []);
  assert.equal(first.received(), received + 1);
  assert.equal(await stateOf(unstored.sessionId), "Idle");
});
