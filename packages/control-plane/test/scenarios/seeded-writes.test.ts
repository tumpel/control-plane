import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  ArbiterSchema,
  ClaudeSetupSchema,
  ConnectorSchema,
  CrewSchema,
  DeviceAuthorizationSchema,
  DeviceSchema,
  EffectiveHarnessVersionSchema,
  EnrolmentTokenSchema,
  HarnessPinSchema,
  HostSchema,
  InvitationCreatedSchema,
  InvitationSchema,
  MintedEnrolmentTokenSchema,
  OAuthGrantSchema,
  PersonaFileUploadSchema,
  PersonaSchema,
  PersonaSummarySchema,
  PrincipalSchema,
  PushSubscriptionSchema,
  RulingSchema,
  SecretSetSchema,
  SessionSchema,
  StartedSessionSchema,
  SteerSchema,
  SubscriptionSchema,
  TenantLimitsSchema,
  TriggerSchema,
  TriggerTestResultSchema,
  TurnSchema,
  TurnSummarySchema,
  WebhookEndpointSchema,
  WhoamiSchema,
} from "@tumpel/schemas";
import { CLAUDE_CODE_VERSION } from "../../src/harness-catalog.ts";
import { listItems } from "../listed.ts";
import { World } from "./harness/world.ts";

const seeded = async (t: TestContext): Promise<World> => {
  const world = await World.seeded();
  t.after(() => world.close());
  return world;
};

const send = async (world: World, method: string, path: string, body?: unknown): Promise<unknown> => {
  const response = await world.fetch(world.owner, method, path, body === undefined ? undefined : JSON.stringify(body));
  const text = await response.text();
  assert.ok(
    response.status === 200 || response.status === 204,
    `${method} ${path} answered ${response.status}: ${text}`,
  );
  return text === "" ? null : JSON.parse(text);
};

const missing = async (world: World, path: string): Promise<void> => {
  const response = await world.fetch(world.owner, "GET", path);
  assert.equal(response.status, 404, await response.text());
};

test("Personas_create adds a persona next to the seeded ones", async (t) => {
  const world = await seeded(t);
  const [secretSetId = ""] = world.known.secretSetIds;
  const created = PersonaSchema.parse(
    await send(world, "POST", "/v1/personas", { name: "seeded-new", harness: "Codex", secretSetId, connectorIds: [] }),
  );
  const listed = listItems(PersonaSummarySchema).parse(await send(world, "GET", "/v1/personas"));
  assert.deepEqual(listed.find(({ personaId }) => personaId === created.personaId)?.name, "seeded-new");
  assert.equal(listed.length, world.known.personaIds.length + 1);
});

test("Personas_patch changes a persona written at an older migration step", async (t) => {
  const world = await seeded(t);
  const path = `/v1/personas/${world.known.personaIds[0]}`;
  assert.equal(PersonaSchema.parse(await send(world, "PATCH", path, { boxDiskMib: 1024 })).boxDiskMib, 1024);
  assert.equal(PersonaSchema.parse(await send(world, "GET", path)).boxDiskMib, 1024);
});

test("Personas_delete removes a persona no session uses", async (t) => {
  const world = await seeded(t);
  const [secretSetId = ""] = world.known.secretSetIds;
  const { personaId } = PersonaSchema.parse(
    await send(world, "POST", "/v1/personas", {
      name: "short-lived",
      harness: "ClaudeCode",
      secretSetId,
      connectorIds: [],
    }),
  );
  await send(world, "DELETE", `/v1/personas/${personaId}`);
  await missing(world, `/v1/personas/${personaId}`);
});

test("SecretSets_create adds a secret set next to the seeded ones", async (t) => {
  const world = await seeded(t);
  const created = SecretSetSchema.parse(
    await send(world, "POST", "/v1/secret-sets", { name: "seeded-new", secrets: [] }),
  );
  assert.equal(
    SecretSetSchema.parse(await send(world, "GET", `/v1/secret-sets/${created.secretSetId}`)).name,
    "seeded-new",
  );
});

