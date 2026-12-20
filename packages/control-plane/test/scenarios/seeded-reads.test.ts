import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { EventPageSchema } from "@tumpel/schemas";
import { ANALYTICS_VARS, answersAnalytics } from "./harness/analytics.ts";
import type { Known } from "./harness/dataset.ts";
import { World } from "./harness/world.ts";

const read = async (t: TestContext, path: (known: Known) => string): Promise<{ body: string; known: Known }> => {
  const world = await World.seeded(undefined, { vars: ANALYTICS_VARS });
  t.after(() => world.close());
  answersAnalytics(t, world.dataPoints);
  const response = await world.fetch(world.owner, "GET", path(world.known));
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return { body, known: world.known };
};

const holdsSome = (body: string, ids: readonly string[]): void =>
  assert.ok(
    ids.some((id) => body.includes(id)),
    `the answer holds none of the ${ids.length} seeded ids: ${body.slice(0, 500)}`,
  );

const window = (known: Known): string =>
  new URLSearchParams({
    from: new Date(known.pointsFrom).toISOString(),
    to: new Date(known.pointsTo).toISOString(),
  }).toString();

test("Identity_whoami answers on the seeded world", async (t) => {
  const { body, known } = await read(t, () => "/v1/whoami");
  assert.ok(body.includes(known.tenantId));
});

test("Identity_listTenants lists every tenant the seeded owner belongs to", async (t) => {
  const { body, known } = await read(t, () => "/v1/whoami/tenants");
  assert.ok(body.includes(known.tenantId));
  assert.ok(body.includes(known.otherTenantId));
});

test("Devices_list lists the seeded owner's devices", async (t) => {
  const { body } = await read(t, () => "/v1/devices");
  assert.ok(body.includes("laptop"));
});

test("OAuthGrants_list lists the seeded owner's grants", async (t) => {
  const { body } = await read(t, () => "/v1/oauth-grants");
  assert.ok(body.includes("Claude Desktop"));
});

test("Members_list lists the seeded members", async (t) => {
  const { body } = await read(t, () => "/v1/members");
  assert.ok(body.includes("member-1@acme.test"));
});

test("Invitations_list lists the seeded invitations", async (t) => {
  const { body } = await read(t, () => "/v1/invitations");
  assert.ok(body.includes("invitee-0@acme.test"));
});

test("EnrolmentTokens_list lists the seeded enrolment tokens", async (t) => {
  const { body } = await read(t, () => "/v1/enrolment-tokens");
  assert.ok(body.includes("Spent"));
});

test("Hosts_list lists hosts enrolled before and after the latest central migrations", async (t) => {
  const { body, known } = await read(t, () => "/v1/hosts");
  for (const hostId of known.hostIds) assert.ok(body.includes(hostId), hostId);
});

test("Hosts_get reads a seeded host", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/hosts/${seeded.hostIds[1]}`);
  assert.ok(body.includes(known.hostIds[1] ?? "none"));
});

test("Hosts_listUsage reads the seeded host reports", async (t) => {
  const { body, known } = await read(t, () => "/v1/hosts/usage");
  holdsSome(body, known.hostIds);
});

test("HarnessCatalog_list answers on the seeded world", async (t) => {
  const { body } = await read(t, () => "/v1/harnesses");
  assert.ok(body.includes("ClaudeCode"));
});

test("HarnessCatalog_listPins reads the seeded pins", async (t) => {
  const { body } = await read(t, () => "/v1/harnesses/pins");
  assert.ok(body.includes("ClaudeCode"));
});

test("Limits_get answers on the seeded world", async (t) => {
  const { body } = await read(t, () => "/v1/limits");
  assert.ok(body.includes("profile"));
});

test("Personas_list lists personas written before and after the persona secret set migration", async (t) => {
  const { body, known } = await read(t, () => "/v1/personas");
  for (const personaId of known.personaIds) assert.ok(body.includes(personaId), personaId);
});

test("Personas_listMetadata lists the seeded personas", async (t) => {
  const { body, known } = await read(t, () => "/v2/personas");
  for (const personaId of known.personaIds) assert.ok(body.includes(personaId), personaId);
});

test("Personas_get reads a persona written at an older migration step", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/personas/${seeded.personaIds[0]}`);
  assert.ok(body.includes(known.secretSetIds[0] ?? "none"));
});

test("SecretSets_list lists the seeded secret sets", async (t) => {
  const { body, known } = await read(t, () => "/v1/secret-sets");
  holdsSome(body, known.secretSetIds);
});

