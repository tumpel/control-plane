import assert from "node:assert/strict";
import { test } from "node:test";
import { ProblemSchema, SecretSetSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";
import { claimedForeman, tool } from "./trigger-fixtures.ts";

const REFUSED = /refuses calls from inside a tumpel session/;

const PERSON_ONLY: [string, string][] = [
  ["POST", "/v1/enrolment-tokens"],
  ["DELETE", "/v1/enrolment-tokens/token-1"],
  ["POST", "/v1/invitations"],
  ["DELETE", "/v1/invitations/invitation-1"],
  ["DELETE", "/v1/members/principal-1"],
  ["PUT", "/v1/limits"],
  ["PUT", "/v1/harnesses/pins"],
  ["DELETE", "/v1/harnesses/pins/ClaudeCode"],
  ["PATCH", "/v1/hosts/host-1"],
  ["PUT", "/v1/hosts/host-1/labels"],
  ["PATCH", "/v1/hosts/host-1/labels"],
  ["POST", "/v1/hosts/host-1/revoke"],
  ["POST", "/v1/github-connection/start"],
  ["DELETE", "/v1/github-connection/installations/1"],
  ["POST", "/v1/static-connectors"],
  ["POST", "/v1/oauth-connectors"],
  ["PUT", "/v1/connectors/connector-1"],
  ["DELETE", "/v1/connectors/connector-1"],
  ["DELETE", "/v1/connectors/connector-1/credential"],
  ["POST", "/v1/oauth-connectors/connector-1/authorize"],
  ["PUT", "/v1/static-connectors/connector-1/token"],
  ["POST", "/v1/claude-setups"],
  ["POST", "/v1/claude-setups/setup-1/code"],
  ["POST", "/v1/openrouter-connection/authorize"],
  ["DELETE", "/v1/devices/device-1"],
  ["DELETE", "/v1/oauth-grants/grant-1"],
  ["POST", "/v1/tenant-config/apply"],
  ["POST", "/v1/secret-sets"],
  ["PUT", "/v1/secret-sets/set-1"],
  ["PATCH", "/v1/secret-sets/set-1"],
  ["DELETE", "/v1/secret-sets/set-1"],
  ["PUT", "/v1/secret-sets/set-1/members"],
  ["DELETE", "/v1/secret-sets/set-1/members/NAME"],
  ["POST", "/v1/prebuilds"],
  ["POST", "/v1/prebuild-templates/pull-request"],
  ["POST", "/v1/push-subscriptions"],
  ["POST", "/v1/webhook-endpoints"],
];

test("a turn token is refused 403 on every person-only route over REST and MCP, and a device token is not", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { token } = await claimedForeman(world, host, await mcpPersona(world));

  for (const [method, path] of PERSON_ONLY) {
    const refused = await world.fetch(token, method, path, "{}");
    assert.equal(refused.status, 403, `${method} ${path} answered ${refused.status}`);
    const problem = ProblemSchema.parse(await refused.json());
    assert.equal(problem.code, "Forbidden");
    assert.match(problem.detail, REFUSED, `${method} ${path}`);
    const person = await world.fetch(world.owner, method, path, "{}");
    const answer = person.status === 403 ? ProblemSchema.parse(await person.json()).detail : "";
    assert.doesNotMatch(answer, REFUSED, `${method} ${path} refused a device token`);
  }

  const mint = { expiresInSeconds: 3600 };
  const invite = { email: "crew@example.com", role: "Member" };
  assert.equal((await world.fetch(token, "POST", "/v1/enrolment-tokens", JSON.stringify(mint))).status, 403);
  assert.equal((await world.fetch(world.owner, "POST", "/v1/enrolment-tokens", JSON.stringify(mint))).status, 200);
  assert.equal((await world.fetch(token, "POST", "/v1/invitations", JSON.stringify(invite))).status, 403);
  assert.equal((await world.fetch(world.owner, "POST", "/v1/invitations", JSON.stringify(invite))).status, 200);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "crew", secrets: [] }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const { secretSetId } = SecretSetSchema.parse(await created.json());
  const member = JSON.stringify({ kind: "Variable", name: "TOKEN", value: "value" });
  assert.equal((await world.fetch(token, "PUT", `/v1/secret-sets/${secretSetId}/members`, member)).status, 403);
  assert.equal((await world.fetch(world.owner, "PUT", `/v1/secret-sets/${secretSetId}/members`, member)).status, 200);
  assert.equal((await world.fetch(token, "DELETE", `/v1/secret-sets/${secretSetId}/members/TOKEN`)).status, 403);
  assert.equal((await world.fetch(world.owner, "DELETE", `/v1/secret-sets/${secretSetId}/members/TOKEN`)).status, 200);

  const calls: [string, Record<string, unknown>][] = [
    ["tumpel_host_mint_token", mint],
    ["tumpel_invitation_create", invite],
    ["tumpel_secret_set_remove_member", { secretSetId, name: "TOKEN" }],
    ["tumpel_secret_set_delete", { secretSetId }],
    ["tumpel_limits_set", { reset: true }],
    ["tumpel_host_revoke", { hostId: host.hostId }],
    ["tumpel_devices_revoke", { deviceId: "device-1" }],
  ];
  for (const [name, args] of calls) {
    const called = await tool(world, token, name, args);
    assert.equal(called.ok, false, `${name} answered ${called.text}`);
    assert.match(called.text, REFUSED, name);
  }
  const minted = await tool(world, world.owner, "tumpel_host_mint_token", mint);
  assert.equal(minted.ok, true, minted.text);
});