test("SecretSets_setMember and SecretSets_removeMember change a secret set written at an older migration step", async (t) => {
  const world = await seeded(t);
  const path = `/v1/secret-sets/${world.known.secretSetIds[1]}`;
  const names = (set: unknown): string[] => SecretSetSchema.parse(set).keys.map(({ name }) => name);
  const set = await send(world, "PUT", `${path}/members`, { kind: "Variable", name: "NPM_TOKEN", value: "npm-seeded" });
  assert.ok(names(set).includes("NPM_TOKEN"));
  assert.ok(names(await send(world, "GET", path)).includes("NPM_TOKEN"));
  const removed = await send(world, "DELETE", `${path}/members/NPM_TOKEN`);
  assert.equal(names(removed).includes("NPM_TOKEN"), false);
  assert.equal(names(await send(world, "GET", path)).includes("NPM_TOKEN"), false);
});

test("SecretSets_delete removes a secret set no persona uses", async (t) => {
  const world = await seeded(t);
  const { secretSetId } = SecretSetSchema.parse(
    await send(world, "POST", "/v1/secret-sets", { name: "unused", secrets: [] }),
  );
  await send(world, "DELETE", `/v1/secret-sets/${secretSetId}`);
  await missing(world, `/v1/secret-sets/${secretSetId}`);
});

test("Crews_create adds a crew of seeded personas", async (t) => {
  const world = await seeded(t);
  const [foremanPersonaId = "", personaId = ""] = world.known.personaIds;
  const created = CrewSchema.parse(
    await send(world, "POST", "/v1/crews", {
      name: "crew-new",
      foremanPersonaId,
      members: [{ personaId, model: "claude-opus-5-5", description: "builds the change" }],
      picker: { kind: "Foreman" },
    }),
  );
  const read = CrewSchema.parse(await send(world, "GET", `/v1/crews/${created.crewId}`));
  assert.deepEqual(read.members, [{ personaId, model: "claude-opus-5-5", description: "builds the change" }]);
});

test("Crews_update replaces the arbiter picker of a seeded crew", async (t) => {
  const world = await seeded(t);
  const path = `/v1/crews/${world.known.crewIds[1]}`;
  const crew = CrewSchema.parse(await send(world, "GET", path));
  const { members, foremanPersonaId } = crew;
  const updated = CrewSchema.parse(
    await send(world, "PUT", path, { name: crew.name, foremanPersonaId, members, picker: { kind: "Foreman" } }),
  );
  assert.deepEqual(updated.picker, { kind: "Foreman" });
  assert.deepEqual(CrewSchema.parse(await send(world, "GET", path)).picker, { kind: "Foreman" });
});

test("Crews_delete removes a seeded crew", async (t) => {
  const world = await seeded(t);
  await send(world, "DELETE", `/v1/crews/${world.known.crewIds[0]}`);
  await missing(world, `/v1/crews/${world.known.crewIds[0]}`);
});

test("Rulings_recordOutcome records the outcome of a pending seeded ruling", async (t) => {
  const world = await seeded(t);
  const path = `/v1/rulings/${world.known.rulingIds[0]}`;
  const outcome = { verdict: { verdict: "Followed" }, result: "Succeeded", note: "merged without rework" };
  const recorded = RulingSchema.parse(await send(world, "PUT", `${path}/outcome`, outcome));
  assert.equal(recorded.outcome.kind, "Recorded");
  const read = RulingSchema.parse(await send(world, "GET", path));
  assert.equal(read.outcome.kind === "Recorded" && read.outcome.note, "merged without rework");
});

test("Triggers_create adds a GitHub trigger next to the seeded ones", async (t) => {
  const world = await seeded(t);
  const created = TriggerSchema.parse(
    await send(world, "POST", "/v1/triggers", {
      name: "trigger-new",
      source: { kind: "GitHub", event: "push", conditions: [] },
      personaId: world.known.personaIds[0],
      model: "claude-sonnet-5-5",
      prompt: "Look at {{repository.full_name}}",
    }),
  );
  assert.equal(TriggerSchema.parse(await send(world, "GET", `/v1/triggers/${created.triggerId}`)).name, "trigger-new");
});

test("Triggers_update changes the prompt of a seeded trigger", async (t) => {
  const world = await seeded(t);
  const path = `/v1/triggers/${world.known.triggerIds[0]}`;
  assert.equal(
    TriggerSchema.parse(await send(world, "PATCH", path, { prompt: "Review {{repository.full_name}}" })).prompt,
    "Review {{repository.full_name}}",
  );
  assert.equal(TriggerSchema.parse(await send(world, "GET", path)).prompt, "Review {{repository.full_name}}");
});