test("SecretSets_get reads a secret set written at an older migration step", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/secret-sets/${seeded.secretSetIds[1]}`);
  assert.ok(body.includes(known.secretSetIds[1] ?? "none"));
});

test("Crews_list lists the seeded crews", async (t) => {
  const { body, known } = await read(t, () => "/v1/crews");
  for (const crewId of known.crewIds) assert.ok(body.includes(crewId), crewId);
});

test("Crews_get reads a crew with an arbiter picker", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/crews/${seeded.crewIds[1]}`);
  assert.ok(body.includes("Arbiter"));
  holdsSome(body, known.arbiterIds);
});

test("Arbiters_list lists the seeded arbiters", async (t) => {
  const { body, known } = await read(t, () => "/v1/arbiters");
  for (const arbiterId of known.arbiterIds) assert.ok(body.includes(arbiterId), arbiterId);
});

test("Arbiters_get reads a seeded arbiter", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/arbiters/${seeded.arbiterIds[0]}`);
  assert.ok(body.includes(known.arbiterIds[0] ?? "none"));
});

test("Rulings_list pages through more rulings than one page holds", async (t) => {
  const { body, known } = await read(t, () => "/v1/rulings");
  holdsSome(body, known.rulingIds);
});

test("Rulings_get reads a seeded ruling and its stored document", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/rulings/${seeded.rulingIds[0]}`);
  assert.ok(body.includes("A second persona reviews the change"));
});

test("Sessions_list lists sessions written before and after the session names migration", async (t) => {
  const { body, known } = await read(t, () => "/v1/sessions");
  holdsSome(body, known.sessionIds);
});

test("Sessions_get reads a session written at an older migration step", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/sessions/${seeded.oldSessionIds[0]}`);
  assert.ok(body.includes(known.oldSessionIds[0] ?? "none"));
});

test("Sessions_get reads an archived seeded session", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/sessions/${seeded.archivedSessionId}`);
  assert.ok(body.includes("Archived"));
});

test("Sessions_listCredentialHandovers reads the seeded handovers", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/sessions/${seeded.handoverSessionId}/credential-handovers`);
  assert.ok(body.includes("repositoryCredentialSource"));
});

test("Sessions_listStopFailures reads the seeded stop failures", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/sessions/${seeded.stopFailureSessionId}/stop-failures`);
  assert.ok(body.includes("reason"));
});

test("Snapshots_list reads the seeded snapshots of a session", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/sessions/${seeded.snapshotSessionId}/snapshots`);
  assert.ok(body.includes(known.snapshotId));
});

test("Snapshots_get reads a seeded snapshot", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/snapshots/${seeded.snapshotId}`);
  assert.ok(body.includes("Stored"));
});

test("Transcripts_read answers for a seeded session", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/sessions/${seeded.sessionIds[0]}/transcript`);
  assert.ok(body.length > 0, known.sessionIds[0]);
});

test("Turns_list lists the turns of a seeded session", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/sessions/${seeded.sessionIds[0]}/turns`);
  holdsSome(body, known.turnIds);
});

test("Turns_get reads a seeded failed turn", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/turns/${seeded.failedTurnId}`);
  assert.ok(body.includes("Failed"));
});

test("Turns_getFailure reads the failure of a seeded turn", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/turns/${seeded.failedTurnId}/failure`);
  assert.ok(body.includes("NotClaimed"));
});

test("Turns_listSteers reads the steers of a seeded turn", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/turns/${seeded.steeredTurnId}/steers`);
  assert.ok(body.includes(known.steeredTurnId));
});

test("Subscriptions_list lists the seeded subscriptions in every state", async (t) => {
  const { body } = await read(t, () => "/v1/subscriptions");
  for (const state of ["Active", "Paused", "Ended"]) assert.ok(body.includes(state), state);
});

test("Subscriptions_get reads a seeded subscription", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/subscriptions/${seeded.subscriptionIds[0]}`);
  assert.ok(body.includes(known.subscriptionIds[0] ?? "none"));
});

test("Triggers_list lists the seeded GitHub and schedule triggers", async (t) => {
  const { body, known } = await read(t, () => "/v1/triggers");
  for (const triggerId of known.triggerIds) assert.ok(body.includes(triggerId), triggerId);
});

