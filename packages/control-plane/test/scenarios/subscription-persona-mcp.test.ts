import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CreateSubscriptionResultSchema,
  PersonaSchema,
  ProblemSchema,
  ResumeSubscriptionResultSchema,
  SubscriptionSchema,
} from "@tumpel/schemas";
import { newId } from "../../src/id.ts";
import { TENANT_ID, World } from "./harness/world.ts";

test("crew subscriptions require persona MCP at creation and while Active or Paused", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const foreman = await world.startSession({ prompt: "lead the crew", tags: [] });
  const turn = host.takeOffer();
  await host.claims(turn);
  await host.finishes(turn);
  const response = await world.fetch(world.owner, "GET", `/v1/personas/${foreman.personaId}`);
  assert.equal(response.status, 200);
  const persona = PersonaSchema.parse(await response.json());
  assert.equal(persona.tumpelMcp, false);
  const create = {
    sessionId: foreman.sessionId,
    prompt: "start a crew session per open issue",
    goal: "every open issue has a merged pull request",
    events: ["TurnCompleted"],
    crewTags: ["crew:issues"],
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const written = world.tenantRowsWritten();

  const refused = await world.fetch(world.owner, "POST", "/v1/subscriptions", JSON.stringify(create));

  assert.equal(refused.status, 400);
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(problem.code, "InvalidRequest");
  assert.equal(
    problem.detail,
    `persona ${persona.name} has no tumpelMcp, so it cannot start the crew that crewTags names`,
  );
  assert.equal(
    problem.fix,
    `Set tumpelMcp: true on persona ${persona.name}, or create the subscription without crewTags`,
  );
  assert.equal(world.tenantRowsWritten() - written, 0);
  const directWritten = world.tenantRowsWritten();
  const { created } = CreateSubscriptionResultSchema.parse(
    await world.call("createSubscription", { tenantId: TENANT_ID, subscription: create, now: Date.now() }),
  );
  assert.deepEqual(created, { kind: "PersonaLacksTumpelMcp", personaId: persona.personaId, personaName: persona.name });
  assert.equal(world.tenantRowsWritten() - directWritten, 0);
  const listed = await world.fetch(world.owner, "GET", "/v1/subscriptions");
  assert.equal(listed.status, 200);
  assert.deepEqual(SubscriptionSchema.array().parse(await listed.json()), []);

  const withoutCrewWritten = world.tenantRowsWritten();
  const withoutCrew = await world.fetch(
    world.owner,
    "POST",
    "/v1/subscriptions",
    JSON.stringify({ ...create, crewTags: [] }),
  );
  assert.equal(withoutCrew.status, 200);
  const subscription = SubscriptionSchema.parse(await withoutCrew.json());
  assert.equal(subscription.state, "Active");
  assert.equal(world.tenantRowsWritten() - withoutCrewWritten, 7);

  const path = `/v1/subscriptions/${subscription.subscriptionId}`;
  const paused = await world.fetch(world.owner, "POST", `${path}/pause`, JSON.stringify({ message: "hold" }));
  assert.equal(paused.status, 200);
  const resumeWritten = world.tenantRowsWritten();
  const resumed = await world.fetch(world.owner, "POST", `${path}/resume`);
  assert.equal(resumed.status, 200);
  assert.equal(SubscriptionSchema.parse(await resumed.json()).state, "Active");
  assert.equal(world.tenantRowsWritten() - resumeWritten, 5);

  const patched = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ tumpelMcp: true }),
  );
  assert.equal(patched.status, 200);
  const withCrewWritten = world.tenantRowsWritten();
  const withCrew = await world.fetch(world.owner, "POST", "/v1/subscriptions", JSON.stringify(create));
  assert.equal(withCrew.status, 200);
  const active = SubscriptionSchema.parse(await withCrew.json());
  assert.equal(active.state, "Active");
  assert.equal(world.tenantRowsWritten() - withCrewWritten, 9);

  const activePath = `/v1/subscriptions/${active.subscriptionId}`;
  const activeResumeWritten = world.tenantRowsWritten();
  const activeResume = await world.fetch(world.owner, "POST", `${activePath}/resume`);
  assert.equal(activeResume.status, 200);
  assert.deepEqual(SubscriptionSchema.parse(await activeResume.json()), active);
  assert.equal(world.tenantRowsWritten() - activeResumeWritten, 0);

  const disabledWritten = world.tenantRowsWritten();
  const disabled = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ tumpelMcp: false }),
  );
  assert.equal(disabled.status, 409);
  const editProblem = ProblemSchema.parse(await disabled.json());
  assert.deepEqual(editProblem, {
    code: "PersonaHasCrewSubscriptions",
    title: "Persona has crew subscriptions",
    detail: `persona ${persona.name} cannot disable tumpel MCP while crew subscriptions ${active.subscriptionId} are Active or Paused`,
    fix: "End or complete those subscriptions first, then edit the persona again",
  });
  assert.equal(world.tenantRowsWritten() - disabledWritten, 0);

  const pausedCrew = await world.fetch(world.owner, "POST", `${activePath}/pause`, JSON.stringify({ message: "hold" }));
  assert.equal(pausedCrew.status, 200);
  const replacement = {
    name: persona.name,
    secretSetIds: persona.secretSetIds,
    connectorIds: persona.connectorIds,
    files: persona.files.map(({ path, digest, sizeBytes }) => ({ source: "Stored", path, digest, sizeBytes })),
    tumpelMcp: false,
  };
  const replaceWritten = world.tenantRowsWritten();
  const replaced = await world.fetch(
    world.owner,
    "PUT",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify(replacement),
  );
  assert.equal(replaced.status, 409);
  assert.deepEqual(ProblemSchema.parse(await replaced.json()), editProblem);
  assert.equal(world.tenantRowsWritten() - replaceWritten, 0);
  const unchanged = PersonaSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/personas/${persona.personaId}`)).json(),
  );
  assert.equal(unchanged.tumpelMcp, true);

  const completed = await world.fetch(world.owner, "POST", `${activePath}/complete`);
  assert.equal(completed.status, 200);
  assert.equal(SubscriptionSchema.parse(await completed.json()).state, "Ended");
  const afterEnd = await world.fetch(
    world.owner,
    "PUT",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify(replacement),
  );
  assert.equal(afterEnd.status, 200);
  assert.equal(PersonaSchema.parse(await afterEnd.json()).tumpelMcp, false);
});

test("crew subscription refusal bounds its detail and counts omitted subscriptions", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const foreman = await world.startSession({ prompt: "lead the crew", tags: [] });
  const turn = host.takeOffer();
  await host.claims(turn);
  await host.finishes(turn);
  const response = await world.fetch(world.owner, "GET", `/v1/personas/${foreman.personaId}`);
  assert.equal(response.status, 200);
  const persona = PersonaSchema.parse(await response.json());
  const patched = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ tumpelMcp: true }),
  );
  assert.equal(patched.status, 200);
  const subscription = await world.subscribe(foreman, {
    prompt: "start a crew session per open issue",
    goal: "every open issue has a merged pull request",
    events: ["TurnCompleted"],
    crewTags: ["crew:issues"],
  });
  const sql = world.tenantSql();
  const [source] = sql
    .exec<{
      session_id: string;
      prompt: string;
      goal: string;
      expires_at: string;
      cursor_event_id: number;
      created_at: number;
    }>(
      "SELECT session_id, prompt, goal, expires_at, cursor_event_id, created_at FROM subscriptions WHERE subscription_id = ?",
      subscription.subscriptionId,
    )
    .toArray();
  assert.ok(source);
  const extraIds = Array.from({ length: 450 }, () => newId());
  for (const [index, subscriptionId] of extraIds.entries()) {
    const createdAt = source.created_at + index + 1;
    sql.exec(
      "INSERT INTO subscriptions (subscription_id, session_id, prompt, goal, expires_at, cursor_event_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      subscriptionId,
      source.session_id,
      source.prompt,
      source.goal,
      source.expires_at,
      source.cursor_event_id,
      createdAt,
      createdAt,
    );
    sql.exec("INSERT INTO subscription_actives (subscription_id) VALUES (?)", subscriptionId);
    sql.exec("INSERT INTO subscription_crew_tags (subscription_id, tag) VALUES (?, ?)", subscriptionId, "crew:issues");
    sql.exec("INSERT INTO subscription_events (subscription_id, event) VALUES (?, ?)", subscriptionId, "TurnCompleted");
  }
  const subscriptionIds = [subscription.subscriptionId, ...extraIds];
  const written = world.tenantRowsWritten();

  const refused = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ tumpelMcp: false }),
  );

  assert.equal(refused.status, 409);
  assert.equal(world.tenantRowsWritten() - written, 0);
  const { detail } = ProblemSchema.parse(await refused.json());
  const limit = ProblemSchema.shape.detail.maxLength;
  assert.ok(limit !== null && detail.length <= limit);
  const listed = subscriptionIds.filter((subscriptionId) => detail.includes(subscriptionId)).length;
  const omitted = subscriptionIds.length - listed;
  assert.ok(omitted > 0);
  assert.ok(detail.endsWith(`; ${omitted} matching subscriptions omitted`));
});

test("resuming a legacy crew subscription refuses a persona without tumpelMcp without writing rows", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const foreman = await world.startSession({ prompt: "lead the crew", tags: [] });
  const turn = host.takeOffer();
  await host.claims(turn);
  await host.finishes(turn);
  const response = await world.fetch(world.owner, "GET", `/v1/personas/${foreman.personaId}`);
  assert.equal(response.status, 200);
  const persona = PersonaSchema.parse(await response.json());
  assert.equal(persona.tumpelMcp, false);
  const subscription = await world.subscribe(foreman, {
    prompt: "start a crew session per open issue",
    goal: "every open issue has a merged pull request",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  world
    .tenantSql()
    .exec(
      "INSERT INTO subscription_crew_tags (subscription_id, tag) VALUES (?, ?)",
      subscription.subscriptionId,
      "crew:issues",
    );
  const path = `/v1/subscriptions/${subscription.subscriptionId}`;
  const paused = await world.fetch(world.owner, "POST", `${path}/pause`, JSON.stringify({ message: "hold" }));
  assert.equal(paused.status, 200);
  const before = await world.subscription(subscription.subscriptionId);
  const written = world.tenantRowsWritten();

  const refused = await world.fetch(world.owner, "POST", `${path}/resume`);

  assert.equal(refused.status, 400);
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(problem.code, "InvalidRequest");
  assert.equal(problem.title, "Persona lacks tumpelMcp");
  assert.equal(
    problem.detail,
    `persona ${persona.name} has no tumpelMcp, so it cannot start the crew that crewTags names`,
  );
  assert.equal(
    problem.fix,
    `Set tumpelMcp: true on persona ${persona.name}, or create the subscription without crewTags`,
  );
  assert.equal(world.tenantRowsWritten() - written, 0);
  const { resumed } = ResumeSubscriptionResultSchema.parse(
    await world.call("resumeSubscription", {
      tenantId: TENANT_ID,
      subscriptionId: subscription.subscriptionId,
      now: Date.now(),
    }),
  );
  assert.deepEqual(resumed, { kind: "PersonaLacksTumpelMcp", personaId: persona.personaId, personaName: persona.name });
  assert.equal(world.tenantRowsWritten() - written, 0);
  assert.deepEqual(await world.subscription(subscription.subscriptionId), before);
});