test("Triggers_pause and Triggers_resume move a seeded schedule trigger between Paused and Armed", async (t) => {
  const world = await seeded(t);
  const path = `/v1/triggers/${world.known.triggerIds[7]}`;
  const state = (trigger: unknown): string | undefined => {
    const { source } = TriggerSchema.parse(trigger);
    return source.kind === "Schedule" ? source.state.kind : undefined;
  };
  assert.equal(state(await send(world, "POST", `${path}/pause`)), "Paused");
  assert.equal(state(await send(world, "GET", path)), "Paused");
  assert.equal(state(await send(world, "POST", `${path}/resume`)), "Armed");
  assert.equal(state(await send(world, "GET", path)), "Armed");
});

test("Triggers_delete removes a seeded trigger", async (t) => {
  const world = await seeded(t);
  await send(world, "DELETE", `/v1/triggers/${world.known.triggerIds[1]}`);
  await missing(world, `/v1/triggers/${world.known.triggerIds[1]}`);
});

test("Subscriptions_pause pauses an active seeded subscription", async (t) => {
  const world = await seeded(t);
  const path = `/v1/subscriptions/${world.known.subscriptionIds[0]}`;
  assert.equal(
    SubscriptionSchema.parse(await send(world, "POST", `${path}/pause`, { message: "hold on" })).state,
    "Paused",
  );
  assert.equal(SubscriptionSchema.parse(await send(world, "GET", path)).state, "Paused");
});

test("Subscriptions_resume resumes a seeded subscription paused by request", async (t) => {
  const world = await seeded(t);
  const path = `/v1/subscriptions/${world.known.subscriptionIds[1]}`;
  assert.equal(SubscriptionSchema.parse(await send(world, "GET", path)).state, "Paused");
  assert.equal(SubscriptionSchema.parse(await send(world, "POST", `${path}/resume`)).state, "Active");
  assert.equal(SubscriptionSchema.parse(await send(world, "GET", path)).state, "Active");
});

test("Subscriptions_complete ends an active seeded subscription", async (t) => {
  const world = await seeded(t);
  const path = `/v1/subscriptions/${world.known.subscriptionIds[0]}`;
  assert.equal(SubscriptionSchema.parse(await send(world, "POST", `${path}/complete`)).state, "Ended");
  assert.equal(SubscriptionSchema.parse(await send(world, "GET", path)).state, "Ended");
});

test("Subscriptions_delete removes a seeded subscription", async (t) => {
  const world = await seeded(t);
  await send(world, "DELETE", `/v1/subscriptions/${world.known.subscriptionIds[2]}`);
  await missing(world, `/v1/subscriptions/${world.known.subscriptionIds[2]}`);
});

test("Sessions_setTags and Sessions_patchTags change the tags of a session written at an older migration step", async (t) => {
  const world = await seeded(t);
  const path = `/v1/sessions/${world.known.oldSessionIds[1]}`;
  assert.deepEqual(SessionSchema.parse(await send(world, "PUT", `${path}/tags`, { tags: ["seeded"] })).tags, [
    "seeded",
  ]);
  assert.deepEqual(
    SessionSchema.parse(await send(world, "PATCH", `${path}/tags`, { add: ["crew:neon"], remove: ["seeded"] })).tags,
    ["crew:neon"],
  );
  assert.deepEqual(SessionSchema.parse(await send(world, "GET", path)).tags, ["crew:neon"]);
});

test("Sessions_archive archives a stopped seeded session", async (t) => {
  const world = await seeded(t);
  const path = `/v1/sessions/${world.known.transcriptSessionId}`;
  assert.equal(SessionSchema.parse(await send(world, "POST", `${path}/archive`)).state, "Archived");
  assert.equal(SessionSchema.parse(await send(world, "GET", path)).state, "Archived");
});

test("Sessions_delete removes an archived seeded session", async (t) => {
  const world = await seeded(t);
  await send(world, "DELETE", `/v1/sessions/${world.known.archivedSessionId}`);
  await missing(world, `/v1/sessions/${world.known.archivedSessionId}`);
});

