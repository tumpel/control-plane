import assert from "node:assert/strict";
import { test } from "node:test";
import { SecretSetPageSchema } from "@tumpel/list-schemas";
import {
  PersonaSchema,
  PrepareOfferResultSchema,
  ProblemSchema,
  RemoveSecretMemberResultSchema,
  SecretSetSchema,
  SetSecretMemberResultSchema,
  StartedSessionSchema,
  TenantApiProtocol,
  WhoamiWithEndpointSchema,
} from "@tumpel/schemas";
import { TenantApiProtocol as SecretOwnershipProtocol } from "@tumpel/secret-schemas";
import { TENANT_OPERATIONS, type TenantRequest } from "../../src/tenant-api.ts";
import { request } from "./harness/server.ts";
import { type Host, PRINCIPAL_ID, TENANT_ID, type TurnOffer, World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";
import { claimedForeman, tool, turnToken } from "./trigger-fixtures.ts";

const SECRET_A = "cf-secret-value-first-never-shown";
const SECRET_B = "cf-secret-value-second-never-shown";
const GIVE_UP_MS = 5_000;
const { setTimeout: realSetTimeout } = globalThis;

const jsonBody = (value: unknown): string => JSON.stringify(value);

const endTurn = async (world: World, host: Host, offer: TurnOffer): Promise<void> => {
  host.send({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HarnessExited",
    detail: "the harness exited",
    failedAt: new Date().toISOString(),
  });
  const deadline = performance.now() + GIVE_UP_MS;
  const stateOf = () => world.tenantSql().exec("SELECT state FROM turns WHERE turn_id = ?", offer.turnId).one().state;
  while (stateOf() === "Running") {
    assert.ok(performance.now() < deadline, `turn ${offer.turnId} never left Running`);
    await world.runtime.settle();
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
};

const offerVariables = async (world: World, host: Host, offer: TurnOffer) => {
  const { prepared } = PrepareOfferResultSchema.parse(
    await world.call("prepareOffer", {
      tenantId: TENANT_ID,
      turnId: offer.turnId,
      boxId: offer.boxId,
      hostId: host.hostId,
      now: Date.now(),
    }),
  );
  assert.equal(prepared.kind, "Ready");
  return prepared.credential.variables;
};

test("whoami returns the caller origin and tumpelMcp turns receive TUMPEL_ENDPOINT", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  const personWhoami = WhoamiWithEndpointSchema.parse(
    await (await world.fetch(world.owner, "GET", "/v1/whoami")).json(),
  );
  assert.deepEqual(personWhoami.caller, { kind: "Person", principalId: PRINCIPAL_ID });

  await world.startSession({ prompt: "no mcp", tags: [] });
  const plainOffer = host.takeOffer();
  const plainVars = await offerVariables(world, host, plainOffer);
  assert.equal(
    plainVars.some(({ name }) => name === "TUMPEL_ENDPOINT"),
    false,
  );
  await host.claims(plainOffer);
  await host.finishes(plainOffer);

  const personaId = await mcpPersona(world);
  const { session, offer, token } = await claimedForeman(world, host, personaId);

  const restWhoami = WhoamiWithEndpointSchema.parse(await (await world.fetch(token, "GET", "/v1/whoami")).json());
  assert.deepEqual(restWhoami.caller, { kind: "Turn", sessionId: session.sessionId, turnId: offer.turnId });
  const mcpWhoami = await tool(world, token, "tumpel_whoami", {});
  assert.equal(mcpWhoami.ok, true, mcpWhoami.text);
  assert.deepEqual(WhoamiWithEndpointSchema.parse(JSON.parse(mcpWhoami.text)).caller, {
    kind: "Turn",
    sessionId: session.sessionId,
    turnId: offer.turnId,
  });

  await host.finishes(offer);
  await world.sendTurn(session.sessionId, "second turn");
  const secondOffer = host.takeOffer();
  const secondVars = await offerVariables(world, host, secondOffer);
  assert.deepEqual(
    secondVars.find(({ name }) => name === "TUMPEL_ENDPOINT"),
    { name: "TUMPEL_ENDPOINT", value: world.origin },
  );
  await host.claims(secondOffer);
  await host.finishes(secondOffer);
  await world.sendTurn(session.sessionId, "third turn");
  const thirdOffer = host.takeOffer();
  const thirdVars = await offerVariables(world, host, thirdOffer);
  assert.deepEqual(
    thirdVars.find(({ name }) => name === "TUMPEL_ENDPOINT"),
    { name: "TUMPEL_ENDPOINT", value: world.origin },
  );
});

test("a turn creates a secret set, its later turns manage members without leaking values, and other callers are refused", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const first = await claimedForeman(world, host, personaId);
  const other = await claimedForeman(world, host, personaId);

  const createdResponse = await world.fetch(
    first.token,
    "POST",
    "/v1/secret-sets",
    jsonBody({
      name: "cloudflare-readonly",
      secrets: [{ kind: "Variable", name: "CF_TOKEN", value: SECRET_A }],
    }),
  );
  assert.equal(createdResponse.status, 200, await createdResponse.clone().text());
  const createdText = await createdResponse.text();
  assert.equal(createdText.includes(SECRET_A), false);
  const ownedSet = SecretSetSchema.parse(JSON.parse(createdText));
  assert.deepEqual(
    ownedSet.keys.map(({ name, kind }) => ({ name, kind })),
    [{ name: "CF_TOKEN", kind: "Variable" }],
  );
  const originRow = world
    .tenantSql()
    .exec("SELECT secret_set_id, origin_session_id, origin_turn_id FROM secret_set_origins")
    .one();
  assert.deepEqual(
    { ...originRow },
    {
      secret_set_id: ownedSet.secretSetId,
      origin_session_id: first.session.sessionId,
      origin_turn_id: first.offer.turnId,
    },
  );

  await host.finishes(first.offer);
  await world.sendTurn(first.session.sessionId, "write and remove a member in a later turn");
  const secondOffer = host.takeOffer();
  const secondToken = await turnToken(world, host, secondOffer);

  const setMemberResponse = await world.fetch(
    secondToken,
    "PUT",
    `/v1/secret-sets/${ownedSet.secretSetId}/members`,
    jsonBody({ kind: "Variable", name: "CF_EXTRA", value: SECRET_B }),
  );
  assert.equal(setMemberResponse.status, 200, await setMemberResponse.clone().text());
  const setMemberText = await setMemberResponse.text();
  assert.equal(setMemberText.includes(SECRET_A), false);
  assert.equal(setMemberText.includes(SECRET_B), false);
  assert.deepEqual(
    SecretSetSchema.parse(JSON.parse(setMemberText))
      .keys.map(({ name }) => name)
      .sort(),
    ["CF_EXTRA", "CF_TOKEN"],
  );

  const restGet = await (await world.fetch(secondToken, "GET", `/v1/secret-sets/${ownedSet.secretSetId}`)).text();
  const restList = await (await world.fetch(secondToken, "GET", "/v1/secret-sets")).text();
  const mcpGet = await tool(world, secondToken, "tumpel_secret_set_get", { secretSetId: ownedSet.secretSetId });
  const mcpList = await tool(world, secondToken, "tumpel_secret_set_list", {});
  const mcpDraft = await tool(world, secondToken, "tumpel_secret_set_set_member", {
    secretSetId: ownedSet.secretSetId,
    member: { kind: "Variable", name: "CF_TOKEN" },
  });
  assert.equal(mcpGet.ok, true, mcpGet.text);
  assert.equal(mcpList.ok, true, mcpList.text);
  assert.equal(mcpDraft.ok, true, mcpDraft.text);
  assert.match(mcpDraft.text, /from a turn of the session that owns the set/);
  for (const text of [restGet, restList, mcpGet.text, mcpList.text, mcpDraft.text]) {
    assert.equal(text.includes(SECRET_A), false);
    assert.equal(text.includes(SECRET_B), false);
  }
  assert.ok(
    SecretSetPageSchema.parse(JSON.parse(mcpList.text)).items.some((s) => s.secretSetId === ownedSet.secretSetId),
  );

  const removedRest = await world.fetch(
    secondToken,
    "DELETE",
    `/v1/secret-sets/${ownedSet.secretSetId}/members/CF_EXTRA`,
  );
  assert.equal(removedRest.status, 200, await removedRest.clone().text());
  const removedRestText = await removedRest.text();
  assert.equal(removedRestText.includes(SECRET_A), false);
  assert.equal(removedRestText.includes(SECRET_B), false);
  assert.deepEqual(
    SecretSetSchema.parse(JSON.parse(removedRestText)).keys.map(({ name }) => name),
    ["CF_TOKEN"],
  );

  const removedMcp = await tool(world, secondToken, "tumpel_secret_set_remove_member", {
    secretSetId: ownedSet.secretSetId,
    name: "CF_TOKEN",
  });
  assert.equal(removedMcp.ok, true, removedMcp.text);
  assert.equal(removedMcp.text.includes(SECRET_A), false);
  assert.deepEqual(SecretSetSchema.parse(JSON.parse(removedMcp.text)).keys, []);

  const unrelatedSet = await world.fetch(
    other.token,
    "PUT",
    `/v1/secret-sets/${ownedSet.secretSetId}/members`,
    jsonBody({ kind: "Variable", name: "NOPE", value: "x" }),
  );
  assert.equal(unrelatedSet.status, 403);
  assert.match(
    ProblemSchema.parse(await unrelatedSet.json()).detail,
    new RegExp(`Secret set "cloudflare-readonly" is owned by session ${first.session.sessionId}\\.`),
  );

  const unrelatedRemove = await world.fetch(
    other.token,
    "DELETE",
    `/v1/secret-sets/${ownedSet.secretSetId}/members/CF_TOKEN`,
  );
  assert.equal(unrelatedRemove.status, 403);
  assert.match(
    ProblemSchema.parse(await unrelatedRemove.json()).detail,
    new RegExp(`Secret set "cloudflare-readonly" is owned by session ${first.session.sessionId}\\.`),
  );

  const outsider = await world.tenant("outsider", "Free");
  const foreignSet = SecretSetSchema.parse(
    await (await world.fetch(outsider, "POST", "/v1/secret-sets", jsonBody({ name: "foreign", secrets: [] }))).json(),
  );
  for (const response of [
    await world.fetch(
      secondToken,
      "PUT",
      `/v1/secret-sets/${foreignSet.secretSetId}/members`,
      jsonBody({ kind: "Variable", name: "X", value: "y" }),
    ),
    await world.fetch(secondToken, "DELETE", `/v1/secret-sets/${foreignSet.secretSetId}/members/X`),
  ]) {
    assert.equal(response.status, 403);
    assert.equal(ProblemSchema.parse(await response.json()).code, "Forbidden");
  }

  const endedCreate = TENANT_OPERATIONS.createSecretSet.result.parse(
    await world.call("createSecretSet", {
      tenantId: TENANT_ID,
      caller: { kind: "Turn", sessionId: first.session.sessionId, turnId: first.offer.turnId },
      secretSet: { name: "ended-turn-set", secrets: [{ kind: "Variable", name: "LATE", value: "v" }] },
      githubUser: null,
      now: Date.now(),
    }),
  );
  assert.equal("kind" in endedCreate.written && endedCreate.written.kind, "Forbidden");
  assert.match("kind" in endedCreate.written ? endedCreate.written.detail : "", /no longer running/);
  assert.deepEqual(
    world.tenantSql().exec("SELECT secret_set_id FROM secret_sets WHERE name = ?", "ended-turn-set").toArray(),
    [],
  );

  const endedSet = SetSecretMemberResultSchema.parse(
    await world.call("setSecretMember", {
      tenantId: TENANT_ID,
      caller: { kind: "Turn", sessionId: first.session.sessionId, turnId: first.offer.turnId },
      secretSetId: ownedSet.secretSetId,
      member: { kind: "Variable", name: "LATE", value: "v" },
      githubUser: null,
      now: Date.now(),
    }),
  );
  assert.equal(endedSet.set.kind, "Forbidden");
  assert.match(endedSet.set.detail, /no longer running/);

  const endedRemove = RemoveSecretMemberResultSchema.parse(
    await world.call("removeSecretMember", {
      tenantId: TENANT_ID,
      caller: { kind: "Turn", sessionId: first.session.sessionId, turnId: first.offer.turnId },
      secretSetId: ownedSet.secretSetId,
      name: "CF_TOKEN",
      now: Date.now(),
    }),
  );
  assert.equal(endedRemove.removed.kind, "Forbidden");
  assert.match(endedRemove.removed.detail, /no longer running/);

  const sealing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  let held = false;
  t.mock.method(crypto.subtle, "encrypt", async (...args: Parameters<typeof encrypt>) => {
    if (!held) {
      held = true;
      sealing.resolve();
      await release.promise;
    }
    return encrypt(...args);
  });
  const racedCreate = request(`${world.origin}/v1/secret-sets`, {
    method: "POST",
    headers: { authorization: `Bearer ${secondToken.token}`, "content-type": "application/json" },
    body: jsonBody({
      name: "raced-set",
      secrets: [{ kind: "Variable", name: "RACE", value: "never-stored" }],
    }),
  });
  try {
    await sealing.promise;
    await endTurn(world, host, secondOffer);
  } finally {
    release.resolve();
  }
  const racedResponse = await racedCreate;
  assert.equal(racedResponse.status, 403, await racedResponse.clone().text());
  const racedProblem = ProblemSchema.parse(await racedResponse.json());
  assert.equal(racedProblem.code, "Forbidden");
  assert.match(racedProblem.detail, /no longer running/);
  assert.deepEqual(
    world.tenantSql().exec("SELECT secret_set_id FROM secret_sets WHERE name = ?", "raced-set").toArray(),
    [],
  );
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT secret_set_id FROM secret_set_origins WHERE origin_turn_id = ?", secondOffer.turnId)
      .toArray(),
    [],
  );
  assert.deepEqual(world.tenantSql().exec("SELECT name FROM secret_values WHERE name = ?", "RACE").toArray(), []);
});