test("a turn keeps its crew operations, may edit a persona's other fields and is refused a persona write that changes its set", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session, token } = await claimedForeman(world, host, personaId);
  const other = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({
      name: "other",
      secrets: [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-other" }],
    }),
  );
  const { secretSetId } = SecretSetSchema.parse(await other.json());

  const renamed = await world.fetch(token, "PATCH", `/v1/personas/${personaId}`, JSON.stringify({ name: "Renamed" }));
  assert.equal(renamed.status, 200, await renamed.clone().text());
  const moved = await world.fetch(token, "PATCH", `/v1/personas/${personaId}`, JSON.stringify({ secretSetId }));
  assert.equal(moved.status, 403);
  assert.match(ProblemSchema.parse(await moved.json()).detail, /only a person chooses which secrets/);
  const persona = await world.fetch(token, "GET", `/v1/personas/${personaId}`);
  const current = await persona.json();
  const replaced = await world.fetch(
    token,
    "PUT",
    `/v1/personas/${personaId}`,
    JSON.stringify({ name: current.name, secretSetId, connectorIds: [], files: [] }),
  );
  assert.equal(replaced.status, 403);
  const createdByTurn = await world.fetch(
    token,
    "POST",
    "/v1/personas",
    JSON.stringify({ name: "Crew", harness: "ClaudeCode", secretSetId, connectorIds: [] }),
  );
  assert.equal(createdByTurn.status, 403);
  const movedByPerson = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${personaId}`,
    JSON.stringify({ secretSetId }),
  );
  assert.equal(movedByPerson.status, 200, await movedByPerson.clone().text());

  const tagged = await world.fetch(
    token,
    "PUT",
    `/v1/sessions/${session.sessionId}/tags`,
    JSON.stringify({ tags: ["crew:a"] }),
  );
  assert.equal(tagged.status, 200, await tagged.clone().text());
  const planned = await world.fetch(token, "POST", "/v1/tenant-config/plan", "{}");
  assert.notEqual(planned.status, 403);
  assert.equal((await world.fetch(token, "GET", "/v1/hosts")).status, 200);
  assert.equal((await world.fetch(token, "GET", "/v1/secret-sets")).status, 200);
});

test("a turn token acts only in its own tenant, never on another session's subscription, and stops working when its turn ends", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  const crew = await claimedForeman(world, host, personaId);

  const outsider = await world.tenant("outsider", "Free");
  const foreign = await world.fetch(
    outsider,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "theirs", secrets: [] }),
  );
  assert.equal(foreign.status, 200, await foreign.clone().text());
  const { secretSetId } = SecretSetSchema.parse(await foreign.json());
  assert.equal((await world.fetch(crew.token, "GET", `/v1/secret-sets/${secretSetId}`)).status, 404);
  const listed = SecretSetSchema.array().parse(await (await world.fetch(crew.token, "GET", "/v1/secret-sets")).json());
  assert.deepEqual(
    listed.filter((set) => set.secretSetId === secretSetId),
    [],
  );

  const subscription = await world.subscribe(foreman.session, {
    prompt: "keep going",
    goal: "done",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const paused = await tool(world, crew.token, "tumpel_subscription_pause", {
    subscriptionId: subscription.subscriptionId,
    message: "stop",
  });
  assert.equal(paused.ok, false, paused.text);
  assert.match(paused.text, /a session changes only its own subscriptions/);

  assert.equal((await world.fetch(crew.token, "GET", "/v1/whoami")).status, 200);
  await host.finishes(crew.offer);
  assert.equal((await world.fetch(crew.token, "GET", "/v1/whoami")).status, 401);
  assert.equal((await world.fetch(crew.token, "POST", "/v1/enrolment-tokens", "{}")).status, 401);
});