test("HarnessCatalog_pin and HarnessCatalog_unpin change the seeded pins", async (t) => {
  const world = await seeded(t);
  const pinned = HarnessPinSchema.parse(
    await send(world, "PUT", "/v1/harnesses/pins", { harness: "ClaudeCode", harnessVersion: CLAUDE_CODE_VERSION }),
  );
  assert.equal(pinned.harnessVersion, CLAUDE_CODE_VERSION);
  await send(world, "DELETE", "/v1/harnesses/pins/Codex");
  const pins = listItems(EffectiveHarnessVersionSchema).parse(await send(world, "GET", "/v1/harnesses/pins"));
  assert.equal(pins.find(({ harness }) => harness === "Codex")?.pinned, false);
  assert.deepEqual(
    pins.find(({ harness }) => harness === "ClaudeCode"),
    { harness: "ClaudeCode", harnessVersion: CLAUDE_CODE_VERSION, pinned: true },
  );
});

test("Hosts_patch pauses placement on a host enrolled before the latest central migrations", async (t) => {
  const world = await seeded(t);
  const path = `/v1/hosts/${world.known.hostIds[1]}`;
  assert.equal(HostSchema.parse(await send(world, "PATCH", path, { placement: "Paused" })).placement, "Paused");
  assert.equal(HostSchema.parse(await send(world, "GET", path)).placement, "Paused");
});

test("Hosts_setLabels and Hosts_patchLabels change the labels of a seeded host", async (t) => {
  const world = await seeded(t);
  const path = `/v1/hosts/${world.known.hostIds[2]}`;
  assert.deepEqual(HostSchema.parse(await send(world, "PUT", `${path}/labels`, { labels: ["gpu"] })).labels, ["gpu"]);
  assert.deepEqual(
    HostSchema.parse(await send(world, "PATCH", `${path}/labels`, { add: ["fast-disk"], remove: ["gpu"] })).labels,
    ["fast-disk"],
  );
  assert.deepEqual(HostSchema.parse(await send(world, "GET", path)).labels, ["fast-disk"]);
});

test("Hosts_revoke revokes a seeded host", async (t) => {
  const world = await seeded(t);
  const path = `/v1/hosts/${world.known.hostIds[2]}`;
  assert.equal(HostSchema.parse(await send(world, "POST", `${path}/revoke`)).state, "Revoked");
  assert.equal(HostSchema.parse(await send(world, "GET", path)).state, "Revoked");
});

test("Hosts_remove removes a revoked seeded host", async (t) => {
  const world = await seeded(t);
  await send(world, "DELETE", `/v1/hosts/${world.known.hostIds[3]}`);
  await missing(world, `/v1/hosts/${world.known.hostIds[3]}`);
});

test("EnrolmentTokens_mint and EnrolmentTokens_revoke change the seeded enrolment tokens", async (t) => {
  const world = await seeded(t);
  const minted = MintedEnrolmentTokenSchema.parse(
    await send(world, "POST", "/v1/enrolment-tokens", { expiresInSeconds: 600 }),
  );
  const ids = async (): Promise<string[]> =>
    listItems(EnrolmentTokenSchema)
      .parse(await send(world, "GET", "/v1/enrolment-tokens"))
      .map(({ enrolmentTokenId }) => enrolmentTokenId);
  assert.ok((await ids()).includes(minted.enrolmentToken.enrolmentTokenId));
  await send(world, "DELETE", `/v1/enrolment-tokens/${minted.enrolmentToken.enrolmentTokenId}`);
  assert.equal((await ids()).includes(minted.enrolmentToken.enrolmentTokenId), false);
});

test("Invitations_create and Invitations_revoke change the seeded invitations", async (t) => {
  const world = await seeded(t);
  const created = InvitationCreatedSchema.parse(
    await send(world, "POST", "/v1/invitations", { email: "new-member@acme.test", role: "Member" }),
  );
  const emails = async (): Promise<string[]> =>
    listItems(InvitationSchema)
      .parse(await send(world, "GET", "/v1/invitations"))
      .map(({ email }) => email);
  assert.ok((await emails()).includes("new-member@acme.test"));
  await send(world, "DELETE", `/v1/invitations/${created.invitation.invitationId}`);
  assert.equal((await emails()).includes("new-member@acme.test"), false);
});

test("Members_remove removes a seeded member", async (t) => {
  const world = await seeded(t);
  const principalId = world.known.memberPrincipalIds[1];
  await send(world, "DELETE", `/v1/members/${principalId}`);
  const members = listItems(PrincipalSchema).parse(await send(world, "GET", "/v1/members"));
  assert.equal(
    members.some((member) => member.principalId === principalId),
    false,
  );
});