test("a turn attaches and detaches only its own secret sets on personas, and is refused a person's or another session's set", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const currentPersona = PersonaSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json(),
  );
  const first = await claimedForeman(world, host, personaId);
  const other = await claimedForeman(world, host, personaId);

  const ownSet = SecretSetSchema.parse(
    await (
      await world.fetch(
        first.token,
        "POST",
        "/v1/secret-sets",
        jsonBody({
          name: "crew-cf",
          secrets: [{ kind: "Variable", name: "CF_TOKEN", value: SECRET_A }],
        }),
      )
    ).json(),
  );
  const secondOwnSet = SecretSetSchema.parse(
    await (
      await world.fetch(
        first.token,
        "POST",
        "/v1/secret-sets",
        jsonBody({
          name: "crew-cf-extra",
          secrets: [{ kind: "Variable", name: "CF_EXTRA", value: SECRET_B }],
        }),
      )
    ).json(),
  );
  const otherSessionSet = SecretSetSchema.parse(
    await (
      await world.fetch(other.token, "POST", "/v1/secret-sets", jsonBody({ name: "other-crew", secrets: [] }))
    ).json(),
  );
  const personOverlapSet = SecretSetSchema.parse(
    await (
      await world.fetch(
        world.owner,
        "POST",
        "/v1/secret-sets",
        jsonBody({
          name: "person-overlap",
          secrets: [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-overlap" }],
        }),
      )
    ).json(),
  );

  const createdPersona = await world.fetch(
    first.token,
    "POST",
    "/v1/personas",
    jsonBody({
      name: "Crew Own",
      harness: "ClaudeCode",
      secretSetId: ownSet.secretSetId,
      connectorIds: [],
    }),
  );
  assert.equal(createdPersona.status, 200, await createdPersona.clone().text());
  assert.deepEqual(PersonaSchema.parse(await createdPersona.json()).secretSetIds, [ownSet.secretSetId]);

  const patchedPersona = await world.fetch(
    first.token,
    "PATCH",
    `/v1/personas/${personaId}`,
    jsonBody({ secretSetIds: [currentPersona.secretSetId, ownSet.secretSetId] }),
  );
  assert.equal(patchedPersona.status, 200, await patchedPersona.clone().text());
  const attached = PersonaSchema.parse(await patchedPersona.json());
  assert.deepEqual(attached.secretSetIds, [currentPersona.secretSetId, ownSet.secretSetId]);

  const updatedPersona = await world.fetch(
    first.token,
    "PUT",
    `/v1/personas/${personaId}`,
    jsonBody({
      name: attached.name,
      secretSetIds: [currentPersona.secretSetId, ownSet.secretSetId, secondOwnSet.secretSetId],
      connectorIds: [],
      files: [],
      tumpelMcp: true,
    }),
  );
  assert.equal(updatedPersona.status, 200, await updatedPersona.clone().text());
  const expectedThree = [currentPersona.secretSetId, ownSet.secretSetId, secondOwnSet.secretSetId].sort();
  assert.deepEqual(PersonaSchema.parse(await updatedPersona.json()).secretSetIds.toSorted(), expectedThree);
  const storedAfterPut = PersonaSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json(),
  );
  assert.deepEqual(storedAfterPut.secretSetIds.toSorted(), expectedThree);

  const detachedOwn = await world.fetch(
    first.token,
    "PATCH",
    `/v1/personas/${personaId}`,
    jsonBody({ secretSetIds: [currentPersona.secretSetId, ownSet.secretSetId] }),
  );
  assert.equal(detachedOwn.status, 200, await detachedOwn.clone().text());
  assert.deepEqual(PersonaSchema.parse(await detachedOwn.json()).secretSetIds, [
    currentPersona.secretSetId,
    ownSet.secretSetId,
  ]);

  const started = StartedSessionSchema.parse(
    await (
      await world.fetch(
        first.token,
        "POST",
        "/v1/sessions",
        jsonBody({
          personaId,
          repository: "https://github.com/acme/app",
          model: "opus",
          prompt: "use both sets",
        }),
      )
    ).json(),
  );
  const offer = host.takeOffer();
  assert.equal(offer.sessionId, started.session.sessionId);
  const attachedVars = await offerVariables(world, host, offer);
  assert.deepEqual(
    attachedVars.find(({ name }) => name === "CF_TOKEN"),
    { name: "CF_TOKEN", value: SECRET_A },
  );

  const personCreateRefused = await world.fetch(
    first.token,
    "POST",
    "/v1/personas",
    jsonBody({
      name: "Forbidden Person Set",
      harness: "ClaudeCode",
      secretSetId: personOverlapSet.secretSetId,
      connectorIds: [],
    }),
  );
  assert.equal(personCreateRefused.status, 403);
  assert.match(
    ProblemSchema.parse(await personCreateRefused.json()).detail,
    /Secret set "person-overlap" is owned by a person\./,
  );

  const personOverlapPatchRefused = await world.fetch(
    first.token,
    "PATCH",
    `/v1/personas/${personaId}`,
    jsonBody({ secretSetIds: [currentPersona.secretSetId, personOverlapSet.secretSetId] }),
  );
  assert.equal(personOverlapPatchRefused.status, 403);
  assert.match(
    ProblemSchema.parse(await personOverlapPatchRefused.json()).detail,
    /Secret set "person-overlap" is owned by a person\./,
  );

  const otherSessionAttachRefused = await world.fetch(
    first.token,
    "PATCH",
    `/v1/personas/${personaId}`,
    jsonBody({ secretSetIds: [currentPersona.secretSetId, otherSessionSet.secretSetId] }),
  );
  assert.equal(otherSessionAttachRefused.status, 403);
  assert.match(
    ProblemSchema.parse(await otherSessionAttachRefused.json()).detail,
    new RegExp(`Secret set "other-crew" is owned by session ${other.session.sessionId}\\.`),
  );

  const removePersonSetRefused = await world.fetch(
    first.token,
    "PATCH",
    `/v1/personas/${personaId}`,
    jsonBody({ secretSetIds: [ownSet.secretSetId] }),
  );
  assert.equal(removePersonSetRefused.status, 403);
  assert.match(ProblemSchema.parse(await removePersonSetRefused.json()).detail, /owned by a person\./);
  assert.deepEqual(
    PersonaSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json()).secretSetIds,
    [currentPersona.secretSetId, ownSet.secretSetId],
  );

  const otherAttached = await world.fetch(
    other.token,
    "PATCH",
    `/v1/personas/${personaId}`,
    jsonBody({ secretSetIds: [currentPersona.secretSetId, ownSet.secretSetId, otherSessionSet.secretSetId] }),
  );
  assert.equal(otherAttached.status, 200, await otherAttached.clone().text());

  const removeOtherSessionSetRefused = await world.fetch(
    first.token,
    "PATCH",
    `/v1/personas/${personaId}`,
    jsonBody({ secretSetIds: [currentPersona.secretSetId, ownSet.secretSetId] }),
  );
  assert.equal(removeOtherSessionSetRefused.status, 403);
  assert.match(
    ProblemSchema.parse(await removeOtherSessionSetRefused.json()).detail,
    new RegExp(`Secret set "other-crew" is owned by session ${other.session.sessionId}\\.`),
  );
});

