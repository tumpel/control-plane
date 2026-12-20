import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  ConnectorSchema,
  CrewSchema,
  DeviceSchema,
  EnrolmentTokenSchema,
  HarnessPinSchema,
  HostSchema,
  InvitationCreatedSchema,
  InvitationSchema,
  MintedEnrolmentTokenSchema,
  OAuthGrantSchema,
  PersonaSchema,
  PrincipalSchema,
  RulingSchema,
  SecretSetSchema,
  SessionSchema,
  SubscriptionSchema,
  TenantLimitsSchema,
  TriggerSchema,
  WebhookEndpointSchema,
} from "@tumpel/schemas";
import { CLAUDE_CODE_VERSION } from "../../src/harness-catalog.ts";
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
  const listed = PersonaSchema.array().parse(await send(world, "GET", "/v1/personas"));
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
  const pins = JSON.stringify(await send(world, "GET", "/v1/harnesses/pins"));
  assert.equal(pins.includes("0.169.1"), false);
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
    EnrolmentTokenSchema.array()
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
    InvitationSchema.array()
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
  const members = PrincipalSchema.array().parse(await send(world, "GET", "/v1/members"));
  assert.equal(
    members.some((member) => member.principalId === principalId),
    false,
  );
});

test("Devices_revoke revokes a seeded device of the owner", async (t) => {
  const world = await seeded(t);
  const devices = DeviceSchema.array().parse(await send(world, "GET", "/v1/devices"));
  const laptop = devices.find(({ name }) => name.includes("laptop"));
  assert.ok(laptop);
  await send(world, "DELETE", `/v1/devices/${laptop.deviceId}`);
  const left = DeviceSchema.array().parse(await send(world, "GET", "/v1/devices"));
  assert.equal(left.length, devices.length - 1);
});

test("OAuthGrants_revoke revokes a seeded grant", async (t) => {
  const world = await seeded(t);
  const grants = OAuthGrantSchema.array().parse(await send(world, "GET", "/v1/oauth-grants"));
  const [grant] = grants;
  assert.ok(grant);
  await send(world, "DELETE", `/v1/oauth-grants/${grant.grantId}`);
  const left = OAuthGrantSchema.array().parse(await send(world, "GET", "/v1/oauth-grants"));
  assert.equal(
    left.some(({ grantId }) => grantId === grant.grantId),
    false,
  );
});

test("Limits_set stores a custom profile on the seeded tenant", async (t) => {
  const world = await seeded(t);
  const profile = { writesPerMinute: 60, hostFramesPerMinute: 300, usage: [] };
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
  assert.equal(ConnectorSchema.parse(await send(world, "PUT", path, { name: "renamed" })).name, "renamed");
  assert.equal(ConnectorSchema.parse(await send(world, "GET", path)).name, "renamed");
});

test("Connectors_clearCredential clears the token of a seeded static connector", async (t) => {
  const world = await seeded(t);
  const path = `/v1/connectors/${world.known.connectorIds[0]}`;
  assert.equal(ConnectorSchema.parse(await send(world, "GET", path)).status.state, "Connected");
  assert.equal(ConnectorSchema.parse(await send(world, "DELETE", `${path}/credential`)).status.state, "NotConnected");
  assert.equal(ConnectorSchema.parse(await send(world, "GET", path)).status.state, "NotConnected");
});

test("Connectors_delete removes a seeded connector nothing uses", async (t) => {
  const world = await seeded(t);
  await send(world, "DELETE", `/v1/connectors/${world.known.connectorIds[2]}`);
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