test("Devices_revoke revokes a seeded device of the owner", async (t) => {
  const world = await seeded(t);
  const devices = listItems(DeviceSchema).parse(await send(world, "GET", "/v1/devices"));
  const laptop = devices.find(({ name }) => name.includes("laptop"));
  assert.ok(laptop);
  await send(world, "DELETE", `/v1/devices/${laptop.deviceId}`);
  const left = listItems(DeviceSchema).parse(await send(world, "GET", "/v1/devices"));
  assert.equal(left.length, devices.length - 1);
});

test("OAuthGrants_revoke revokes a seeded grant", async (t) => {
  const world = await seeded(t);
  const grants = listItems(OAuthGrantSchema).parse(await send(world, "GET", "/v1/oauth-grants"));
  const [grant] = grants;
  assert.ok(grant);
  await send(world, "DELETE", `/v1/oauth-grants/${grant.grantId}`);
  const left = listItems(OAuthGrantSchema).parse(await send(world, "GET", "/v1/oauth-grants"));
  assert.equal(
    left.some(({ grantId }) => grantId === grant.grantId),
    false,
  );
});

test("Limits_set stores a custom profile on the seeded tenant", async (t) => {
  const world = await seeded(t);
  const profile = {
    writesPerMinute: 60,
    hostFramesPerMinute: 300,
    usage: [{ measure: "RowsWritten", window: "Hour", limit: 500_000 }],
  };
  assert.deepEqual(TenantLimitsSchema.parse(await send(world, "PUT", "/v1/limits", profile)), {
    source: "Custom",
    profile,
  });
  assert.deepEqual(TenantLimitsSchema.parse(await send(world, "GET", "/v1/limits")), { source: "Custom", profile });
});

test("WebhookEndpoints_create adds an endpoint next to the seeded ones", async (t) => {
  const world = await seeded(t);
  const created = WebhookEndpointSchema.parse(
    await send(world, "POST", "/v1/webhook-endpoints", { url: "https://hooks.acme.test/new", events: ["TurnFailed"] }),
  );
  const read = WebhookEndpointSchema.parse(
    await send(world, "GET", `/v1/webhook-endpoints/${created.webhookEndpointId}`),
  );
  assert.deepEqual(read.events, ["TurnFailed"]);
});

test("WebhookEndpoints_delete removes a seeded endpoint and stops its sender", async (t) => {
  const world = await seeded(t);
  await send(world, "DELETE", `/v1/webhook-endpoints/${world.known.webhookEndpointIds[0]}`);
  await missing(world, `/v1/webhook-endpoints/${world.known.webhookEndpointIds[0]}`);
});

test("Connectors_update renames a seeded connector", async (t) => {
  const world = await seeded(t);
  const path = `/v1/connectors/${world.known.connectorIds[1]}`;
  const { updatedAt } = ConnectorSchema.parse(await send(world, "GET", path));
  const renamed = ConnectorSchema.parse(
    await send(world, "PUT", `${path}?updatedAt=${updatedAt}`, { name: "renamed" }),
  );
  assert.equal(renamed.name, "renamed");
  assert.equal(ConnectorSchema.parse(await send(world, "GET", path)).name, "renamed");
});

test("Connectors_clearCredential clears the token of a seeded static connector without a webhook", async (t) => {
  const world = await seeded(t);
  const path = `/v1/connectors/${world.known.connectorIds[4]}`;
  const connected = ConnectorSchema.parse(await send(world, "GET", path));
  assert.equal(connected.status.state, "Connected");
  const cleared = ConnectorSchema.parse(
    await send(world, "DELETE", `${path}/credential?updatedAt=${connected.updatedAt}`),
  );
  assert.equal(cleared.status.state, "Disconnected");
  assert.equal(ConnectorSchema.parse(await send(world, "GET", path)).status.state, "Disconnected");
});

test("Connectors_delete removes a seeded connector nothing uses", async (t) => {
  const world = await seeded(t);
  const path = `/v1/connectors/${world.known.connectorIds[2]}`;
  const { updatedAt } = ConnectorSchema.parse(await send(world, "GET", path));
  await send(world, "DELETE", `${path}?updatedAt=${updatedAt}`);
  await missing(world, `/v1/connectors/${world.known.connectorIds[2]}`);
});