test("a previous Tenant Durable Object refuses caller-checked writes from the new Worker before writing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const currentPersona = PersonaSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json(),
  );
  const { token } = await claimedForeman(world, host, personaId);
  const ownSet = SecretSetSchema.parse(
    await (
      await world.fetch(
        token,
        "POST",
        "/v1/secret-sets",
        jsonBody({
          name: "rollout-owned",
          secrets: [{ kind: "Variable", name: "KEEP", value: SECRET_A }],
        }),
      )
    ).json(),
  );

  const callerChecked = new Set([
    "createPersona",
    "updatePersona",
    "patchPersona",
    "createSecretSet",
    "setSecretMember",
    "removeSecretMember",
  ]);
  const stale = world.tenantRpc();
  const realHandle = stale.handle.bind(stale);
  const realHandleForTenant = stale.handleForTenant.bind(stale);
  const refused: { operation: string; version: number }[] = [];
  const reachedHandler: string[] = [];
  const checkPrevious = (req: TenantRequest) => {
    if (!callerChecked.has(req.operation)) return null;
    if (req.tenantApiVersion > TenantApiProtocol.Version) {
      refused.push({ operation: req.operation, version: req.tenantApiVersion });
      return {
        refusal: "TenantApiVersionUnsupported",
        oldestTenantApiVersion: TenantApiProtocol.Oldest,
        tenantApiVersion: TenantApiProtocol.Version,
      };
    }
    reachedHandler.push(req.operation);
    return null;
  };
  t.mock.method(stale, "handle", async (req: TenantRequest) => checkPrevious(req) ?? realHandle(req));
  t.mock.method(
    stale,
    "handleForTenant",
    async (req: TenantRequest, writes: number, waker: Parameters<typeof realHandleForTenant>[2]) =>
      checkPrevious(req) ?? realHandleForTenant(req, writes, waker),
  );

  const writes: readonly [string, string, unknown, string][] = [
    ["POST", "/v1/secret-sets", { name: "must-not-write", secrets: [] }, "createSecretSet"],
    [
      "PUT",
      `/v1/secret-sets/${ownSet.secretSetId}/members`,
      { kind: "Variable", name: "EXTRA", value: "v" },
      "setSecretMember",
    ],
    ["DELETE", `/v1/secret-sets/${ownSet.secretSetId}/members/KEEP`, undefined, "removeSecretMember"],
    [
      "POST",
      "/v1/personas",
      { name: "Must Not Write", harness: "ClaudeCode", secretSetId: ownSet.secretSetId, connectorIds: [] },
      "createPersona",
    ],
    [
      "PUT",
      `/v1/personas/${personaId}`,
      {
        name: "Must Not Update",
        secretSetIds: [currentPersona.secretSetId, ownSet.secretSetId],
        connectorIds: [],
        files: [],
        tumpelMcp: true,
      },
      "updatePersona",
    ],
    [
      "PATCH",
      `/v1/personas/${personaId}`,
      { secretSetIds: [currentPersona.secretSetId, ownSet.secretSetId] },
      "patchPersona",
    ],
  ];

  for (const [method, path, body, expectedOperation] of writes) {
    const response = await world.fetch(
      expectedOperation === "updatePersona" ? world.owner : token,
      method,
      path,
      body === undefined ? undefined : jsonBody(body),
    );
    assert.equal(response.status, 503, `${method} ${path} answered ${response.status}`);
    assert.equal(response.headers.get("retry-after"), "30", `${method} ${path}`);
    assert.equal(ProblemSchema.parse(await response.json()).code, "DeployInProgress", `${method} ${path}`);
  }

  assert.deepEqual(reachedHandler, []);
  assert.deepEqual(
    refused,
    writes.map(([, , , operation]) => ({ operation, version: SecretOwnershipProtocol.Version })),
  );
  assert.deepEqual(
    world.tenantSql().exec("SELECT secret_set_id FROM secret_sets WHERE name = ?", "must-not-write").toArray(),
    [],
  );
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT name FROM secret_values WHERE secret_set_id = ?", ownSet.secretSetId)
      .toArray()
      .map((row) => row.name),
    ["KEEP"],
  );
  assert.deepEqual(
    world.tenantSql().exec("SELECT persona_id FROM personas WHERE name = ?", "Must Not Write").toArray(),
    [],
  );
  assert.deepEqual(
    PersonaSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json()).secretSetIds,
    [currentPersona.secretSetId],
  );
});
