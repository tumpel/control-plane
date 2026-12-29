import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { apiUrl, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import type { components, paths } from "@tumpel/openapi/paths";
import createClient from "openapi-fetch";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { claimTurn, completeTurn, finishTurn, runTurn, storeSnapshot } from "./turns.ts";

const run = await startOwnTenantRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

const { personas, secretSets } = await seed(run, profile("session"));
const channel = (await enrolTestHost(run, "Open")).dial();
after(() => channel.close());
await channel.welcome;
beforeEach(() => channel.beat({ sessionIds: [], turnIds: [] }));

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

  const offer = await claimTurn(channel);
  assert.deepEqual({ sessionId: offer.sessionId, turnId: offer.turnId }, { sessionId, turnId: started.turn.turnId });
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
  const first = await claimTurn(channel);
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

  const status = await statusOf(sessionId);
  const running = must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET /v1/sessions/{sessionId}");
  assert.deepEqual(
    [status.label, status.state, status.lastTurn.turnId, status.lastTurn.state, status.waitingTurns],
    [running.name, "Running", running.lastTurn.turnId, "Running", 3],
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
  const fifth = await claimTurn(channel);
  const resumed = await statusOf(sessionId);
  assert.deepEqual([idle.state, resumed.state, resumed.waitingTurns], ["Idle", "Running", 0]);
  assert.ok(Date.parse(resumed.enteredAt) > Date.parse(idle.enteredAt));
  await finishTurn(fifth, channel);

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
  const first = await claimTurn(channel);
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
  await finishTurn(first, channel);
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