test("StaticConnectors_create and StaticConnectors_setToken connect a new connector", async (t) => {
  const world = await seeded(t);
  const created = ConnectorSchema.parse(
    await send(world, "POST", "/v1/static-connectors", { name: "notes", url: "https://notes.acme.test/mcp" }),
  );
  assert.equal(created.status.state, "NotConnected");
  const stored = ConnectorSchema.parse(
    await send(world, "PUT", `/v1/static-connectors/${created.connectorId}/token?updatedAt=${created.updatedAt}`, {
      value: "notes-token",
    }),
  );
  assert.equal(stored.status.state, "Connected");
  assert.equal(
    ConnectorSchema.parse(await send(world, "GET", `/v1/connectors/${created.connectorId}`)).status.state,
    "Connected",
  );
});

const live = async (t: TestContext) => {
  const world = await seeded(t);
  await world.holdsAgentCredentials(world.known.secretSetIds[0]);
  const host = await world.hostOnline("seeded-live");
  const [personaId = ""] = world.known.personaIds;
  await send(world, "PATCH", `/v1/personas/${personaId}`, { tumpelMcp: true });
  const started = StartedSessionSchema.parse(
    await send(world, "POST", "/v1/sessions", {
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "fix the build",
    }),
  );
  const turn = TurnSchema.parse(await send(world, "GET", `/v1/turns/${started.turn.turnId}`));
  assert.notEqual(turn.state, "Failed", JSON.stringify(turn));
  return { world, host, started };
};

test("Sessions_start starts a session next to the seeded ones and offers its turn to the host", async (t) => {
  const { world, host, started } = await live(t);
  assert.equal(host.takeOffer().turnId, started.turn.turnId);
  const read = SessionSchema.parse(await send(world, "GET", `/v1/sessions/${started.session.sessionId}`));
  assert.equal(read.lastTurnId, started.turn.turnId);
});

test("Turns_steer steers a running turn on the seeded world", async (t) => {
  const { world, host, started } = await live(t);
  await host.claims(host.takeOffer());
  const path = `/v1/turns/${started.turn.turnId}/steers`;
  const steer = SteerSchema.parse(await send(world, "POST", path, { prompt: "run the tests first" }));
  assert.equal(steer.state, "Pending");
  const steers = listItems(SteerSchema).parse(await send(world, "GET", path));
  assert.deepEqual(
    steers.map(({ steerId }) => steerId),
    [steer.steerId],
  );
});

test("Turns_cancel cancels a turn waiting behind the running one on the seeded world", async (t) => {
  const { world, host, started } = await live(t);
  await host.claims(host.takeOffer());
  const path = `/v1/sessions/${started.session.sessionId}`;
  const waiting = TurnSchema.parse(await send(world, "POST", `${path}/turns`, { prompt: "then this" }));
  const cancelled = TurnSchema.parse(await send(world, "POST", `/v1/turns/${waiting.turnId}/cancel`));
  assert.equal(cancelled.state, "Failed");
  const read = TurnSchema.parse(await send(world, "GET", `/v1/turns/${waiting.turnId}`));
  assert.equal(read.state === "Failed" && read.reason, "Cancelled");
});

test("Turns_send queues the next turn of a seeded-world session behind the running one", async (t) => {
  const { world, host, started } = await live(t);
  await host.claims(host.takeOffer());
  const path = `/v1/sessions/${started.session.sessionId}`;
  const sent = TurnSchema.parse(await send(world, "POST", `${path}/turns`, { prompt: "try again" }));
  const turns = listItems(TurnSummarySchema).parse(await send(world, "GET", `${path}/turns`));
  assert.ok(turns.some(({ turnId }) => turnId === sent.turnId));
  assert.equal(TurnSchema.parse(await send(world, "GET", `/v1/turns/${sent.turnId}`)).prompt, "try again");
});

test("Sessions_stop stops a running seeded-world session and cancels its turn", async (t) => {
  const { world, host, started } = await live(t);
  await host.claims(host.takeOffer());
  const path = `/v1/sessions/${started.session.sessionId}`;
  const stopped = SessionSchema.parse(await send(world, "POST", `${path}/stop?cancelTurn=true`));
  assert.ok(["Stopping", "Stopped"].includes(stopped.state), stopped.state);
  assert.equal(SessionSchema.parse(await send(world, "GET", path)).state, stopped.state);
  assert.equal(TurnSchema.parse(await send(world, "GET", `/v1/turns/${started.turn.turnId}`)).state, "Failed");
});