test("Triggers_get reads a seeded schedule trigger", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/triggers/${seeded.triggerIds.at(-1)}`);
  assert.ok(body.includes("Schedule"));
});

test("Prebuilds_list lists the seeded prebuilds", async (t) => {
  const { body, known } = await read(t, () => "/v1/prebuilds");
  holdsSome(body, known.prebuildIds);
});

test("Prebuilds_listLatest reads the latest seeded prebuilds", async (t) => {
  const { body, known } = await read(t, () => "/v1/prebuilds/latest");
  holdsSome(body, known.prebuildIds);
});

test("Prebuilds_get reads a seeded prebuild", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/prebuilds/${seeded.prebuildIds[0]}`);
  assert.ok(body.includes(known.prebuildIds[0] ?? "none"));
});

test("Prebuilds_getFailure reads the failure of a seeded prebuild", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/prebuilds/${seeded.failedPrebuildId}/failure`);
  assert.ok(body.includes("Fix the devcontainer"));
});

test("ClaudeSetups_list lists the seeded Claude setups", async (t) => {
  const { body, known } = await read(t, () => "/v1/claude-setups");
  holdsSome(body, known.claudeSetupIds);
});

test("ClaudeSetups_get reads a seeded Claude setup waiting for its code", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/claude-setups/${seeded.claudeSetupIds[1]}`);
  assert.ok(body.includes("AwaitingCode"));
});

test("Connectors_list lists the seeded connectors", async (t) => {
  const { body, known } = await read(t, () => "/v1/connectors");
  for (const connectorId of known.connectorIds) assert.ok(body.includes(connectorId), connectorId);
});

test("Connectors_get reads a seeded connector", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/connectors/${seeded.connectorIds[0]}`);
  assert.ok(body.includes(known.connectorIds[0] ?? "none"));
});

test("Connections_list answers on the seeded world", async (t) => {
  const { body } = await read(t, () => "/v1/connections");
  assert.ok(body.includes("GitHub"));
});

test("GitHubConnections_list lists the seeded installations", async (t) => {
  const { body } = await read(t, () => "/v1/github-connection/installations");
  assert.ok(body.includes("acme"));
});

test("MistralConnections_getSignIn reads a seeded sign-in", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/mistral-connection/sign-ins/${seeded.mistralSignInIds[0]}`);
  assert.ok(body.includes(known.mistralSignInIds[0] ?? "none"));
});

test("OpenRouterConnections_getAuthorization reads a seeded authorization", async (t) => {
  const { body, known } = await read(
    t,
    (seeded) => `/v1/openrouter-connection/authorizations/${seeded.openRouterAuthorizationIds[0]}`,
  );
  assert.ok(body.includes(known.openRouterAuthorizationIds[0] ?? "none"));
});

test("PushSubscriptions_list lists the seeded push subscriptions", async (t) => {
  const { body } = await read(t, () => "/v1/push-subscriptions");
  assert.ok(body.includes("pushSubscriptionId"));
});

test("WebhookEndpoints_list lists the seeded endpoints and their delivery state", async (t) => {
  const { body } = await read(t, () => "/v1/webhook-endpoints");
  assert.ok(body.includes("Failing"));
  assert.ok(body.includes("Delivering"));
});

test("WebhookEndpoints_get reads a seeded endpoint", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/webhook-endpoints/${seeded.webhookEndpointIds[0]}`);
  assert.ok(body.includes(known.webhookEndpointIds[0] ?? "none"));
});

test("Events_list pages the seeded event history across page boundaries", async (t) => {
  const { body } = await read(t, () => "/v1/events?afterEventId=0");
  const page = EventPageSchema.parse(JSON.parse(body));
  assert.equal(page.events.length, 100);
  assert.equal(page.events[0]?.eventId, 1);
  assert.equal(page.lastEventId, 100);
});

test("Metrics_catalog lists the seeded metrics", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/metrics?${window(seeded)}`);
  assert.ok(body.includes(known.sampleMetric));
  assert.ok(body.includes(known.turnMetric));
});

test("Metrics_query reads hour buckets of a seeded metric", async (t) => {
  const { body } = await read(t, (seeded) => `/v1/metrics/${seeded.sampleMetric}/series?${window(seeded)}&bucket=Hour`);
  assert.ok(body.includes("points"));
});

test("Metrics_turns pages the turn points of a seeded metric", async (t) => {
  const { body, known } = await read(t, (seeded) => `/v1/metrics/${seeded.turnMetric}/turns?${window(seeded)}`);
  holdsSome(body, known.turnIds);
});