test("Subscriptions_create subscribes a seeded-world session to its crew's events", async (t) => {
  const { world, started } = await live(t);
  const created = SubscriptionSchema.parse(
    await send(world, "POST", "/v1/subscriptions", {
      sessionId: started.session.sessionId,
      prompt: "hand out the next step",
      goal: "the epic is merged",
      events: ["TurnFailed"],
      crewTags: ["crew:seeded"],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }),
  );
  const read = SubscriptionSchema.parse(await send(world, "GET", `/v1/subscriptions/${created.subscriptionId}`));
  assert.deepEqual(read.crewTags, ["crew:seeded"]);
});

test("ClaudeSetups_start starts a Claude setup for a seeded secret set", async (t) => {
  const { world } = await live(t);
  const secretSetId = world.known.secretSetIds[3];
  const started = ClaudeSetupSchema.parse(await send(world, "POST", "/v1/claude-setups", { secretSetId }));
  assert.equal(started.secretSetId, secretSetId);
  const read = ClaudeSetupSchema.parse(await send(world, "GET", `/v1/claude-setups/${started.claudeSetupId}`));
  assert.equal(read.status.state, started.status.state);
});

test("Personas_update replaces a persona written at an older migration step", async (t) => {
  const world = await seeded(t);
  const path = `/v1/personas/${world.known.personaIds[0]}`;
  const persona = PersonaSchema.parse(await send(world, "GET", path));
  const { secretSetIds, connectorIds, boxMemoryMib, boxDiskMib, boxRetention, tumpelMcp } = persona;
  const body = {
    name: "Builder renamed",
    secretSetIds,
    connectorIds,
    boxMemoryMib,
    boxDiskMib,
    boxRetention,
    tumpelMcp,
    files: [],
  };
  assert.equal(PersonaSchema.parse(await send(world, "PUT", path, body)).name, "Builder renamed");
  assert.equal(PersonaSchema.parse(await send(world, "GET", path)).name, "Builder renamed");
});

test("Personas_patchFile and Personas_uploadFile add files to a seeded persona", async (t) => {
  const world = await seeded(t);
  const path = `/v1/personas/${world.known.personaIds[0]}`;
  const content = Buffer.from("Review carefully.\n").toString("base64");
  const patched = PersonaSchema.parse(
    await send(world, "POST", `${path}/file-patches`, {
      kind: "Put",
      file: { source: "Inline", mediaType: "text/plain", path: ".claude/CLAUDE.md", content },
    }),
  );
  assert.deepEqual(
    patched.files.map((file) => file.path),
    [".claude/CLAUDE.md"],
  );
  const read = PersonaSchema.parse(await send(world, "GET", path));
  assert.deepEqual(
    read.files.map((file) => file.path),
    [".claude/CLAUDE.md"],
  );
  const upload = PersonaFileUploadSchema.parse(
    await send(world, "POST", "/v1/personas/file-uploads", { digest: "a".repeat(64), sizeBytes: 100_000 }),
  );
  assert.equal(upload.digest, "a".repeat(64));
});

test("SecretSets_update and SecretSets_patch change a seeded secret set", async (t) => {
  const world = await seeded(t);
  const path = `/v1/secret-sets/${world.known.secretSetIds[2]}`;
  const names = (set: unknown): string[] => SecretSetSchema.parse(set).keys.map(({ name }) => name);
  const replaced = await send(world, "PUT", path, {
    name: "set-2-renamed",
    secrets: [{ kind: "Variable", name: "FIRST", value: "one" }],
  });
  assert.deepEqual(names(replaced), ["FIRST"]);
  const patched = await send(world, "PATCH", path, { secrets: [{ kind: "Variable", name: "SECOND", value: "two" }] });
  assert.deepEqual(names(patched).sort(), ["FIRST", "SECOND"]);
  const read = SecretSetSchema.parse(await send(world, "GET", path));
  assert.equal(read.name, "set-2-renamed");
  assert.deepEqual(names(read).sort(), ["FIRST", "SECOND"]);
});

test("Arbiters_create, Arbiters_update and Arbiters_delete change the seeded arbiters", async (t) => {
  const world = await seeded(t);
  const secretSetId = world.known.secretSetIds[3];
  const judge = (name: string) => ({ name, provider: "OpenRouter", model: "typesafe/jev-1.14", secretSetId });
  const created = ArbiterSchema.parse(await send(world, "POST", "/v1/arbiters", judge("judge-new")));
  const path = `/v1/arbiters/${created.arbiterId}`;
  assert.equal(ArbiterSchema.parse(await send(world, "PUT", path, judge("judge-renamed"))).name, "judge-renamed");
  assert.equal(ArbiterSchema.parse(await send(world, "GET", path)).name, "judge-renamed");
  await send(world, "DELETE", path);
  await missing(world, path);
});

test("PushSubscriptions_create and PushSubscriptions_delete change the seeded push subscriptions", async (t) => {
  const world = await seeded(t);
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const p256dh = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x ?? "", "base64url"),
    Buffer.from(jwk.y ?? "", "base64url"),
  ]).toString("base64url");
  const created = PushSubscriptionSchema.parse(
    await send(world, "POST", "/v1/push-subscriptions", {
      endpoint: "https://push.scenario.test/send/new-device",
      events: ["TurnFailed"],
      keys: { p256dh, auth: randomBytes(16).toString("base64url") },
    }),
  );
  const ids = async (): Promise<string[]> =>
    listItems(PushSubscriptionSchema)
      .parse(await send(world, "GET", "/v1/push-subscriptions"))
      .map(({ pushSubscriptionId }) => pushSubscriptionId);
  assert.ok((await ids()).includes(created.pushSubscriptionId));
  await send(world, "DELETE", `/v1/push-subscriptions/${created.pushSubscriptionId}`);
  assert.equal((await ids()).includes(created.pushSubscriptionId), false);
});

test("Triggers_test matches a draft GitHub trigger against a payload on the seeded world", async (t) => {
  const world = await seeded(t);
  const result = TriggerTestResultSchema.parse(
    await send(world, "POST", "/v1/triggers/test", {
      kind: "Draft",
      trigger: {
        name: "draft",
        source: { kind: "GitHub", event: "push", conditions: [{ field: "ref", values: ["refs/heads/main"] }] },
        personaId: world.known.personaIds[0],
        model: "opus",
        prompt: "Look at {{repository.full_name}}",
      },
      payload: { ref: "refs/heads/main", repository: { full_name: "acme/app" } },
    }),
  );
  assert.equal(result.matched, true);
  assert.equal(result.prompt, "Look at acme/app");
});

test("Hosts_enrol enrols a host next to the seeded ones", async (t) => {
  const world = await seeded(t);
  const { hostId } = await world.enrol(world.owner, "enrolled-new");
  const hosts = listItems(HostSchema).parse(await send(world, "GET", "/v1/hosts"));
  assert.equal(hosts.length, world.known.hostIds.length + 1);
  assert.ok(hosts.some((host) => host.hostId === hostId));
});

test("Tenants_signUp and the device flow sign a new person up on the seeded world", async (t) => {
  const world = await seeded(t);
  const { tenantId, token } = await world.signUp("Acme new", "founder@acme.test");
  const whoami = WhoamiSchema.parse(await send(world, "GET", "/v1/whoami"));
  assert.equal(whoami.tenant.tenantId, world.known.tenantId);
  const theirs = await world.fetch({ tenantId, token }, "GET", "/v1/whoami");
  assert.equal(WhoamiSchema.parse(await theirs.json()).tenant.tenantId, tenantId);
});

test("DeviceFlow_deny denies a device code on the seeded world", async (t) => {
  const world = await seeded(t);
  const started = DeviceAuthorizationSchema.parse(
    await (await world.postJson("/v1/device/code", { device_name: "unwanted" })).json(),
  );
  const denied = await world.postJson(
    "/v1/device/deny",
    { userCode: started.user_code },
    world.browser(`${world.known.principalId}@scenario.test`),
  );
  assert.equal(denied.status, 204, await denied.text());
  await world.passes(started.interval * 1000);
  const polled = await world.postJson("/v1/device/token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: started.device_code,
  });
  assert.equal(polled.status, 400);
  assert.equal((await polled.json()).error, "invalid_grant");
});

test("Invitations_accept adds an invited person to the seeded members", async (t) => {
  const world = await seeded(t);
  const created = InvitationCreatedSchema.parse(
    await send(world, "POST", "/v1/invitations", { email: "newbie@acme.test", role: "Member" }),
  );
  const token = new URL(created.acceptUrl).searchParams.get("token");
  const accepted = await world.postJson("/v1/invitations/accept", { token }, world.browser("newbie@acme.test"));
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.equal(WhoamiSchema.parse(await accepted.json()).principal.role, "Member");
  const members = listItems(PrincipalSchema).parse(await send(world, "GET", "/v1/members"));
  assert.ok(members.some(({ email }) => email === "newbie@acme.test"));
});
